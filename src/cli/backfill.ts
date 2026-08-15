#!/usr/bin/env tsx
// ============================================================================
// backfill.ts
// Pulls historical Sales & Traffic data from SP-API into brain.sales_traffic_daily.
//
// Usage:
//   npm run backfill                     # last 30 days, all configured marketplaces
//   npm run backfill -- --months 6
//   npm run backfill -- --from 2024-01-01 --to 2024-03-31
//   npm run backfill -- --source amazon --report sales-traffic --months 24
//   npm run backfill -- --region eu --marketplaces UK --from 2024-10-01 --to 2024-12-31 --skip-existing
//   npm run backfill -- --skip-existing  # skip (marketplace, day) pairs already in lake
//
// --marketplaces accepts comma-separated short codes (UK, US, DE, …) or raw
// marketplace IDs, and must stay inside the chosen --region (cross-region runs
// require their own refresh token, so issue one CLI invocation per region).
//
// SP-API rate limits (confirmed by Amazon 2026-05-26): the createReport quota
// for GET_SALES_AND_TRAFFIC_REPORT is permanently 1 call per 15 minutes,
// app-wide. backfillSalesTraffic enforces this with a hard floor; --concurrency
// and --delay CLI flags cannot weaken it. Plan accordingly: a 24-month UK+US
// backfill is ~14 days of clock time.
// ============================================================================

import { parseArgs } from 'node:util';
import { loadEnvForAmazonShared, getSpApiRegionConfig, type SpApiRegion } from '../lib/env.js';
import { getPgClient } from '../lib/supabase.js';
import { SpApiClient } from '../lib/sp-api/client.js';
import { backfillSalesTraffic } from '../lib/sp-api/sales-traffic.js';
import { resolveMarketplaceFilter } from '../lib/marketplaces.js';

interface ParsedArgs {
  source: string;
  report: string;
  months: number;
  from: Date | null;
  to: Date | null;
  concurrency: number;
  delayMs: number;
  region: SpApiRegion | null;
  marketplaceFilter: string[] | null;
  skipExisting: boolean;
  retryCancelled: boolean;
  newestFirst: boolean;
  trafficRecheckDays: number;
}

function parseCliArgs(): ParsedArgs {
  const { values } = parseArgs({
    options: {
      source: { type: 'string', default: 'amazon' },
      report: { type: 'string', default: 'sales-traffic' },
      months: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      // For sales-traffic these CLI values are clamped by backfillSalesTraffic to
      // honour the permanent 1/15-min limit. Defaults reflect that ceiling so a
      // bare `npm run backfill` is already safe.
      concurrency: { type: 'string', default: '1' },
      delay: { type: 'string', default: '900000' },
      region: { type: 'string' },
      marketplaces: { type: 'string' },
      'skip-existing': { type: 'boolean', default: false },
      // Re-attempt (marketplace, day) pairs previously recorded as no-data in
      // meta.report_fatal_marker instead of skipping them (e.g. to recheck a
      // day whose data may have since landed). Off by default.
      'retry-cancelled': { type: 'boolean', default: false },
      // How recent a trafficless day has to be for --skip-existing to re-open
      // it. See loadExistingKeys. 0 restores the old presence-only behaviour.
      'traffic-recheck-days': { type: 'string', default: '30' },
      // Process the day worklist newest-first (recent months before deep
      // history). Matters under the 1-report/15-min throttle: forecasting
      // reads the recent window, so land it first. Off by default.
      'newest-first': { type: 'boolean', default: false },
    },
  });

  const months = values.months ? parseInt(values.months, 10) : 1;
  const from = values.from ? new Date(values.from + 'T00:00:00Z') : null;
  const to = values.to ? new Date(values.to + 'T23:59:59Z') : null;
  const concurrency = parseInt(values.concurrency!, 10);
  const delayMs = parseInt(values.delay!, 10);
  let region: SpApiRegion | null = null;
  if (values.region !== undefined) {
    if (values.region !== 'na' && values.region !== 'eu' && values.region !== 'fe') {
      throw new Error(`--region must be one of: na, eu, fe. Got "${values.region}".`);
    }
    region = values.region;
  }

  return {
    source: values.source!,
    report: values.report!,
    months,
    from,
    to,
    concurrency,
    delayMs,
    region,
    marketplaceFilter: resolveMarketplaceFilter(values.marketplaces),
    skipExisting: values['skip-existing'] ?? false,
    retryCancelled: values['retry-cancelled'] ?? false,
    newestFirst: values['newest-first'] ?? false,
    trafficRecheckDays: Math.max(0, Number(values['traffic-recheck-days'] ?? '30') || 0),
  };
}

async function loadExistingKeys(
  pg: import('pg').Client,
  marketplaceIds: string[],
  fromDate: Date,
  toDate: Date,
  includeCancelledMarkers: boolean,
  trafficRecheckDays: number,
): Promise<Set<string>> {
  // Cast metric_date to text in SQL so node-postgres never parses it through
  // its DATE → JS Date converter. That converter builds the Date at LOCAL
  // midnight, which then shifts back a day when we call .toISOString() in
  // any non-UTC timezone (BST = -1 day, UTC+1 = -1 day, etc.). The text cast
  // bypasses the trap entirely; the comparison is now string-vs-string with
  // the day-based task keys built in UTC below.
  //
  // "Present" is not the same as "complete", which is what this used to assume.
  //
  // Amazon publishes the ordered half of Sales and Traffic before the traffic
  // half. A day pulled too early lands its ordered ASINs with sessions and
  // page_views at 0, and the rows are real rows, so a presence-only skip set
  // marked that day done forever. Measured on 2026-08-15: 34 of the last 105
  // US days carried orders and zero sessions (32.4 per cent), against 5 of 105
  // for UK. The asymmetry is the clock. The daily job runs at 15:00 UTC, so a
  // US day closing at 07:00 UTC is 8 hours old when it is asked for and a UK
  // day is 16. One run on 2026-08-10 settles it: 2026-08-07 came back with 125
  // rows and 1,948 sessions at T+3, and 2026-08-08 came back with 42 rows and
  // 0 sessions at T+2, same run, same credentials.
  //
  // So a day is skippable when it has traffic, or when it has no activity at
  // all (a genuinely dead day gains nothing from re-asking), or when it is
  // older than the recheck window. A day with orders, no sessions, and a
  // recent date is re-opened, and the caller's own window bounds the cost:
  // daily-sync runs T-3 to T-1, so a day emptied at T+2 is re-asked at T+3,
  // which is exactly when the traffic half is there.
  //
  // The window matters because Amazon does not backfill traffic indefinitely.
  // Without it, a 24-month --skip-existing backfill would re-ask every dead
  // day in two years of history, once per run, forever.
  const { rows } = await pg.query<{ marketplace_id: string; metric_date: string }>(
    `SELECT marketplace_id, to_char(metric_date, 'YYYY-MM-DD') AS metric_date
       FROM brain.sales_traffic_daily
      WHERE marketplace_id = ANY($1)
        AND metric_date BETWEEN $2 AND $3
      GROUP BY marketplace_id, metric_date
     HAVING coalesce(sum(sessions), 0) > 0
         OR coalesce(sum(units_ordered), 0) = 0
         OR metric_date < current_date - ($4::int)`,
    [
      marketplaceIds,
      fromDate.toISOString().slice(0, 10),
      toDate.toISOString().slice(0, 10),
      trafficRecheckDays,
    ],
  );
  const keys = new Set<string>();
  for (const r of rows) {
    keys.add(`${r.marketplace_id}|${r.metric_date}`);
  }

  // Also skip (marketplace, day) pairs Amazon previously returned CANCELLED
  // (no data) for — recorded in meta.report_fatal_marker by backfillSalesTraffic.
  // Without this a retention-edge / no-Brand-Analytics day (which lands no row
  // in sales_traffic_daily) is re-attempted every run, burning a 15-min
  // createReport to rediscover the same nothing. --retry-cancelled opts back in.
  if (includeCancelledMarkers) {
    const { rows: marks } = await pg.query<{ marketplace_id: string; period_start: string }>(
      `SELECT marketplace_id, to_char(period_start, 'YYYY-MM-DD') AS period_start
         FROM meta.report_fatal_marker
        WHERE object = 'sales_traffic_report'
          AND reason = 'cancelled'
          AND marketplace_id = ANY($1)
          AND period_start BETWEEN $2 AND $3`,
      [marketplaceIds, fromDate.toISOString().slice(0, 10), toDate.toISOString().slice(0, 10)],
    );
    for (const r of marks) {
      keys.add(`${r.marketplace_id}|${r.period_start}`);
    }
  }
  return keys;
}

/**
 * How many (marketplace, day) pairs are present with orders but no sessions,
 * inside the recheck window. These are the pairs loadExistingKeys deliberately
 * leaves out of the skip set.
 *
 * Counted separately rather than inferred from the skip set size, because the
 * skip set also carries no-data markers from meta.report_fatal_marker and the
 * two would be indistinguishable in a subtraction.
 */
async function countTrafficlessDays(
  pg: import('pg').Client,
  marketplaceIds: string[],
  fromDate: Date,
  toDate: Date,
  trafficRecheckDays: number,
): Promise<number> {
  const { rows } = await pg.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM (
        SELECT marketplace_id, metric_date
          FROM brain.sales_traffic_daily
         WHERE marketplace_id = ANY($1)
           AND metric_date BETWEEN $2 AND $3
           AND metric_date >= current_date - ($4::int)
         GROUP BY marketplace_id, metric_date
        HAVING coalesce(sum(sessions), 0) = 0
           AND coalesce(sum(units_ordered), 0) > 0
     ) t`,
    [
      marketplaceIds,
      fromDate.toISOString().slice(0, 10),
      toDate.toISOString().slice(0, 10),
      trafficRecheckDays,
    ],
  );
  return Number(rows[0]?.n ?? '0');
}

async function main(): Promise<void> {
  const args = parseCliArgs();

  if (args.source !== 'amazon') {
    console.error(`Source "${args.source}" is scaffolded but not active in v1. See docs/runbooks/connect-${args.source}.md`);
    process.exit(2);
  }
  if (args.report !== 'sales-traffic') {
    console.error(`Report "${args.report}" is scaffolded but not active in v1. See docs/canonical-reports.md`);
    process.exit(2);
  }

  const env = loadEnvForAmazonShared();
  const region: SpApiRegion = args.region ?? env.SP_API_REGION;
  const regionConfig = getSpApiRegionConfig(region, env);
  let marketplaceIds = regionConfig.marketplaceIds;

  if (args.marketplaceFilter) {
    const outOfRegion = args.marketplaceFilter.filter((id) => !marketplaceIds.includes(id));
    if (outOfRegion.length > 0) {
      throw new Error(
        `--marketplaces requested ${outOfRegion.join(', ')} which are not configured for region ` +
        `'${region}'. Region ${region} has: ${marketplaceIds.join(', ')}. ` +
        `Cross-region runs must be issued separately (each region uses its own SP-API refresh token).`,
      );
    }
    marketplaceIds = args.marketplaceFilter;
  }

  // Window: --from/--to take precedence over --months
  let fromDate: Date;
  let toDate: Date;
  if (args.from && args.to) {
    fromDate = args.from;
    toDate = args.to;
  } else {
    // Default: from N months ago, to yesterday (skip CURRENT_DATE per house rule)
    const now = new Date();
    toDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1, 23, 59, 59));
    const monthsBack = args.months;
    fromDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsBack, now.getUTCDate(), 0, 0, 0));
  }

  console.log('operator-datacore — Sales & Traffic backfill');
  console.log('---------------------------------------------');
  console.log(`  Region:        ${regionConfig.region}`);
  console.log(`  Marketplaces:  ${marketplaceIds.join(', ')}`);
  console.log(`  Window:        ${fromDate.toISOString().slice(0, 10)} → ${toDate.toISOString().slice(0, 10)}`);
  console.log(`  Concurrency:   ${args.concurrency}  (clamped to 1 for sales-traffic)`);
  console.log(`  Delay:         ${args.delayMs}ms  (clamped to >= 900000 for sales-traffic)`);
  console.log(`  Skip existing: ${args.skipExisting}`);
  console.log(`  Order:         ${args.newestFirst ? 'newest-first' : 'oldest-first'}`);
  console.log('');

  const spClient = new SpApiClient({
    region: regionConfig.region,
    clientId: env.SP_API_LWA_CLIENT_ID,
    clientSecret: env.SP_API_LWA_CLIENT_SECRET,
    refreshToken: regionConfig.refreshToken,
  });
  // `pg` is reassigned if backfillSalesTraffic's keepalive had to reconnect
  // mid-run (Supabase pooler eviction or network blip). Anything we touch
  // post-backfill — the sync_run UPDATE, the finally end() — uses this var.
  let pg = await getPgClient();

  try {
    // 1. Ensure a connection row exists
    const { rows: connRows } = await pg.query<{ connection_id: string }>(
      `INSERT INTO meta.connection (source, label, region, marketplace_ids, status)
       VALUES ('amazon_sp_api', $1, $2, $3, 'active')
       ON CONFLICT (source, label) DO UPDATE
         SET region = EXCLUDED.region, marketplace_ids = EXCLUDED.marketplace_ids,
             last_health_check_at = NOW(), last_health_check_ok = TRUE,
             updated_at = NOW()
       RETURNING connection_id`,
      [`amazon-${regionConfig.region}`, regionConfig.region, marketplaceIds],
    );
    const connectionId = connRows[0]!.connection_id;

    // 2. Open a sync run
    const { rows: runRows } = await pg.query<{ sync_run_id: string }>(
      `INSERT INTO meta.sync_run (connection_id, source, object, mode, window_start, window_end)
       VALUES ($1, 'amazon_sp_api', 'sales_traffic_report', 'backfill', $2, $3)
       RETURNING sync_run_id`,
      [connectionId, fromDate.toISOString(), toDate.toISOString()],
    );
    const syncRunId = runRows[0]!.sync_run_id;

    // 3. Optionally load already-ingested (marketplace, day) keys to skip
    let existingKeys: Set<string> | undefined;
    if (args.skipExisting) {
      existingKeys = await loadExistingKeys(
        pg,
        marketplaceIds,
        fromDate,
        toDate,
        !args.retryCancelled,
        args.trafficRecheckDays,
      );
      console.log(`  Skip set:      ${existingKeys.size} (marketplace, day) pairs already complete or marked no-data`);
      // Days that are in the lake but carry orders with no sessions, inside the
      // recheck window. They are deliberately absent from the skip set, and
      // saying so is the difference between a self-healing feed and a quiet one.
      const reopened = await countTrafficlessDays(pg, marketplaceIds, fromDate, toDate, args.trafficRecheckDays);
      if (reopened > 0) {
        console.log(
          `  Re-opening:    ${reopened} (marketplace, day) pair(s) present with orders but no sessions ` +
            `(within --traffic-recheck-days ${args.trafficRecheckDays})`,
        );
      }
      console.log('');
    }

    // 4. Run the backfill
    const startedAt = Date.now();
    const result = await backfillSalesTraffic({
      spClient,
      pg,
      connectionId,
      syncRunId,
      marketplaceIds,
      fromDate,
      toDate,
      concurrency: args.concurrency,
      delayMs: args.delayMs,
      newestFirst: args.newestFirst,
      ...(existingKeys ? { existingKeys } : {}),
      onProgress: (info) => {
        const pct = ((info.done / info.total) * 100).toFixed(1).padStart(5);
        if (info.cancelled) {
          console.log(`  [${pct}%] ${info.day} ${info.marketplace.padEnd(15)} → CANCELLED (no data; skipped)`);
        } else {
          console.log(`  [${pct}%] ${info.day} ${info.marketplace.padEnd(15)} → ${info.rows} ASIN rows`);
        }
      },
    });

    const durationMin = ((Date.now() - startedAt) / 60_000).toFixed(1);

    // Swap to the (possibly reconnected) client backfillSalesTraffic ended up
    // using. Without this the sync_run UPDATE below would target a dead client
    // if the original was evicted mid-run.
    pg = result.pg;

    await pg.query(
      `UPDATE meta.sync_run
         SET finished_at = NOW(), status = 'success',
             rows_fetched = $2, rows_upserted = $2
       WHERE sync_run_id = $1`,
      [syncRunId, result.totalRows],
    );

    console.log('');
    console.log(
      `Done in ${durationMin} min. ${result.tasksRun} call(s) made, ${result.tasksSkipped} skipped, ` +
      `${result.tasksCancelled} cancelled (no data), ` +
      `${result.totalRows} ASIN rows upserted across ${marketplaceIds.length} marketplace(s).`,
    );
    if (result.tasksCancelled > 0) {
      console.log(
        `Note: ${result.tasksCancelled} day(s) returned CANCELLED (no data) — usually the retention ` +
        `edge (${'>'}~24mo old) or a marketplace without Brand Analytics for that period. Each is ` +
        `recorded in meta.report_fatal_marker, so --skip-existing skips it next run instead of ` +
        `re-spending a 15-min createReport on it. Pass --retry-cancelled to re-check them.`,
      );
    }
    console.log('Next: run  npm run verify  to compare against Seller Central.');
  } finally {
    await pg.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
