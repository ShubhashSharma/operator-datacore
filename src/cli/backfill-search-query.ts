#!/usr/bin/env tsx
// ============================================================================
// backfill-search-query.ts
// Pulls Brand Analytics Search Query Performance reports into
// brain.search_query_performance.
//
// SQP retention is much longer than the Ads API (17 months for monthly
// reports) — this is the right source for year-over-year keyword / query
// analysis that the Ads API cannot reach.
//
// Usage:
//   npm run backfill-search-query -- --period-type MONTH --months 17
//   npm run backfill-search-query -- --period-type WEEK --weeks 26
//   npm run backfill-search-query -- --period-type MONTH --from 2025-01-01 --to 2026-04-30 --skip-existing
//   npm run backfill-search-query -- --period-type MONTH --months 1 --asins B0CX9FCC59
//   npm run backfill-search-query -- --period-type MONTH --months 12 --top-n 50
//   npm run backfill-search-query -- --period-type MONTH --months 17 --brands Wrenbury,Hemswell
//
// ASIN scope (Amazon now requires `asin` per call — confirmed 2026-05-30):
//   --asins B0X,B0Y,...   explicit list (overrides everything below)
//   --top-n N             top N by 30-day units from brain.sales_traffic_daily
//   --brands B1,B2        all active sku_master rows with matching brand
//   (none of the above)   all active sku_master ASINs (default)
//
// Period boundaries are auto-aligned: --from / --to are widened outward to
// the nearest period boundary (WEEK = Sun-Sat, MONTH = calendar, QUARTER =
// calendar Q1-Q4) before requesting from Amazon.
//
// SP-API rate limits: documented 1 req / 45s for SQP createReport. The
// library floor is 60s to leave headroom.
//
// Total call count = periods × marketplaces × ASINs. A 17-month UK backfill
// across 200 ASINs is ~3,400 calls × 60s ≈ 57 hours wall-clock.
//
// Wall-clock budget (--max-minutes, default 300):
//   The work is paced by Amazon's createReport quota, so a wide window simply
//   does not fit in a CI job. Before this flag existed the scheduled run just
//   sat there until GitHub's timeout-minutes killed it, which GitHub reports
//   as `cancelled` rather than `failure`: no alert fired, and the sync_run row
//   was left at 'running' so meta.sync_freshness read a dead feed as busy.
//   The budget makes the CLI stop itself at a unit boundary instead: commit
//   what landed, mark the run 'partial', print "budget exhausted, N remaining"
//   and exit 0. Pair it with --skip-existing so the next run resumes rather
//   than repeating. Pass --max-minutes none for a deliberate multi-day
//   hand-run backfill.
// ============================================================================

import { parseArgs } from 'node:util';
import { loadEnvForAmazonShared, getSpApiRegionConfig, type SpApiRegion } from '../lib/env.js';
import { getPgClient } from '../lib/supabase.js';
import { checkpoint } from '../lib/checkpoint.js';
import { budgetExhaustedMessage, checkRunBudget, remainingTaskCount, resolveRunStatus, type WorkUnit } from '../lib/run-budget.js';
import { SpApiClient } from '../lib/sp-api/client.js';
import { backfillSqp, listPeriods, type SqpPeriodType } from '../lib/sp-api/search-query.js';
import { resolveMarketplaceFilter } from '../lib/marketplaces.js';

interface ParsedArgs {
  periodType: SqpPeriodType;
  from: Date | null;
  to: Date | null;
  count: number | null;        // --weeks / --months / --quarters
  region: SpApiRegion | null;
  marketplaceFilter: string[] | null;
  asinsFilter: string[] | null;     // explicit --asins B0X,B0Y,...
  brandsFilter: string[] | null;    // --brands Wrenbury,Hemswell — picks active ASINs from sku_master
  topN: number | null;              // --top-n 50 — picks top N ASINs by recent units sold from sales_traffic
  delayMs: number;
  maxMinutes: number | null;        // --max-minutes N, or null when --max-minutes none
  skipExisting: boolean;
  retryFatals: boolean;
  dryRun: boolean;
}

function parseCliArgs(): ParsedArgs {
  const { values } = parseArgs({
    options: {
      'period-type': { type: 'string' },
      from:          { type: 'string' },
      to:            { type: 'string' },
      weeks:         { type: 'string' },
      months:        { type: 'string' },
      quarters:      { type: 'string' },
      region:        { type: 'string' },
      marketplaces:  { type: 'string' },
      asins:         { type: 'string' },                       // explicit list
      brands:        { type: 'string' },                       // pick from sku_master by brand(s)
      'top-n':       { type: 'string' },                       // pick top-N by 30d units
      delay:         { type: 'string', default: '60000' },
      // Wall-clock budget in minutes, or the literal "none". Default 300 sits
      // inside sqp-sync.yml's 330-minute timeout with room for the run to
      // finish the unit it is on. See the header note.
      'max-minutes': { type: 'string', default: '300' },
      'skip-existing': { type: 'boolean', default: false },
      // --retry-fatals: bypass the meta.report_fatal_marker filter (migration
      // 0046). Default behaviour is to skip (asin, marketplace, period) tuples
      // Amazon previously returned FATAL/CANCELLED for — saves ~60s/call on
      // tuples that are structurally unreachable (pre-launch periods, US
      // monthly reports Amazon hasn't published yet). Pass this flag when you
      // want to re-attempt those tuples (e.g. an ASIN that was previously
      // pre-launch may now have data). Operator can also DELETE specific
      // markers via SQL for finer-grained re-attempts.
      'retry-fatals': { type: 'boolean', default: false },
      'dry-run':     { type: 'boolean', default: false },
    },
  });

  const pt = (values['period-type'] ?? 'MONTH').toUpperCase();
  if (pt !== 'WEEK' && pt !== 'MONTH' && pt !== 'QUARTER') {
    throw new Error(`--period-type must be one of: WEEK, MONTH, QUARTER. Got "${values['period-type']}".`);
  }
  const periodType = pt as SqpPeriodType;

  // Count flags are period-type-specific; pick the one that matches.
  const countFlag =
    periodType === 'WEEK'    ? values.weeks    :
    periodType === 'MONTH'   ? values.months   :
                               values.quarters;
  const count = countFlag ? parseInt(countFlag, 10) : null;
  if (count !== null && (!Number.isFinite(count) || count < 1)) {
    throw new Error(`--weeks / --months / --quarters must be a positive integer.`);
  }

  const from = values.from ? new Date(values.from + 'T00:00:00Z') : null;
  const to = values.to ? new Date(values.to + 'T23:59:59Z') : null;
  if ((from && !to) || (!from && to)) {
    throw new Error('--from and --to must be used together.');
  }
  if (from && count !== null) {
    throw new Error('Use either --from/--to OR --weeks/--months/--quarters, not both.');
  }

  let region: SpApiRegion | null = null;
  if (values.region !== undefined) {
    if (values.region !== 'na' && values.region !== 'eu' && values.region !== 'fe') {
      throw new Error(`--region must be one of: na, eu, fe. Got "${values.region}".`);
    }
    region = values.region;
  }

  const asinsFilter = values.asins
    ? values.asins.split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  const brandsFilter = values.brands
    ? values.brands.split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  const topN = values['top-n'] ? parseInt(values['top-n'], 10) : null;
  if (topN !== null && (!Number.isFinite(topN) || topN < 1)) {
    throw new Error(`--top-n must be a positive integer.`);
  }

  const rawMaxMinutes = (values['max-minutes'] ?? '300').trim();
  let maxMinutes: number | null;
  if (rawMaxMinutes.toLowerCase() === 'none') {
    maxMinutes = null;
  } else {
    maxMinutes = Number(rawMaxMinutes);
    if (!Number.isFinite(maxMinutes) || maxMinutes < 0) {
      throw new Error(
        `--max-minutes must be a non-negative number of minutes, or "none" to disable the budget. Got "${rawMaxMinutes}".`,
      );
    }
  }

  return {
    periodType,
    from,
    to,
    count,
    region,
    marketplaceFilter: resolveMarketplaceFilter(values.marketplaces),
    asinsFilter,
    brandsFilter,
    topN,
    delayMs: parseInt(values.delay!, 10),
    maxMinutes,
    skipExisting: values['skip-existing'] ?? false,
    retryFatals: values['retry-fatals'] ?? false,
    dryRun: values['dry-run'] ?? false,
  };
}

/**
 * Resolve the list of ASINs to backfill. Three sources, in precedence order:
 *
 *   1. --asins B0X,B0Y,...      (explicit list)
 *   2. --top-n N                 (top-N by 30-day units from brain.sales_traffic_daily, per marketplace)
 *   3. --brands Wrenbury,...    (active ASINs from brain.sku_master with matching brand)
 *
 * If none of the above is set, default to all active ASINs in sku_master.
 */
async function resolveAsins(
  pg: import('pg').Client,
  args: ParsedArgs,
  marketplaceIds: string[],
): Promise<string[]> {
  if (args.asinsFilter) return args.asinsFilter;

  if (args.topN !== null) {
    const { rows } = await pg.query<{ asin: string }>(
      `SELECT child_asin AS asin
         FROM brain.sales_traffic_daily
        WHERE marketplace_id = ANY($1)
          AND metric_date >= CURRENT_DATE - INTERVAL '30 days'
          AND metric_date <  CURRENT_DATE
          AND child_asin IS NOT NULL
        GROUP BY child_asin
        ORDER BY SUM(units_ordered) DESC NULLS LAST
        LIMIT $2`,
      [marketplaceIds, args.topN],
    );
    return rows.map((r) => r.asin);
  }

  // Default + --brands path: from sku_master where status is reorderable.
  const brandsClause = args.brandsFilter
    ? `AND brand = ANY($1)`
    : ``;
  const params = args.brandsFilter ? [args.brandsFilter] : [];
  const { rows } = await pg.query<{ asin: string }>(
    `SELECT DISTINCT asin
       FROM brain.sku_master
      WHERE status IN ('active', 'seasonal', 'new_launch')
        AND asin IS NOT NULL
        ${brandsClause}`,
    params,
  );
  return rows.map((r) => r.asin);
}

async function loadExistingKeys(
  pg: import('pg').Client,
  periodType: SqpPeriodType,
  marketplaceIds: string[],
  asins: string[],
  fromDate: Date,
  toDate: Date,
): Promise<Set<string>> {
  // Query brain.search_query_performance directly — it has marketplace_id +
  // asin in the PK after migration 0023. A (period, marketplace, asin)
  // counts as "done" if any rows exist for it. to_char on the date column
  // dodges the node-pg DATE/timezone shift fix from #48.
  const { rows } = await pg.query<{ marketplace_id: string; asin: string; period_start: string }>(
    `SELECT DISTINCT marketplace_id, asin,
            to_char(period_start, 'YYYY-MM-DD') AS period_start
       FROM brain.search_query_performance
      WHERE period_type = $1
        AND marketplace_id = ANY($2)
        AND asin = ANY($3)
        AND period_start BETWEEN $4 AND $5`,
    [
      periodType,
      marketplaceIds,
      asins,
      fromDate.toISOString().slice(0, 10),
      toDate.toISOString().slice(0, 10),
    ],
  );
  const keys = new Set<string>();
  for (const r of rows) {
    keys.add(`${periodType}|${r.period_start}|${r.marketplace_id}|${r.asin}`);
  }
  return keys;
}

/**
 * Load the set of (period, marketplace, asin) tuples Amazon has previously
 * returned FATAL/CANCELLED for, so the backfill can skip them. Migration 0046
 * created meta.report_fatal_marker; this query is the read side. Operator can
 * bypass via --retry-fatals; this function isn't called in that case.
 */
async function loadFatalMarkers(
  pg: import('pg').Client,
  periodType: SqpPeriodType,
  marketplaceIds: string[],
  asins: string[],
  fromDate: Date,
  toDate: Date,
): Promise<Set<string>> {
  const { rows } = await pg.query<{ marketplace_id: string; asin: string; period_start: string }>(
    `SELECT marketplace_id, asin,
            to_char(period_start, 'YYYY-MM-DD') AS period_start
       FROM meta.report_fatal_marker
      WHERE object = 'search_query_performance_report'
        AND period_type = $1
        AND marketplace_id = ANY($2)
        AND asin = ANY($3)
        AND period_start BETWEEN $4 AND $5`,
    [
      periodType,
      marketplaceIds,
      asins,
      fromDate.toISOString().slice(0, 10),
      toDate.toISOString().slice(0, 10),
    ],
  );
  const keys = new Set<string>();
  for (const r of rows) {
    keys.add(`${periodType}|${r.period_start}|${r.marketplace_id}|${r.asin}`);
  }
  return keys;
}

function backwardCountWindow(periodType: SqpPeriodType, count: number): { from: Date; to: Date } {
  // End: yesterday (Brand Analytics reports for "today" aren't ready).
  const now = new Date();
  const toDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1, 23, 59, 59));

  // Start: count periods back from toDate, then let listPeriods() align the
  // window correctly. We over-shoot one period back to be safe — listPeriods
  // will produce the exact set.
  let fromDate: Date;
  if (periodType === 'WEEK') {
    fromDate = new Date(toDate.getTime() - count * 7 * 86_400_000);
  } else if (periodType === 'MONTH') {
    fromDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - count, 1));
  } else {
    fromDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - count * 3, 1));
  }
  return { from: fromDate, to: toDate };
}

async function main(): Promise<void> {
  checkpoint('main:start');
  const args = parseCliArgs();
  checkpoint('parseCliArgs done');

  const env = loadEnvForAmazonShared();
  checkpoint('env loaded');
  const region: SpApiRegion = args.region ?? env.SP_API_REGION;
  const regionConfig = getSpApiRegionConfig(region, env);
  let marketplaceIds = regionConfig.marketplaceIds;
  checkpoint('region resolved');

  if (args.marketplaceFilter) {
    const outOfRegion = args.marketplaceFilter.filter((id) => !marketplaceIds.includes(id));
    if (outOfRegion.length > 0) {
      throw new Error(
        `--marketplaces requested ${outOfRegion.join(', ')} which are not configured for region ` +
        `'${region}'. Region ${region} has: ${marketplaceIds.join(', ')}.`,
      );
    }
    marketplaceIds = args.marketplaceFilter;
  }

  // Resolve window
  let fromDate: Date;
  let toDate: Date;
  if (args.from && args.to) {
    fromDate = args.from;
    toDate = args.to;
  } else {
    const count = args.count ?? (args.periodType === 'MONTH' ? 17 : args.periodType === 'WEEK' ? 26 : 8);
    const w = backwardCountWindow(args.periodType, count);
    fromDate = w.from;
    toDate = w.to;
  }

  const periods = listPeriods(args.periodType, fromDate, toDate);
  checkpoint('period window resolved');

  console.log('operator-datacore — Brand Analytics SQP backfill');
  console.log('-------------------------------------------------');
  console.log(`  Region:        ${regionConfig.region}`);
  console.log(`  Marketplaces:  ${marketplaceIds.join(', ')}`);
  console.log(`  Period type:   ${args.periodType}`);
  console.log(`  Window:        ${fromDate.toISOString().slice(0, 10)} → ${toDate.toISOString().slice(0, 10)}`);
  console.log(`  Periods:       ${periods.length} (aligned to boundary)`);
  console.log(`    first        ${periods[0]?.start.toISOString().slice(0, 10)} → ${periods[0]?.end.toISOString().slice(0, 10)}`);
  console.log(`    last         ${periods[periods.length - 1]?.start.toISOString().slice(0, 10)} → ${periods[periods.length - 1]?.end.toISOString().slice(0, 10)}`);
  console.log(`  Delay:         ${args.delayMs}ms (floor 60000ms)`);
  console.log(`  Budget:        ${args.maxMinutes === null ? 'none (--max-minutes none)' : `${args.maxMinutes} min wall-clock`}`);
  console.log(`  Skip existing: ${args.skipExisting}`);
  console.log(`  Dry run:       ${args.dryRun}`);

  if (args.maxMinutes !== null && !args.skipExisting) {
    console.warn(
      '  WARNING: a budget is set but --skip-existing is not. A budgeted run that stops early can ' +
      'only resume if the next run skips what already landed. Add --skip-existing.',
    );
  }

  const spClient = new SpApiClient({
    region: regionConfig.region,
    clientId: env.SP_API_LWA_CLIENT_ID,
    clientSecret: env.SP_API_LWA_CLIENT_SECRET,
    refreshToken: regionConfig.refreshToken,
  });
  checkpoint('SpApiClient constructed');
  checkpoint('before getPgClient');
  let pg = await getPgClient();
  checkpoint('after getPgClient');

  // Resolve the ASIN set (requires pg for sku_master / sales_traffic lookups).
  checkpoint('before resolveAsins');
  const asins = await resolveAsins(pg, args, marketplaceIds);
  checkpoint('after resolveAsins');
  if (asins.length === 0) {
    throw new Error(
      'No ASINs resolved. Specify --asins, --brands, --top-n, or ensure brain.sku_master has active rows.',
    );
  }
  console.log(`  ASIN count:    ${asins.length}` + (
    args.asinsFilter ? ' (--asins explicit list)' :
    args.topN !== null ? ` (--top-n ${args.topN} by 30d units)` :
    args.brandsFilter ? ` (--brands ${args.brandsFilter.join('/')})` :
    ' (all active in brain.sku_master)'
  ));
  if (asins.length <= 20) {
    console.log(`    asins:       ${asins.join(', ')}`);
  } else {
    console.log(`    first 5:     ${asins.slice(0, 5).join(', ')}, ...`);
    console.log(`    last 5:      ${asins.slice(-5).join(', ')}`);
  }
  // Observed, not assumed: the median gap between consecutive SQP reports in
  // raw.sp_api_report is 103s across 15 production runs (p90 105s). Amazon's
  // own report generation, not the 60s createReport floor, is what sets the
  // pace, so estimating from --delay alone understates a run by ~70%. That
  // understatement is how the scheduled sweeps came to be scoped past their
  // own job timeout.
  const OBSERVED_MS_PER_CALL = 103_000;
  const msPerCall = Math.max(args.delayMs, OBSERVED_MS_PER_CALL);
  const totalTasks = periods.length * marketplaceIds.length * asins.length;
  const estDuration = (totalTasks * msPerCall / 1000 / 60 / 60).toFixed(1);
  console.log(`  Total calls:   ${totalTasks.toLocaleString()} (= ${periods.length} periods × ${marketplaceIds.length} markets × ${asins.length} ASINs)`);
  console.log(`  Est. duration: ~${estDuration} hours wall-clock at the observed ${(msPerCall / 1000).toFixed(0)}s per call, before any --skip-existing savings`);
  console.log('');

  if (args.dryRun) {
    console.log('--dry-run set — would request the calls outlined above. No API calls fired.');
    try { await pg.end(); } catch { /* */ }
    return;
  }

  // Hoisted so the catch branch below can close the row out. This CLI predates
  // withSyncRun() (src/lib/sync-run.ts) and still opens its own meta.sync_run
  // row by hand; see the note on the catch.
  let syncRunId: string | null = null;

  try {
    checkpoint('before meta.connection upsert');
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
    checkpoint('after meta.connection upsert');

    checkpoint('before meta.sync_run insert');
    const { rows: runRows } = await pg.query<{ sync_run_id: string }>(
      `INSERT INTO meta.sync_run (connection_id, source, object, mode, window_start, window_end)
       VALUES ($1, 'amazon_sp_api', 'search_query_performance_report', 'backfill', $2, $3)
       RETURNING sync_run_id`,
      [connectionId, fromDate.toISOString(), toDate.toISOString()],
    );
    const runId = runRows[0]!.sync_run_id;
    syncRunId = runId;
    checkpoint('after meta.sync_run insert');

    // A runner timeout is not the clean budget stop below: the process is being
    // killed, so it is a genuine failure and must read as one. GitHub sends
    // SIGINT (then SIGKILL a few seconds later) when timeout-minutes fires or
    // somebody cancels the job, which is just enough to close the row out
    // instead of leaving a 'running' zombie for the 24-hour orphan reaper.
    const onTerminate = (signal: NodeJS.Signals): void => {
      void (async () => {
        console.error(`\nReceived ${signal}. Marking this run failed: a kill is not a clean stop.`);
        try {
          await pg.query(
            `UPDATE meta.sync_run
                SET finished_at = NOW(), status = 'failed', error_message = $2
              WHERE sync_run_id = $1 AND status = 'running'`,
            [runId, `terminated by ${signal} (runner timeout or manual cancel)`],
          );
        } catch { /* connection may already be gone */ }
        process.exit(1);
      })();
    };
    process.once('SIGTERM', onTerminate);
    process.once('SIGINT', onTerminate);

    let existingKeys: Set<string> | undefined;
    if (args.skipExisting) {
      existingKeys = await loadExistingKeys(pg, args.periodType, marketplaceIds, asins, fromDate, toDate);
      console.log(`  Skip set:      ${existingKeys.size} (period, marketplace, ASIN) tuple(s) already present`);
    }

    // Load known-FATAL markers (migration 0046) unless --retry-fatals. Merged
    // into the same existingKeys skip set the backfill loop already honours,
    // so the marker set acts like "these tuples returned no data before, save
    // ~60s/call by not asking again". --retry-fatals leaves the markers alone
    // (the search-query side still writes a fresh marker if Amazon FATALs
    // again, with fail_count incremented).
    if (!args.retryFatals) {
      const fatalKeys = await loadFatalMarkers(pg, args.periodType, marketplaceIds, asins, fromDate, toDate);
      if (fatalKeys.size > 0) {
        console.log(`  Fatal markers: ${fatalKeys.size} (period, marketplace, ASIN) tuple(s) previously returned FATAL/CANCELLED — skipping (pass --retry-fatals to recheck)`);
        if (!existingKeys) existingKeys = new Set<string>();
        for (const k of fatalKeys) existingKeys.add(k);
      }
    } else {
      console.log(`  Retry fatals:  --retry-fatals set — known-FATAL tuples will be re-attempted`);
    }
    console.log('');

    // ------------------------------------------------------------------
    // Budgeted unit loop.
    //
    // The work is cut into (period, marketplace, ASIN batch) units and
    // backfillSqp() is called once per unit, so the budget can be checked at
    // every boundary rather than only once at the top of a multi-hour sweep.
    // Nothing is buffered across a unit: the upserts inside backfillSqp()
    // autocommit in batches of 500, so whatever a finished unit landed is
    // already committed and a stop between units never loses it.
    //
    // Batch size trades budget granularity against the cost of re-deriving the
    // skip set. It is no longer what bounds the overshoot: backfillSqp takes a
    // deadlineMs and checks it before every task, and caps each report poll at
    // the budget left, so the run stops at a task boundary rather than a unit
    // one.
    //
    // The old note here claimed a 10-ASIN unit was "about 17 minutes, the most
    // the run can overrun". That held only while every call behaved: across 15
    // production runs the median gap between consecutive SQP reports is 103s.
    // It stopped holding under --retry-fatals, where a unit is deliberately
    // full of tuples Amazon has already failed once and each is entitled to a
    // 30-minute poll. On 2026-08-13 the na leg opened new reports 4 and 21
    // minutes past its 300-minute budget and was killed by the 330-minute
    // backstop mid-poll; the eu leg finished 21 minutes over and only looked
    // fine because it landed inside the margin.
    // ------------------------------------------------------------------
    const ASIN_BATCH_SIZE = 10;

    type SqpUnit = WorkUnit & {
      period: { start: Date; end: Date };
      marketplaceId: string;
      asins: string[];
    };
    const units: SqpUnit[] = [];
    for (const period of periods) {
      const periodStartIso = period.start.toISOString().slice(0, 10);
      for (const marketplaceId of marketplaceIds) {
        for (let i = 0; i < asins.length; i += ASIN_BATCH_SIZE) {
          const batch = asins.slice(i, i + ASIN_BATCH_SIZE);
          // Same key shape backfillSqp() filters on, so taskCount is the number
          // of calls this unit will really make and "N remaining" is honest.
          const taskCount = batch.filter(
            (asin) => !existingKeys?.has(`${args.periodType}|${periodStartIso}|${marketplaceId}|${asin}`),
          ).length;
          units.push({
            label: `${periodStartIso} ${marketplaceId} asins ${i + 1}-${i + batch.length}`,
            taskCount,
            period,
            marketplaceId,
            asins: batch,
          });
        }
      }
    }

    const pendingTasks = remainingTaskCount(units, 0);
    console.log(`  Pending:       ${pendingTasks} call(s) across ${units.length} unit(s) of up to ${ASIN_BATCH_SIZE} ASIN(s)`);
    console.log('');

    checkpoint('before backfillSqp');
    const startedAt = Date.now();
    let tasksRun = 0;
    let tasksSkipped = 0;
    let tasksNoData = 0;
    let tasksFailed = 0;
    let totalRows = 0;
    let tasksDone = 0;
    let budgetExhausted = false;
    let remainingAtStop = 0;

    for (let i = 0; i < units.length; i++) {
      const unit = units[i]!;

      // Units with nothing left to do cost no API calls, so they never need to
      // spend budget; running them keeps backfillSqp's skip accounting right.
      if (unit.taskCount > 0) {
        const decision = checkRunBudget({
          startedAtMs: startedAt,
          nowMs: Date.now(),
          maxMinutes: args.maxMinutes,
          remainingTasks: remainingTaskCount(units, i),
        });
        if (decision.action === 'stop') {
          budgetExhausted = true;
          remainingAtStop = decision.remainingTasks;
          checkpoint(`budget gone before ${unit.label}`);
          console.log('');
          console.log(decision.message);
          break;
        }
      }

      const result = await backfillSqp({
        spClient,
        pg,
        connectionId,
        syncRunId: runId,
        marketplaceIds: [unit.marketplaceId],
        asins: unit.asins,
        periodType: args.periodType,
        fromDate: unit.period.start,
        toDate: unit.period.end,
        delayMs: args.delayMs,
        // The deadline the unit itself must respect. The check above decides
        // whether this unit may start; this decides what it may do once it has,
        // which is the half that was missing.
        ...(args.maxMinutes === null ? {} : { deadlineMs: startedAt + args.maxMinutes * 60_000 }),
        ...(existingKeys ? { existingKeys } : {}),
        onProgress: (info) => {
          tasksDone++;
          const pct = ((tasksDone / Math.max(1, pendingTasks)) * 100).toFixed(1).padStart(5);
          console.log(`  [${pct}%] ${info.periodStart} → ${info.periodEnd} ${info.marketplace.padEnd(15)} ${info.asin} → ${info.rows} rows`);
        },
      });

      pg = result.pg;
      tasksRun += result.tasksRun;
      tasksSkipped += result.tasksSkipped;
      tasksNoData += result.tasksNoData;
      tasksFailed += result.tasksFailed;
      totalRows += result.totalRows;

      // A unit that ran out of time mid-way ends the run too. Without this the
      // loop would come back for the next unit, fail the boundary check and
      // stop anyway, but it would report the wrong remaining count and it would
      // have spent another pacing sleep discovering what this already knows.
      if (result.budgetExhausted) {
        budgetExhausted = true;
        remainingAtStop = result.tasksUnstarted + remainingTaskCount(units, i + 1);
        checkpoint(`budget gone inside ${unit.label}`);
        console.log('');
        console.log(budgetExhaustedMessage(remainingAtStop));
        break;
      }
    }

    const durationMin = ((Date.now() - startedAt) / 60_000).toFixed(1);
    checkpoint('after backfillSqp');

    // 'partial' when the run stopped itself on the budget, 'success' when it
    // got through everything. Never written by the failure paths: a throw is
    // handled by the catch below, and a kill by the signal handler above.
    const runStatus = resolveRunStatus({ budgetExhausted });
    await pg.query(
      `UPDATE meta.sync_run
         SET finished_at = NOW(), status = $2,
             rows_fetched = $3, rows_upserted = $3
       WHERE sync_run_id = $1`,
      [runId, runStatus, totalRows],
    );

    console.log('');
    console.log(
      `Done in ${durationMin} min. ${tasksRun} call(s) made, ${tasksSkipped} skipped (--skip-existing), ` +
      `${tasksNoData} (asin, period) tuple(s) returned no data (FATAL/CANCELLED, logged to meta.sync_log), ` +
      `${totalRows} rows upserted across ${marketplaceIds.length} marketplace(s), ${periods.length} period(s), ${asins.length} ASIN(s).`,
    );
    console.log(`Run ${runId} marked '${runStatus}' in meta.sync_run.`);
    if (budgetExhausted) {
      console.log(
        `Stopped on the ${args.maxMinutes}-minute budget with ${remainingAtStop} call(s) unstarted. ` +
        `Everything already pulled is committed. Re-run the same command with --skip-existing to take the rest; ` +
        `exiting 0 because this was a clean stop, not a crash.`,
      );
    }
    if (tasksFailed > 0) {
      console.warn(
        `  ${tasksFailed} task(s) still failed after one retry (usually a transient Amazon report-queue backlog). ` +
        `Re-run the same command with --skip-existing to pick them up.`,
      );
    }
  } catch (err) {
    // A crash stays a failure. This CLI does not use withSyncRun(), so it has
    // to close its own row out: without this, a throw left the row at 'running'
    // for the 24-hour orphan reaper, which is the same "dead feed reads as
    // busy" hole the budget stop closes.
    if (syncRunId) {
      try {
        await pg.query(
          `UPDATE meta.sync_run
              SET finished_at = NOW(), status = 'failed', error_message = $2
            WHERE sync_run_id = $1 AND status = 'running'`,
          [syncRunId, err instanceof Error ? err.message : String(err)],
        );
      } catch (updateErr) {
        console.error(`Could not mark sync_run ${syncRunId} failed: ${(updateErr as Error).message}`);
      }
    }
    throw err;
  } finally {
    try { await pg.end(); } catch { /* may already be ended by recent eviction */ }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
