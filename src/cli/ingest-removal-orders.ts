#!/usr/bin/env tsx
// ============================================================================
// ingest-removal-orders.ts
// Pulls GET_FBA_FULFILLMENT_REMOVAL_ORDER_DETAIL_DATA and upserts
// brain.fba_removal_orders, which is what makes a removal or disposal fee
// attributable to the products it removed.
//
// WHY (2026-08-13): /storage-review has to price an exit, and GBP 7,136 of
// FBADisposalFee and FBARemovalFee arrives from Amazon with no SKU and no ASIN,
// only an order id. 92% of that money names a removal order rather than a sales
// order, and this report is the only place that says which SKUs, in what
// quantities, that removal order covered. Without it the fee is a number with
// nothing to attach to. Feeds analytics.removal_disposal_cost_by_asin.
//
// Cadence: weekly. Removal orders are sporadic and the report takes minutes to
// generate, so daily would burn quota re-reading an unchanged file; anything
// slower than weekly leaves a month of fresh exit cost in the unattributed
// bucket. Freshness budget is 8 days (meta.sync_cadence, object
// fba_removal_orders).
//
// Usage:
//   npm run ingest-removal-orders                            # every configured region, 90 days
//   npm run ingest-removal-orders -- --region eu             # one region
//   npm run ingest-removal-orders -- --lookback-days 730     # the one-off backfill
//   npm run ingest-removal-orders -- --dry-run               # resolve config, fetch nothing
//
// Run the 730-day backfill once before trusting the view. The window filters on
// request-date, and a fee posting today can belong to a removal requested well
// over a year ago: of the 218 fee-bearing removal orders in the lake on
// 2026-08-13, the oldest was requested in November 2024. A 90-day window is
// right for the weekly run only because the table keeps what earlier runs found.
//
// Note on regions: the report is account-wide within an SP-API region, so this
// runs once per region (na, eu) rather than once per marketplace. The eu report
// covers the UK and continental Europe together. Checked on 2026-08-13: the two
// regions returned 489 and 822 removal orders with zero overlap, so no order is
// fetched or written twice.
// ============================================================================

import { parseArgs } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import {
  loadEnvForAmazonShared,
  getSpApiRegionConfig,
  getConfiguredSpApiRegions,
  type SpApiRegion,
} from '../lib/env.js';
import { getPgClient } from '../lib/supabase.js';
import { SpApiClient } from '../lib/sp-api/client.js';
import { ingestRemovalOrders, REMOVAL_ORDER_REPORT_TYPE } from '../lib/sp-api/removal-orders.js';
import { withSyncRun } from '../lib/sync-run.js';

/** Enough for a weekly run to cover anything still in flight, with slack. */
const DEFAULT_LOOKBACK_DAYS = 90;

function parsePositiveInt(raw: string | undefined, fallback: number, flag: string): number {
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${flag} must be a positive whole number. Got "${raw}".`);
  }
  return n;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      region: { type: 'string' },
      'lookback-days': { type: 'string' },
      'dry-run': { type: 'boolean' },
    },
  });

  const env = loadEnvForAmazonShared();

  let regions: SpApiRegion[];
  if (values.region) {
    const requested = values.region as SpApiRegion;
    if (requested !== 'na' && requested !== 'eu' && requested !== 'fe') {
      throw new Error(`--region must be one of: na, eu, fe. Got "${values.region}".`);
    }
    regions = [requested];
  } else {
    regions = getConfiguredSpApiRegions(env);
    if (regions.length === 0) {
      throw new Error('No SP-API region has credentials configured. Set SP_API_REFRESH_TOKEN (with SP_API_REGION) or SP_API_<REGION>_REFRESH_TOKEN in .env.');
    }
  }

  const lookbackDays = parsePositiveInt(values['lookback-days'], DEFAULT_LOOKBACK_DAYS, '--lookback-days');
  const mode = lookbackDays > DEFAULT_LOOKBACK_DAYS ? 'backfill' : 'incremental';

  console.log('operator-datacore: FBA removal and disposal orders');
  console.log('--------------------------------------------------');
  console.log(`  Report:    ${REMOVAL_ORDER_REPORT_TYPE}`);
  console.log(`  Regions:   ${regions.join(', ')}`);
  console.log(`  Window:    last ${lookbackDays} day(s) by request-date (${mode})`);

  const configs = regions.map((region) => {
    const cfg = getSpApiRegionConfig(region, env);
    if (cfg.marketplaceIds.length === 0) {
      throw new Error(`Region '${region}' has no marketplace ids configured. Set SP_API_${region.toUpperCase()}_MARKETPLACE_IDS in .env.`);
    }
    return { region, marketplaceIds: cfg.marketplaceIds, refreshToken: cfg.refreshToken };
  });

  for (const cfg of configs) {
    console.log(`  ${cfg.region}: ${cfg.marketplaceIds.length} marketplace(s), report is account-wide within the region`);
  }
  console.log('');

  if (values['dry-run']) {
    console.log('Dry run: nothing was fetched and nothing was written.');
    console.log('A real run would, for each region above:');
    console.log(`  1. createReport ${REMOVAL_ORDER_REPORT_TYPE} for the window and poll it to DONE;`);
    console.log('  2. stream the flat file to a temporary path rather than into memory;');
    console.log('  3. parse it by header alias, since the NA report has no service-speed column;');
    console.log('  4. fold the rare pair of report lines that share a natural key, summing quantities;');
    console.log('  5. upsert brain.fba_removal_orders on (removal_order_id, sku, fnsku, disposition, order_type).');
    console.log('');
    console.log('Nothing else is touched. brain.financial_events is read-only to this job:');
    console.log('the fees stay exactly as Amazon sent them and the division happens in');
    console.log('analytics.removal_disposal_cost_by_asin.');
    return;
  }

  const pg = await getPgClient();
  const downloadPaths: string[] = [];

  try {
    for (const cfg of configs) {
      const spClient = new SpApiClient({
        region: cfg.region,
        clientId: env.SP_API_LWA_CLIENT_ID,
        clientSecret: env.SP_API_LWA_CLIENT_SECRET,
        refreshToken: cfg.refreshToken,
      });

      const { rows: connRows } = await pg.query<{ connection_id: string }>(
        `INSERT INTO meta.connection (source, label, region, marketplace_ids, status)
         VALUES ('amazon_sp_api', $1, $2, $3, 'active')
         ON CONFLICT (source, label) DO UPDATE
           SET region = EXCLUDED.region, marketplace_ids = EXCLUDED.marketplace_ids,
               last_health_check_at = NOW(), last_health_check_ok = TRUE,
               updated_at = NOW()
         RETURNING connection_id`,
        [`amazon-${cfg.region}`, cfg.region, cfg.marketplaceIds],
      );
      const connectionId = connRows[0]?.connection_id;
      if (connectionId === undefined) {
        throw new Error(`Could not resolve a meta.connection row for region ${cfg.region}.`);
      }

      const windowEnd = new Date();
      const windowStart = new Date(windowEnd.getTime() - lookbackDays * 86_400_000);
      const downloadPath = join(tmpdir(), `removal-orders-${cfg.region}-${Date.now()}.tsv`);
      downloadPaths.push(downloadPath);

      console.log(`Region ${cfg.region}:`);
      const startedAt = Date.now();

      await withSyncRun(pg, {
        connectionId,
        source: 'amazon_sp_api',
        object: 'fba_removal_orders',
        mode,
        windowStart,
        windowEnd,
      }, async (run) => {
        const result = await ingestRemovalOrders({
          spClient,
          pg,
          connectionId,
          syncRunId: run.syncRunId,
          marketplaceIds: cfg.marketplaceIds,
          spApiRegion: cfg.region,
          lookbackDays,
          downloadPath,
          log: (line) => console.log(line),
        });

        run.setRowsFetched(result.rawLines);
        run.setRowsUpserted(result.linesUpserted);
        // A region Amazon has nothing for is a normal week, not a failure, but
        // it should not read as a clean full pull either.
        if (result.reportStatus === 'no_data') run.setStatus('partial');

        const durationSec = ((Date.now() - startedAt) / 1000).toFixed(1);
        const byRoute = Object.entries(result.ordersByType)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([route, n]) => `${route} ${n}`)
          .join(', ') || 'none';
        console.log(
          `  done in ${durationSec}s: ${result.rawLines} report line(s) -> ${result.linesUpserted} row(s) ` +
          `across ${result.removalOrders} removal order(s) [${byRoute}]`,
        );
        if (result.foldedLines > 0) {
          console.log(`  ${result.foldedLines} report line(s) shared a natural key with another and were folded, quantities summed`);
        }
      });
      console.log('');
    }

    try {
      await reportAttribution(pg);
    } catch (err) {
      // The lines are already safely upserted by this point, so a missing view
      // is a reporting problem and not a reason to fail the run.
      console.log('Could not report attribution. Has migration 0077 been applied?');
      console.log(`  ${err instanceof Error ? err.message : String(err)}`);
    }
  } finally {
    for (const path of downloadPaths) {
      try { rmSync(path, { force: true }); } catch { /* a leftover temp file is not worth failing over */ }
    }
    await pg.end();
  }
}

/**
 * Print what the attribution view can now see and what it still cannot.
 *
 * The unattributed line is the point of the exercise, not an afterthought:
 * /storage-review needs to know how much of an exit cost is invisible to it,
 * and a run that reported only the attributed share would be flattering itself.
 * A jump in unattributed_removal_order_not_ingested is the signature of this
 * ingest having gone stale or of a window that does not reach back far enough.
 */
async function reportAttribution(pg: import('pg').Client): Promise<void> {
  const { rows } = await pg.query<{
    bucket: string;
    allocation_method: string;
    fee_amount: string;
    fee_event_count: string;
  }>(
    `SELECT CASE WHEN is_attributed THEN 'attributed' ELSE 'unattributed' END AS bucket,
            allocation_method,
            SUM(fee_amount)::TEXT       AS fee_amount,
            SUM(fee_event_count)::TEXT  AS fee_event_count
       FROM analytics.removal_disposal_cost_by_asin
      GROUP BY 1, 2
      ORDER BY 1, SUM(fee_amount) DESC`,
  );

  if (rows.length === 0) {
    console.log('analytics.removal_disposal_cost_by_asin is empty. No removal or disposal fees in the lake.');
    return;
  }

  console.log('Attribution of removal and disposal fees (native currency, not FX converted):');
  let attributed = 0;
  let unattributed = 0;
  for (const row of rows) {
    const amount = Number(row.fee_amount);
    if (row.bucket === 'attributed') attributed += amount; else unattributed += amount;
    console.log(
      `  ${row.bucket.padEnd(12)} ${row.allocation_method.padEnd(42)} ` +
      `${amount.toFixed(2).padStart(10)}  (${row.fee_event_count} event(s))`,
    );
  }

  const total = attributed + unattributed;
  const pct = total === 0 ? '0.0' : ((attributed / total) * 100).toFixed(1);
  console.log(`  ${'TOTAL'.padEnd(12)} ${'attributed'.padEnd(42)} ${attributed.toFixed(2).padStart(10)}  (${pct}%)`);
  console.log(`  ${''.padEnd(12)} ${'unattributed'.padEnd(42)} ${unattributed.toFixed(2).padStart(10)}`);
  console.log(`  ${''.padEnd(12)} ${'all'.padEnd(42)} ${total.toFixed(2).padStart(10)}`);

  // The view must never lose money it could not place, so prove it every run.
  const { rows: srcRows } = await pg.query<{ source_total: string }>(
    `SELECT COALESCE(SUM(amount), 0)::TEXT AS source_total
       FROM analytics.financial_events_attributed
      WHERE event_subtype IN ('FBADisposalFee', 'FBARemovalFee')`,
  );
  const sourceTotal = Number(srcRows[0]?.source_total ?? 0);
  const drift = total - sourceTotal;
  console.log(
    `Reconciliation against analytics.financial_events_attributed: ` +
    `view ${total.toFixed(2)}, source ${sourceTotal.toFixed(2)}, drift ${drift.toFixed(2)}`,
  );
  if (Math.abs(drift) >= 0.005) {
    console.log('  WARNING the view no longer totals to its source. Money is being dropped or double counted.');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
