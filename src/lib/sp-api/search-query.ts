// ============================================================================
// Brand Analytics — Search Query Performance Report
//
// Report type: GET_BRAND_ANALYTICS_SEARCH_QUERY_PERFORMANCE_REPORT
// Response format: JSON
//
// Key facts (see [[amazon-brand-analytics]] memory):
//
//   - 17-month lookback for monthly reports — much longer than the 65-95 day
//     Ads API retention. This is the right tool for YoY query analysis.
//
//   - `asin` reportOption is REQUIRED (confirmed 2026-05-30 via the
//     diagnostic CLI's error doc). One createReport = one
//     (period, marketplace, ASIN) tuple. There is no "all ASINs at once"
//     mode any more.
//
//   - Per-ASIN responses are small (~50-500 KB) — no streaming-parse needed.
//     Original streaming refactor (#56) was solving a problem the per-ASIN
//     requirement made moot; this file is the cleanup.
//
//   - One PERIOD per call (week / month / quarter). dataStartTime and
//     dataEndTime must align to the period boundary or Amazon 400s.
//
//   - Period types: WEEK (Sun-Sat), MONTH (calendar), QUARTER (calendar
//     Q1-Q4).
//
//   - Brand Analytics access requires Brand Registry enrolment + the
//     "Brand Analytics" SP-API role. RW has both.
//
//   - Shares come back as percentages (0-100). We store as fractions
//     (0.0-1.0) for consistency with brain.sales_traffic_daily — same
//     convention as buy-box percentage etc.
// ============================================================================

import { Client as PgClient } from 'pg';
import { createReadStream, unlinkSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import parserStream from 'stream-json';
import pick from 'stream-json/filters/pick.js';
import streamArray from 'stream-json/streamers/stream-array.js';
import { SpApiClient } from './client.js';
import { downloadReportToFile, ReportFatalError, ReportCancelledError } from './reports.js';
import { getPgClient } from '../supabase.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export type SqpPeriodType = 'WEEK' | 'MONTH' | 'QUARTER';

// Conservative default pacing. Amazon's documented quota for SQP
// createReport is 0.0222 req/s (= 1 per 45s) with burst 10. 60s sits
// comfortably under that.
const SQP_MIN_DELAY_MS = 60_000;

/**
 * Elapsed-aware pacing: how long to sleep before the NEXT createReport so that
 * consecutive createReport starts are at least `floorMs` apart. Each task
 * already spends ~40-60s generating, polling and downloading its report, and
 * that time counts toward the spacing, so we only sleep the remainder. This
 * keeps us under Amazon's ~1 req/45s createReport limit without adding a full
 * fixed delay ON TOP of every report's generation time (the old behaviour,
 * which roughly doubled wall-clock and pushed long sweeps past the 6h CI cap).
 * Returns 0 for the first task (lastStartMs <= 0) or when the floor has already
 * elapsed during the previous task.
 */
/**
 * Days after a period closes before Amazon reliably publishes Brand Analytics
 * for it. Four is deliberately conservative: the documented lag is "a few days"
 * and the cost of waiting one run is a delay, while the cost of not waiting was
 * an 87% coverage loss for July 2026 that only --retry-fatals can undo.
 */
export const SQP_PUBLISH_LAG_DAYS = 4;

/**
 * Has Amazon had a fair chance to publish this period yet?
 *
 * A FATAL on a period that is still open, or that closed yesterday, means "not
 * yet". A FATAL on a period that closed a fortnight ago means "never, there is
 * no data for this ASIN". Only the second deserves a permanent marker, and
 * conflating them is what emptied July.
 *
 * Exported so it can be tested without a database or a network call.
 */
export function isPeriodPublishable(
  periodType: SqpPeriodType,
  periodStart: Date,
  now: Date = new Date(),
): boolean {
  const end = periodType === 'MONTH' ? monthPeriod(periodStart).end
    : periodType === 'QUARTER' ? quarterPeriod(periodStart).end
    : weekPeriod(periodStart).end;
  const publishableFrom = new Date(end.getTime() + SQP_PUBLISH_LAG_DAYS * 86_400_000);
  return now.getTime() >= publishableFrom.getTime();
}

export function remainingSpacingMs(lastStartMs: number, nowMs: number, floorMs: number): number {
  if (lastStartMs <= 0) return 0;
  return Math.max(0, floorMs - (nowMs - lastStartMs));
}

interface SearchQueryAsinRow {
  asin?: string;
  startDate?: string;
  endDate?: string;
  searchQueryData?: {
    searchQuery?: string;
    searchQueryScore?: number;
    searchQueryVolume?: number;
  };
  impressionData?: {
    totalQueryImpressionCount?: number;
    asinImpressionCount?: number;
    asinImpressionShare?: number;
  };
  clickData?: {
    totalClickCount?: number;
    asinClickCount?: number;
    asinClickShare?: number;
  };
  cartAddData?: {
    totalCartAddCount?: number;
    asinCartAddCount?: number;
    asinCartAddShare?: number;
  };
  purchaseData?: {
    totalPurchaseCount?: number;
    asinPurchaseCount?: number;
    asinPurchaseShare?: number;
  };
}

interface SqpReportResponse {
  reportSpecification?: unknown;
  dataByAsin?: SearchQueryAsinRow[];
}

// Shares come back as 0-100 percentages; convert to 0.0-1.0 fractions for
// storage consistency with brain.sales_traffic_daily.
const pctToFrac = (n: number | null | undefined): number | null =>
  (n === null || n === undefined) ? null : n / 100;

export interface IngestSqpPeriodOptions {
  spClient: SpApiClient;
  pg: PgClient;
  connectionId: string;
  syncRunId: string;
  marketplaceId: string;
  asin: string;             // required as of 2026-05-30 — Amazon's API rejects without it
  periodType: SqpPeriodType;
  periodStart: Date;        // inclusive, aligned to period boundary
  periodEnd: Date;          // inclusive (23:59:59 at the call site)
  /**
   * Cap on the report poll for this one tuple. Omitted means the poller's
   * 30-minute default. A budgeted caller passes what is actually left, so a
   * single stuck report cannot outlive the run's deadline.
   */
  maxWaitMs?: number;
}

/**
 * Pull one period's SQP report for ONE (marketplace, ASIN), land the raw
 * payload, upsert per-query rows into brain.search_query_performance.
 *
 * Download path: createReport + poll + streaming download to a temp file
 * (decompressed). Reading + JSON.parse from disk avoids holding two copies
 * of the report body in memory at the same time. SQP responses can be
 * larger than expected for some periods (~hundreds of MB observed during
 * the 2026-05-31 1-ASIN test); the on-disk path is robust regardless of
 * size.
 */
export async function ingestSqpPeriod(opts: IngestSqpPeriodOptions): Promise<{
  rowsUpserted: number;
  skipped?: 'fatal' | 'cancelled';
}> {
  // Choose a temp file path. Use a per-call random suffix to avoid
  // collisions if two CLI processes happen to overlap.
  const tmpRoot = join(tmpdir(), 'operator-datacore-sqp');
  try { mkdirSync(tmpRoot, { recursive: true }); } catch { /* exists */ }
  const tmpPath = join(tmpRoot, `sqp-${opts.marketplaceId}-${opts.asin}-${opts.periodStart.toISOString().slice(0,10)}-${Date.now()}.json`);

  let meta: { reportId: string; reportDocumentId?: string; processingStatus: string };
  let bytesWritten: number;
  try {
    let downloadResult;
    try {
      downloadResult = await downloadReportToFile(opts.spClient, {
        reportType: 'GET_BRAND_ANALYTICS_SEARCH_QUERY_PERFORMANCE_REPORT',
        marketplaceIds: [opts.marketplaceId],
        dataStartTime: opts.periodStart,
        dataEndTime: opts.periodEnd,
        reportOptions: {
          reportPeriod: opts.periodType,
          asin: opts.asin,
        },
        ...(opts.maxWaitMs === undefined ? {} : { maxWaitMs: opts.maxWaitMs }),
      }, tmpPath);
    } catch (err) {
      // FATAL / CANCELLED for SQP empirically means: no data for this
      // (period, marketplace, asin) tuple — typically pre-launch or
      // not-yet-published. Log a warning and skip. Anything else propagates.
      if (err instanceof ReportFatalError || err instanceof ReportCancelledError) {
        const reason = err instanceof ReportFatalError ? 'fatal' : 'cancelled';
        const periodStartStr = opts.periodStart.toISOString().slice(0, 10);
        const message =
          `No SQP data for (asin=${opts.asin}, marketplace=${opts.marketplaceId}, ` +
          `${opts.periodType.toLowerCase()}=${periodStartStr}) — Amazon returned ${reason.toUpperCase()}. ` +
          `Likely pre-launch or not-yet-published.`;
        await opts.pg.query(
          `INSERT INTO meta.sync_log (sync_run_id, level, message, payload)
           VALUES ($1, 'warn', $2, $3)`,
          [
            opts.syncRunId,
            message,
            JSON.stringify({
              report_id: err.reportId,
              status: reason.toUpperCase(),
              asin: opts.asin,
              marketplace_id: opts.marketplaceId,
              period_type: opts.periodType,
              period_start: periodStartStr,
            }),
          ],
        );
        // Persistent marker (migration 0046) so subsequent runs can skip this
        // tuple without spending another minute per call discovering Amazon
        // still has no data. fail_count increments on repeat hits — operator
        // can DELETE markers if they want to recheck tuples Amazon may have
        // caught up on, or pass --retry-fatals to bypass the filter entirely.
        //
        // Only for a period Amazon has actually had the chance to publish.
        // FATAL on an open or just-closed period means "not yet", not "never",
        // and a permanent marker turns a timing answer into a permanent one.
        //
        // This had already happened three times over, found 2026-08-13:
        //   MONTH 2026-07-01  75 UK / 78 US markers written 15-16 July, while
        //                     July was still running. July now holds data for
        //                     10 UK and 6 ASINs against June's 74 and 72.
        //   MONTH 2026-08-01  52 UK / 43 US markers written on the 8th, for a
        //                     month that has not ended yet.
        //   WEEK  2026-07-26  80 UK / 79 US markers written on the 31st, four
        //                     days before that week closed.
        //
        // Recovering a poisoned period needs --retry-fatals; preventing the
        // next one is this guard.
        if (isPeriodPublishable(opts.periodType, opts.periodStart)) {
          await opts.pg.query(
            `INSERT INTO meta.report_fatal_marker
               (object, marketplace_id, asin, period_type, period_start, reason)
             VALUES ('search_query_performance_report', $1, $2, $3, $4, $5)
             ON CONFLICT (object, marketplace_id, asin, period_type, period_start) DO UPDATE
               SET last_seen_at = NOW(),
                   fail_count = meta.report_fatal_marker.fail_count + 1,
                   reason = EXCLUDED.reason`,
            [opts.marketplaceId, opts.asin, opts.periodType, periodStartStr, reason],
          );
        }
        return { rowsUpserted: 0, skipped: reason };
      }
      throw err;
    }
    meta = downloadResult.meta;
    bytesWritten = downloadResult.bytesWritten;

    // 1. Land metadata in raw.sp_api_report — payload as an empty stub
    //    since the real document is on disk and could be hundreds of MB.
    //    reportDocumentId is preserved so the original is re-fetchable.
    const rawInsert = await opts.pg.query<{ raw_id: number }>(
      `INSERT INTO raw.sp_api_report
        (connection_id, sync_run_id, report_type, report_id, document_id, marketplace_ids,
         data_start_time, data_end_time, processing_status, payload, payload_bytes, fetched_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '{}'::jsonb, $10, NOW())
       ON CONFLICT (report_type, report_id) DO UPDATE
         SET processing_status = EXCLUDED.processing_status, parsed_at = NULL
       RETURNING raw_id`,
      [
        opts.connectionId,
        opts.syncRunId,
        'GET_BRAND_ANALYTICS_SEARCH_QUERY_PERFORMANCE_REPORT',
        meta.reportId,
        meta.reportDocumentId ?? null,
        [opts.marketplaceId],
        opts.periodStart.toISOString(),
        opts.periodEnd.toISOString(),
        meta.processingStatus,
        bytesWritten,
      ],
    );
    const rawId = rawInsert.rows[0]!.raw_id;

    // 2. Stream-parse from disk, batch upsert. Never holds the full JSON
    //    object tree in memory.
    //
    //    File source is well-behaved for stream-json's backpressure (the
    //    same pattern failed in #56 with a fetch-stream source, but the
    //    fix in #62 separated download from parse — both are now
    //    individually well-behaved).
    const BATCH_SIZE = 500;
    let rowsUpserted = 0;
    type Row = {
      startStr: string; endStr: string; asin: string; query: string;
      score: number | null; volume: number | null;
      impressions: number | null; clicks: number | null;
      cartAdds: number | null; purchases: number | null;
      impressionShare: number | null; clickShare: number | null;
      cartAddShare: number | null; purchaseShare: number | null;
    };
    const batch: Row[] = [];

    const flush = async (): Promise<void> => {
      if (batch.length === 0) return;
      const params: unknown[] = [];
      const valuesClauses: string[] = [];
      for (const v of batch) {
        const idx = params.length;
        params.push(
          opts.periodType, v.startStr, v.endStr, opts.marketplaceId, v.asin, v.query,
          v.score, v.volume,
          v.impressions, v.clicks, v.cartAdds, v.purchases,
          v.impressionShare, v.clickShare, v.cartAddShare, v.purchaseShare,
          rawId,
        );
        const ph = Array.from({ length: 17 }, (_, k) => `$${idx + k + 1}`);
        valuesClauses.push(`(${ph.join(',')}, NOW())`);
      }
      await opts.pg.query(
        `INSERT INTO brain.search_query_performance (
            period_type, period_start, period_end, marketplace_id, asin, search_query,
            search_query_score, search_query_volume,
            impressions, clicks, cart_adds, purchases,
            impression_share, click_share, cart_add_share, purchase_share,
            raw_id, ingested_at
         ) VALUES ${valuesClauses.join(',')}
         ON CONFLICT (period_type, period_start, marketplace_id, asin, search_query) DO UPDATE SET
           period_end           = EXCLUDED.period_end,
           search_query_score   = EXCLUDED.search_query_score,
           search_query_volume  = EXCLUDED.search_query_volume,
           impressions          = EXCLUDED.impressions,
           clicks               = EXCLUDED.clicks,
           cart_adds            = EXCLUDED.cart_adds,
           purchases            = EXCLUDED.purchases,
           impression_share     = EXCLUDED.impression_share,
           click_share          = EXCLUDED.click_share,
           cart_add_share       = EXCLUDED.cart_add_share,
           purchase_share       = EXCLUDED.purchase_share,
           raw_id               = EXCLUDED.raw_id,
           ingested_at          = NOW()`,
        params,
      );
      rowsUpserted += batch.length;
      batch.length = 0;
    };

    const pipeline = createReadStream(tmpPath)
      .pipe(parserStream())
      .pipe(pick.asStream({ filter: 'dataByAsin' }))
      .pipe(streamArray.asStream());

    for await (const chunk of pipeline as AsyncIterable<{ value: SearchQueryAsinRow }>) {
      const r = chunk.value;
      const asin = r.asin;
      const sqd = r.searchQueryData ?? {};
      const query = sqd.searchQuery;
      if (!asin || !query) continue;

      batch.push({
        startStr: r.startDate ?? opts.periodStart.toISOString().slice(0, 10),
        endStr:   r.endDate   ?? opts.periodEnd.toISOString().slice(0, 10),
        asin, query,
        score:           sqd.searchQueryScore ?? null,
        volume:          sqd.searchQueryVolume ?? null,
        impressions:     r.impressionData?.totalQueryImpressionCount ?? null,
        clicks:          r.clickData?.totalClickCount ?? null,
        cartAdds:        r.cartAddData?.totalCartAddCount ?? null,
        purchases:       r.purchaseData?.totalPurchaseCount ?? null,
        impressionShare: pctToFrac(r.impressionData?.asinImpressionShare),
        clickShare:      pctToFrac(r.clickData?.asinClickShare),
        cartAddShare:    pctToFrac(r.cartAddData?.asinCartAddShare),
        purchaseShare:   pctToFrac(r.purchaseData?.asinPurchaseShare),
      });

      if (batch.length >= BATCH_SIZE) await flush();
    }
    await flush();

    await opts.pg.query(
      'UPDATE raw.sp_api_report SET parsed_at = NOW() WHERE raw_id = $1',
      [rawId],
    );

    return { rowsUpserted };
  } finally {
    // Clean up the temp file regardless of outcome.
    try { unlinkSync(tmpPath); } catch { /* doesn't exist */ }
  }
}

// ----------------------------------------------------------------------------
// Period helpers — align dates to Amazon's boundary expectations.
// ----------------------------------------------------------------------------

export function monthPeriod(d: Date): { start: Date; end: Date } {
  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0, 23, 59, 59));
  return { start, end };
}

export function quarterPeriod(d: Date): { start: Date; end: Date } {
  const qStartMonth = Math.floor(d.getUTCMonth() / 3) * 3;
  const start = new Date(Date.UTC(d.getUTCFullYear(), qStartMonth, 1));
  const end = new Date(Date.UTC(d.getUTCFullYear(), qStartMonth + 3, 0, 23, 59, 59));
  return { start, end };
}

export function weekPeriod(d: Date): { start: Date; end: Date } {
  const day = d.getUTCDay();
  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day));
  const end = new Date(start.getTime() + 6 * 86_400_000 + (86_400_000 - 1));
  return { start, end };
}

export function listPeriods(periodType: SqpPeriodType, fromDate: Date, toDate: Date): Array<{ start: Date; end: Date }> {
  const align = periodType === 'WEEK' ? weekPeriod
              : periodType === 'MONTH' ? monthPeriod
              : quarterPeriod;
  // Step to start-of-next-period directly from cursor.start. The previous
  // approach (cursor.end.getTime() + 1) was fragile: monthPeriod /
  // quarterPeriod return end at 23:59:59.000 (second precision), so +1ms
  // lands at 23:59:59.001 which is STILL in the same period, and the loop
  // never advances. That's the infinite loop responsible for the ~40s OOMs
  // seen on every SQP backfill attempt — heap fills with re-pushed period
  // objects until V8 gives up at 4GB.
  const periods: Array<{ start: Date; end: Date }> = [];
  let cursor = align(fromDate);
  while (cursor.start <= toDate) {
    periods.push(cursor);
    const s = cursor.start;
    let nextStart: Date;
    if (periodType === 'WEEK') {
      nextStart = new Date(s.getTime() + 7 * 86_400_000);
    } else if (periodType === 'MONTH') {
      nextStart = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + 1, 1));
    } else {
      nextStart = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + 3, 1));
    }
    cursor = align(nextStart);
  }
  return periods;
}

// ----------------------------------------------------------------------------
// Backfill — iterate (period × marketplace × ASIN) with keepalive.
// ----------------------------------------------------------------------------

export interface BackfillSqpOptions {
  spClient: SpApiClient;
  pg: PgClient;
  connectionId: string;
  syncRunId: string;
  marketplaceIds: string[];
  asins: string[];                   // required — see header notes
  periodType: SqpPeriodType;
  fromDate: Date;
  toDate: Date;
  /** Override the 60s minimum pace. Floor is enforced. */
  delayMs?: number;
  /** Set of `${periodType}|${periodStartYYYY-MM-DD}|${marketplaceId}|${asin}` keys to skip. */
  existingKeys?: Set<string>;
  /**
   * Epoch ms the run must not work past. Omitted means no deadline.
   *
   * The CLI already refuses to START a unit once its budget is gone, but a unit
   * is ten tuples and each is entitled to a 30-minute report poll, so the check
   * between units cannot bound what happens inside one. On 2026-08-13 the na
   * leg opened new reports 4 and 21 minutes after its budget expired and was
   * killed by the job backstop still polling. Passing the deadline down means
   * the task loop can stop at a task boundary, and each poll can be capped at
   * what is genuinely left rather than at a flat half hour.
   */
  deadlineMs?: number;
  onProgress?: (info: {
    periodStart: string;
    periodEnd: string;
    marketplace: string;
    asin: string;
    rows: number;
    done: number;
    total: number;
  }) => void;
}

export async function backfillSqp(opts: BackfillSqpOptions): Promise<{
  periodCount: number;
  asinCount: number;
  tasksRun: number;
  tasksSkipped: number;
  tasksNoData: number;        // (asin, period, marketplace) tuples Amazon returned FATAL/CANCELLED for
  tasksFailed: number;        // tasks that errored (e.g. report-queue timeout) AND failed the one retry
  totalRows: number;
  pg: PgClient;
  /** True when the deadline stopped this call before its task list was done. */
  budgetExhausted: boolean;
  /** Tasks never started because the deadline arrived first. */
  tasksUnstarted: number;
}> {
  const requestedDelay = opts.delayMs ?? SQP_MIN_DELAY_MS;
  const effectiveDelay = Math.max(requestedDelay, SQP_MIN_DELAY_MS);
  if (requestedDelay < SQP_MIN_DELAY_MS) {
    console.warn(
      `[sqp] delayMs=${requestedDelay} requested but the SQP createReport ` +
      `quota documents ~1 req/45s. Floor is ${SQP_MIN_DELAY_MS}ms. Raising.`,
    );
  }

  const periods = listPeriods(opts.periodType, opts.fromDate, opts.toDate);

  type Task = { periodStartIso: string; marketplaceId: string; asin: string };
  const allTasks: Task[] = [];
  for (const p of periods) {
    const periodStartIso = p.start.toISOString().slice(0, 10);
    for (const marketplaceId of opts.marketplaceIds) {
      for (const asin of opts.asins) {
        allTasks.push({ periodStartIso, marketplaceId, asin });
      }
    }
  }

  const tasks = opts.existingKeys
    ? allTasks.filter((t) => !opts.existingKeys!.has(`${opts.periodType}|${t.periodStartIso}|${t.marketplaceId}|${t.asin}`))
    : allTasks;
  const tasksSkipped = allTasks.length - tasks.length;

  if (tasks.length === 0) {
    return { periodCount: periods.length, asinCount: opts.asins.length, tasksRun: 0, tasksSkipped, tasksNoData: 0, tasksFailed: 0, totalRows: 0, pg: opts.pg, budgetExhausted: false, tasksUnstarted: 0 };
  }

  let activePg: PgClient = opts.pg;
  let totalRows = 0;
  let done = 0;
  let tasksNoData = 0;
  const failures: Task[] = [];

  const runTask = async (
    t: Task,
    period: { start: Date; end: Date },
    budgetMs: number | null,
  ): Promise<number> => {
    const { rowsUpserted, skipped } = await ingestSqpPeriod({
      spClient: opts.spClient,
      pg: activePg,
      connectionId: opts.connectionId,
      syncRunId: opts.syncRunId,
      marketplaceId: t.marketplaceId,
      asin: t.asin,
      periodType: opts.periodType,
      periodStart: period.start,
      periodEnd: period.end,
      // Only ever tightens the poller's own 30-minute cap. A report that cannot
      // finish inside the budget left is not going to be waited out; it throws,
      // gets logged, and a later --skip-existing run picks the tuple up.
      ...(budgetMs === null ? {} : { maxWaitMs: budgetMs }),
    });
    totalRows += rowsUpserted;
    if (skipped) tasksNoData++;
    return rowsUpserted;
  };

  // Timestamp of the last task's start (≈ its createReport). Used to space
  // createReport starts >= effectiveDelay apart, counting each report's own
  // poll/download time toward the gap. See remainingSpacingMs.
  let lastTaskStartAt = 0;

  // Budget left for the whole run, or null when there is no deadline. Two jobs:
  // decide whether another task may start at all, and cap the poll of the one
  // that does. Both are needed. Stopping between tasks without capping the poll
  // still lets the last task run 30 minutes past the deadline, which on a
  // 300-minute budget inside a 330-minute job is the whole margin.
  const budgetLeft = (): number | null =>
    opts.deadlineMs === undefined ? null : Math.max(0, opts.deadlineMs - Date.now());

  let budgetExhausted = false;
  let tasksUnstarted = 0;

  for (let ti = 0; ti < tasks.length; ti++) {
    const t = tasks[ti]!;
    const period = periods.find((p) => p.start.toISOString().slice(0, 10) === t.periodStartIso)!;

    // Checked before the pacing sleep as well as before the call: waiting a
    // minute to start work that is already out of time helps nobody.
    if (budgetLeft() === 0) {
      budgetExhausted = true;
      tasksUnstarted = tasks.length - ti;
      console.warn(
        `[sqp] deadline reached with ${tasksUnstarted} task(s) unstarted — stopping cleanly. ` +
        `Everything already pulled is committed; re-run with --skip-existing to take the rest.`,
      );
      break;
    }

    const wait = remainingSpacingMs(lastTaskStartAt, Date.now(), effectiveDelay);
    if (wait > 0) {
      // Never sleep past the deadline. Otherwise the pacing gap alone (60s)
      // can carry the run over, and it would then wake only to stop.
      const cappedWait = Math.min(wait, budgetLeft() ?? wait);
      if (cappedWait > 0) activePg = await sleepWithKeepalive(cappedWait, activePg);
    }
    lastTaskStartAt = Date.now();

    let rowsUpserted = 0;
    try {
      rowsUpserted = await runTask(t, period, budgetLeft());
    } catch (err) {
      // A single slow/queued report (e.g. an SQP IN_QUEUE timeout) must NOT abort
      // the whole multi-hour backfill. Log it, queue it for one end-of-run retry,
      // and carry on with the remaining tasks.
      failures.push(t);
      console.warn(`[sqp] task FAILED (${t.periodStartIso} ${t.marketplaceId} ${t.asin}): ${(err as Error).message} — continuing`);
    }

    done++;
    opts.onProgress?.({
      periodStart: period.start.toISOString().slice(0, 10),
      periodEnd: period.end.toISOString().slice(0, 10),
      marketplace: t.marketplaceId,
      asin: t.asin,
      rows: rowsUpserted,
      done,
      total: tasks.length,
    });
    // Pacing happens BEFORE each task now (see remainingSpacingMs), so nothing
    // to sleep here.
  }

  // One end-of-run retry pass for tasks that errored (usually a transient Amazon
  // report-queue backlog). Still-failing tasks are reported, not thrown;
  // --skip-existing means a later re-run will pick them up too.
  let tasksFailed = 0;
  if (failures.length > 0 && budgetLeft() === 0) {
    // The retry pass is a nicety, not a duty: every failure here is recoverable
    // by the next --skip-existing run. Spending budget we do not have on it is
    // how a run gets killed instead of stopping, and a killed run leaves its
    // sync_run row at 'running' for the reaper, which is the hole this whole
    // budget exists to close.
    tasksFailed = failures.length;
    console.warn(
      `[sqp] deadline reached; skipping the retry pass for ${failures.length} failed task(s). ` +
      `Re-run with --skip-existing to pick them up.`,
    );
    budgetExhausted = true;
  } else if (failures.length > 0) {
    console.warn(`[sqp] retrying ${failures.length} failed task(s) once...`);
    for (let fi = 0; fi < failures.length; fi++) {
      const t = failures[fi]!;
      if (budgetLeft() === 0) {
        // Same reasoning mid-pass: stop retrying rather than be killed doing it.
        const notRetried = failures.length - fi;
        tasksFailed += notRetried;
        console.warn(`[sqp] deadline reached during the retry pass; ${notRetried} not retried.`);
        budgetExhausted = true;
        break;
      }
      const period = periods.find((p) => p.start.toISOString().slice(0, 10) === t.periodStartIso)!;
      const wait = remainingSpacingMs(lastTaskStartAt, Date.now(), effectiveDelay);
      if (wait > 0) {
        const cappedWait = Math.min(wait, budgetLeft() ?? wait);
        if (cappedWait > 0) activePg = await sleepWithKeepalive(cappedWait, activePg);
      }
      lastTaskStartAt = Date.now();
      try {
        await runTask(t, period, budgetLeft());
      } catch (err) {
        tasksFailed++;
        console.warn(`[sqp] retry STILL FAILED (${t.periodStartIso} ${t.marketplaceId} ${t.asin}): ${(err as Error).message}`);
      }
    }
  }

  return {
    periodCount: periods.length,
    asinCount: opts.asins.length,
    // Tasks actually attempted. Counting the whole list here would tell a
    // budget-stopped run it made calls it never made.
    tasksRun: tasks.length - tasksUnstarted,
    tasksSkipped,
    tasksNoData,
    tasksFailed,
    totalRows,
    pg: activePg,
    budgetExhausted,
    tasksUnstarted,
  };
}

/**
 * Sleep for totalMs, pinging pg every ~60s; reconnect on failure. Same
 * pattern as sales-traffic's helper (#49).
 */
async function sleepWithKeepalive(totalMs: number, pg: PgClient): Promise<PgClient> {
  const PING_INTERVAL_MS = 60_000;
  const start = Date.now();
  let active = pg;
  while (Date.now() - start < totalMs) {
    const remaining = totalMs - (Date.now() - start);
    await sleep(Math.min(PING_INTERVAL_MS, remaining));
    if (Date.now() - start >= totalMs) break;
    try {
      await active.query('SELECT 1');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[sqp] keepalive ping failed (${msg}); reconnecting`);
      try { await active.end(); } catch { /* old client already dead */ }
      active = await getPgClient();
    }
  }
  return active;
}
