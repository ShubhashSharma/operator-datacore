// ============================================================================
// FBA removal and disposal orders, via the Reports API flat file
//   GET_FBA_FULFILLMENT_REMOVAL_ORDER_DETAIL_DATA
//
// WHY (2026-08-13): /storage-review decides whether to hold, clear, remove or
// dispose of stock, so the cost of an exit is the number it is weighing. That
// cost is currently unattributable. GBP 7,136 of FBADisposalFee and
// FBARemovalFee rows in brain.financial_events carry no SKU and no ASIN.
//
// The parser is not at fault. parseServiceFeeEvent in finances.ts already reads
// ev.SellerSKU and ev.AsinForServiceFee; Amazon does not send either on these
// events. Checked across all ten ServiceFeeEvent subtypes: zero SKU, zero ASIN.
//
// Every one of them does carry an amazon_order_id, and that is the way in. The
// ids come in two shapes and need different treatment:
//
//   removal order   718 rows, 218 ids, GBP 6,530 (92%)  -> this report
//   sales order     232 rows, 145 ids, GBP   606        -> brain.order_items
//
// This module lands the first of those. The report maps a removal order to its
// SKUs, FNSKUs, dispositions and quantities, which is what makes the fee
// divisible. analytics.removal_disposal_cost_by_asin does the dividing.
//
// WHAT THE LIVE REPORT ACTUALLY LOOKS LIKE (probed 2026-08-13, both regions,
// 730-day window, 3,492 rows across 1,311 removal orders):
//
//   * Columns are
//       request-date, order-id, order-source, order-type, service-speed,
//       order-status, last-updated-date, sku, fnsku, disposition,
//       requested-quantity, cancelled-quantity, disposed-quantity,
//       shipped-quantity, in-process-quantity, removal-fee, currency
//     The NA report OMITS service-speed entirely. Headers are therefore matched
//     by alias, never by position, the same way the storage-fee parser does it.
//
//   * order-id covers both id shapes seen on the fee events: date-coded
//     (260813VP6) for seller-initiated removals and opaque ten-character
//     (Jxh/WJWZKj, d9N+E2rse5) for the automated removal systems. Both are
//     removal orders. All 218 fee-bearing ids were found in this report, so the
//     report is a complete answer for the removal-order-shaped 92%.
//
//   * order-type is Disposal, Return or Liquidations, and is constant within an
//     order (checked: zero orders carry more than one). This is the column that
//     tells "destroyed" apart from "returned to seller", which /storage-review
//     needs, because they are different business events. disposition is a
//     separate axis, Sellable or Unsellable.
//
//   * removal-fee is populated on roughly half the lines and blank on the rest,
//     so it cannot be the cost. It is stored for cross-checking only; the money
//     that has to reconcile is the fee event, not the report.
//
//   * request-date comes back in whatever offset Amazon feels like (+02:00 on
//     one call, +05:30 on the next for the same rows), so it is parsed to an
//     absolute instant and never string-sliced for a date.
//
//   * The report has no marketplace or country column. Marketplace therefore
//     comes from the fee event, through analytics.financial_events_attributed,
//     not from here. Guessing it from currency would misfile every EUR line.
//
//   * The same (order, sku, fnsku, disposition) appears on two report lines in
//     6 cases out of 3,492: Amazon splits one SKU across two lines with no
//     column that distinguishes them. Those are folded into one row with the
//     quantities summed, which is exactly what apportionment needs and loses
//     nothing. report_line_count records the fold so it stays auditable.
// ============================================================================

import type { Client as PgClient } from 'pg';
import type { SpApiClient } from './client.js';
import type { SpApiRegion } from './endpoints.js';
import { downloadReportToFile, parseTsv, ReportCancelledError } from './reports.js';

export const REMOVAL_ORDER_REPORT_TYPE = 'GET_FBA_FULFILLMENT_REMOVAL_ORDER_DETAIL_DATA';

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/**
 * What physically happened to the units, in the planner's words rather than
 * Amazon's. Return and Disposal are genuinely different outcomes: one puts
 * stock back within reach, the other ends it, and a review that cannot tell
 * them apart cannot price the choice it is being asked to make.
 */
export type ExitRoute = 'returned_to_seller' | 'destroyed' | 'liquidated' | 'unknown';

/** Amazon order-type to exit route. Unrecognised values stay 'unknown'. */
export function exitRouteForOrderType(orderType: string | null | undefined): ExitRoute {
  switch ((orderType ?? '').trim().toLowerCase()) {
    case 'return': return 'returned_to_seller';
    case 'disposal': return 'destroyed';
    case 'liquidations':
    case 'liquidation': return 'liquidated';
    default: return 'unknown';
  }
}

/** The two id shapes a removal or disposal fee event can carry. */
export type OrderIdShape = 'sales_order' | 'removal_order' | 'none';

/**
 * Which attribution path a fee event's amazon_order_id belongs on.
 *
 * A sales order is the fixed 3-7-7 digit form (204-5969341-9073931). Anything
 * else non-empty is a removal order: both the date-coded and the opaque
 * ten-character forms, which this report resolves alike. Verified on the live
 * lake: no removal-shaped id collides with a row in brain.order_items, so the
 * two paths cannot both claim the same fee.
 */
export function classifyOrderIdShape(orderId: string | null | undefined): OrderIdShape {
  const id = (orderId ?? '').trim();
  if (id === '') return 'none';
  return /^\d{3}-\d{7}-\d{7}$/.test(id) ? 'sales_order' : 'removal_order';
}

// ---------------------------------------------------------------------------
// Flat-file parsing
// ---------------------------------------------------------------------------

/** Normalise a header for alias matching: lower case, drop spaces, - and _. */
function norm(header: string): string {
  return header.toLowerCase().replace(/[\s_-]+/g, '');
}

/** First present, non-empty value among a set of header aliases. */
function pick(
  row: Record<string, string>,
  normMap: ReadonlyMap<string, string>,
  aliases: readonly string[],
): string | undefined {
  for (const alias of aliases) {
    const key = normMap.get(norm(alias));
    if (key === undefined) continue;
    const value = row[key];
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

/**
 * Quantity cells are blank rather than zero whenever the column does not apply
 * to that order type (disposed-quantity is empty on every Return line, and
 * shipped-quantity on every Disposal line). Blank means zero here, and a
 * negative is floored at zero so it cannot cancel out a real line's units.
 */
function parseQuantity(raw: string | undefined): number {
  if (raw === undefined) return 0;
  const cleaned = raw.trim().replace(/,/g, '');
  if (cleaned === '') return 0;
  const n = Number.parseInt(cleaned, 10);
  if (!Number.isFinite(n)) return 0;
  return Math.max(n, 0);
}

/** Money cell, tolerant of thousands separators. Blank and unparseable -> null. */
function parseMoney(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const cleaned = raw.trim().replace(/[^\d.,-]/g, '');
  if (cleaned === '' || cleaned === '-') return null;
  const hasDot = cleaned.includes('.');
  const hasComma = cleaned.includes(',');
  let normalised = cleaned;
  if (hasDot && hasComma) {
    normalised = cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')
      ? cleaned.replace(/\./g, '').replace(',', '.')
      : cleaned.replace(/,/g, '');
  } else if (hasComma) {
    normalised = cleaned.replace(',', '.');
  }
  const n = Number(normalised);
  return Number.isFinite(n) ? n : null;
}

/**
 * Amazon stamps these dates with an arbitrary UTC offset that changes between
 * calls for the same rows, so the string is parsed to an absolute instant and
 * returned as ISO. Unparseable and blank both give null.
 */
function parseInstant(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === '') return null;
  const parsed = new Date(raw.trim());
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/** One folded removal-order line, ready to upsert. */
export interface RemovalOrderLine {
  removalOrderId: string;
  sku: string;
  fnsku: string;
  disposition: string;
  orderType: string;
  orderSource: string | null;
  orderStatus: string | null;
  serviceSpeed: string | null;
  requestDate: string | null;
  lastUpdatedDate: string | null;
  requestedQuantity: number;
  cancelledQuantity: number;
  disposedQuantity: number;
  shippedQuantity: number;
  inProcessQuantity: number;
  reportedRemovalFee: number | null;
  currencyCode: string | null;
  spApiRegion: SpApiRegion | null;
  /** How many raw report lines were folded into this row. Normally 1. */
  reportLineCount: number;
}

/**
 * The natural key, in the order the table's primary key declares it.
 *
 * JSON rather than a joined string because seller SKUs contain spaces and
 * punctuation freely, and any separator picked out of the air is a separator
 * some SKU already uses.
 */
function lineKey(line: {
  removalOrderId: string; sku: string; fnsku: string; disposition: string; orderType: string;
}): string {
  return JSON.stringify([line.removalOrderId, line.sku, line.fnsku, line.disposition, line.orderType]);
}

/**
 * Parse the removal-order detail TSV into folded lines.
 *
 * Headers are matched by alias because the two regions do not ship the same
 * column set (NA has no service-speed) and Amazon has changed these names
 * before. Rows with no order-id or no SKU are skipped: they are the blank and
 * total rows the flat file occasionally carries, not removals.
 *
 * fnsku and disposition are part of the key, so an absent one becomes the
 * literal '(unknown)' rather than an empty string. An empty key component would
 * make two genuinely different lines collide on upsert and silently drop one.
 */
export function parseRemovalOrderReport(
  rawText: string,
  spApiRegion: SpApiRegion | null,
): RemovalOrderLine[] {
  const rows = parseTsv(rawText);
  const first = rows[0];
  if (first === undefined) return [];

  const normMap = new Map<string, string>();
  for (const key of Object.keys(first)) normMap.set(norm(key), key);

  const folded = new Map<string, RemovalOrderLine>();

  for (const row of rows) {
    const removalOrderId = pick(row, normMap, ['order-id', 'order_id', 'removal-order-id']);
    const sku = pick(row, normMap, ['sku', 'seller-sku', 'merchant-sku']);
    if (removalOrderId === undefined || sku === undefined) continue;

    const line: RemovalOrderLine = {
      removalOrderId,
      sku,
      fnsku: pick(row, normMap, ['fnsku', 'fulfillment-network-sku']) ?? '(unknown)',
      disposition: pick(row, normMap, ['disposition']) ?? '(unknown)',
      orderType: pick(row, normMap, ['order-type', 'removal-order-type']) ?? '(unknown)',
      orderSource: pick(row, normMap, ['order-source']) ?? null,
      orderStatus: pick(row, normMap, ['order-status', 'status']) ?? null,
      serviceSpeed: pick(row, normMap, ['service-speed']) ?? null,
      requestDate: parseInstant(pick(row, normMap, ['request-date', 'requested-date'])),
      lastUpdatedDate: parseInstant(pick(row, normMap, ['last-updated-date'])),
      requestedQuantity: parseQuantity(pick(row, normMap, ['requested-quantity'])),
      cancelledQuantity: parseQuantity(pick(row, normMap, ['cancelled-quantity', 'canceled-quantity'])),
      disposedQuantity: parseQuantity(pick(row, normMap, ['disposed-quantity'])),
      shippedQuantity: parseQuantity(pick(row, normMap, ['shipped-quantity'])),
      inProcessQuantity: parseQuantity(pick(row, normMap, ['in-process-quantity'])),
      reportedRemovalFee: parseMoney(pick(row, normMap, ['removal-fee'])),
      currencyCode: (pick(row, normMap, ['currency', 'currency-code']) ?? null)?.toUpperCase().slice(0, 3) ?? null,
      spApiRegion,
      reportLineCount: 1,
    };

    const key = lineKey(line);
    const existing = folded.get(key);
    if (existing === undefined) {
      folded.set(key, line);
      continue;
    }

    // Same key on two report lines. Sum the quantities, because both lots of
    // units really were removed and the apportionment weights are quantities.
    existing.requestedQuantity += line.requestedQuantity;
    existing.cancelledQuantity += line.cancelledQuantity;
    existing.disposedQuantity += line.disposedQuantity;
    existing.shippedQuantity += line.shippedQuantity;
    existing.inProcessQuantity += line.inProcessQuantity;
    existing.reportLineCount += 1;
    if (line.reportedRemovalFee !== null) {
      existing.reportedRemovalFee = (existing.reportedRemovalFee ?? 0) + line.reportedRemovalFee;
    }
    // Keep the most recently touched status and dates.
    if (line.lastUpdatedDate !== null &&
        (existing.lastUpdatedDate === null || line.lastUpdatedDate > existing.lastUpdatedDate)) {
      existing.lastUpdatedDate = line.lastUpdatedDate;
      existing.orderStatus = line.orderStatus;
    }
    existing.currencyCode = existing.currencyCode ?? line.currencyCode;
  }

  return [...folded.values()];
}

// ---------------------------------------------------------------------------
// Apportionment
// ---------------------------------------------------------------------------

/**
 * Split a whole amount, in minor units, across weights, largest remainder first.
 *
 * Minor units because that is where the arithmetic is exact. Working in pounds
 * and rounding each share to two places leaves a residue: a GBP 10.00 fee over
 * three equal SKUs rounds to 3.33 three times and loses a penny, and a view
 * that loses pennies is the quiet kind of wrong this whole exercise exists to
 * end. Integer division gives each share a floor, and the leftover pennies go
 * one each to the largest remainders, so the parts sum to the whole by
 * construction rather than by luck.
 *
 * Ties are broken by position, so the caller fixes the order. The SQL view
 * orders lines by (remainder DESC, quantity DESC, sku, fnsku, disposition) and
 * hands them over in that order, so both implementations agree penny for penny.
 *
 * Returns an empty array when every weight is zero: there is no honest split,
 * and the caller must place the whole amount in the unattributed bucket rather
 * than spread it evenly and pretend.
 */
export function apportionMinorUnits(totalMinor: number, weights: readonly number[]): number[] {
  const safeWeights = weights.map((w) => (Number.isFinite(w) && w > 0 ? Math.floor(w) : 0));
  const totalWeight = safeWeights.reduce((a, b) => a + b, 0);
  if (totalWeight === 0) return [];

  const amount = Math.round(totalMinor);
  const shares: number[] = [];
  const remainders: Array<{ index: number; remainder: number; weight: number }> = [];
  let allocated = 0;

  for (let i = 0; i < safeWeights.length; i++) {
    const weight = safeWeights[i] ?? 0;
    const exact = amount * weight;
    const base = Math.trunc(exact / totalWeight);
    shares.push(base);
    allocated += base;
    remainders.push({ index: i, remainder: exact - base * totalWeight, weight });
  }

  // Never more pennies to hand out than there are lines with a remainder, so a
  // zero-weight line can never be handed a penny it did not earn.
  let leftover = amount - allocated;
  remainders.sort((a, b) => (b.remainder - a.remainder) || (b.weight - a.weight) || (a.index - b.index));
  for (const entry of remainders) {
    if (leftover === 0) break;
    const step = leftover > 0 ? 1 : -1;
    shares[entry.index] = (shares[entry.index] ?? 0) + step;
    leftover -= step;
  }

  return shares;
}

/** Which quantity column the split was weighted on. Recorded, never assumed. */
export type QuantityBasis =
  | 'disposed_quantity'
  | 'shipped_quantity'
  | 'disposed_plus_shipped'
  | 'requested_net_of_cancelled'
  | 'none';

/** How a slice of a fee came to sit against the ASIN it sits against. */
export type AllocationMethod =
  | 'removal_order_sole_line'
  | 'removal_order_by_quantity'
  | 'sales_order_sole_asin'
  | 'sales_order_by_quantity'
  | 'unattributed_no_order_id'
  | 'unattributed_removal_order_not_ingested'
  | 'unattributed_order_no_quantity'
  | 'unattributed_line_asin_unresolved'
  | 'unattributed_sales_order_not_ingested';

/** A removal-order line as the attribution sees it, once an ASIN is attempted. */
export interface AttributableLine {
  sku: string;
  fnsku: string | null;
  /** null when the SKU and FNSKU could not be resolved to an ASIN. */
  asin: string | null;
  disposition: string | null;
  orderType: string | null;
  disposedQuantity: number;
  shippedQuantity: number;
  requestedQuantity: number;
  cancelledQuantity: number;
}

/** One removal or disposal fee, in minor units, with its id already classified. */
export interface RemovalFee {
  /** 'disposal' for FBADisposalFee, 'removal' for FBARemovalFee. */
  feeType: 'disposal' | 'removal';
  amountMinor: number;
  orderIdShape: OrderIdShape;
  /** False when the id is removal-shaped but no line was found for it. */
  removalOrderFound: boolean;
}

/** One slice of a fee. asin null means the slice is admitted as unattributed. */
export interface FeeAllocation {
  asin: string | null;
  sku: string | null;
  exitRoute: ExitRoute | null;
  disposition: string | null;
  allocationMethod: AllocationMethod;
  quantityBasis: QuantityBasis;
  amountMinor: number;
  units: number;
}

/**
 * Pick the quantity column to weight on, and say which one it was.
 *
 * A disposal fee is charged on units destroyed and a removal fee on units
 * shipped back, so each is weighted on its own column first. Checked against
 * every fee-bearing order in the lake on 2026-08-13: the matching column was
 * non-zero every single time, so the fallbacks below have never yet been
 * reached. They exist so that a future order which breaks the pattern is
 * apportioned on a worse basis that is recorded, rather than dropped.
 */
function chooseBasis(feeType: 'disposal' | 'removal', lines: readonly AttributableLine[]): {
  basis: QuantityBasis;
  weights: number[];
} {
  const primary = lines.map((l) => (feeType === 'disposal' ? l.disposedQuantity : l.shippedQuantity));
  if (primary.some((q) => q > 0)) {
    return { basis: feeType === 'disposal' ? 'disposed_quantity' : 'shipped_quantity', weights: primary };
  }
  const both = lines.map((l) => l.disposedQuantity + l.shippedQuantity);
  if (both.some((q) => q > 0)) return { basis: 'disposed_plus_shipped', weights: both };

  const netRequested = lines.map((l) => Math.max(l.requestedQuantity - l.cancelledQuantity, 0));
  if (netRequested.some((q) => q > 0)) return { basis: 'requested_net_of_cancelled', weights: netRequested };

  return { basis: 'none', weights: [] };
}

/**
 * Divide one fee across the lines of its removal order.
 *
 * The contract, which the tests hold this to: the returned slices always sum
 * back to fee.amountMinor exactly. A slice whose line has no ASIN is still
 * returned, marked unattributed, because money that cannot be placed has to
 * stay visible. /storage-review needs to know how much of an exit cost it
 * cannot see, and a view that quietly drops it is worse than one that admits it.
 */
export function attributeRemovalFee(
  fee: RemovalFee,
  lines: readonly AttributableLine[],
): FeeAllocation[] {
  const whole = (method: AllocationMethod): FeeAllocation[] => [{
    asin: null,
    sku: null,
    exitRoute: null,
    disposition: null,
    allocationMethod: method,
    quantityBasis: 'none',
    amountMinor: fee.amountMinor,
    units: 0,
  }];

  if (fee.orderIdShape === 'none') return whole('unattributed_no_order_id');
  if (!fee.removalOrderFound || lines.length === 0) {
    return whole(fee.orderIdShape === 'sales_order'
      ? 'unattributed_sales_order_not_ingested'
      : 'unattributed_removal_order_not_ingested');
  }

  const { basis, weights } = chooseBasis(fee.feeType, lines);
  if (basis === 'none') return whole('unattributed_order_no_quantity');

  const bearing = weights.filter((q) => q > 0).length;
  const method: AllocationMethod = fee.orderIdShape === 'sales_order'
    ? (bearing === 1 ? 'sales_order_sole_asin' : 'sales_order_by_quantity')
    : (bearing === 1 ? 'removal_order_sole_line' : 'removal_order_by_quantity');

  const shares = apportionMinorUnits(fee.amountMinor, weights);
  const out: FeeAllocation[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const share = shares[i] ?? 0;
    const weight = weights[i] ?? 0;
    if (line === undefined || share === 0) continue;
    out.push({
      asin: line.asin,
      sku: line.sku,
      exitRoute: exitRouteForOrderType(line.orderType),
      disposition: line.disposition,
      allocationMethod: line.asin === null ? 'unattributed_line_asin_unresolved' : method,
      quantityBasis: basis,
      amountMinor: share,
      units: weight,
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Ingest
// ---------------------------------------------------------------------------

export interface IngestRemovalOrdersOptions {
  spClient: SpApiClient;
  pg: PgClient;
  connectionId: string;
  syncRunId: string;
  marketplaceIds: string[];
  spApiRegion: SpApiRegion;
  /** How far back by request-date to ask for. */
  lookbackDays: number;
  /** Where the flat file is streamed to before parsing. */
  downloadPath: string;
  log?: (line: string) => void;
}

export interface IngestRemovalOrdersResult {
  spApiRegion: SpApiRegion;
  reportStatus: 'parsed' | 'no_data';
  rawLines: number;
  linesUpserted: number;
  removalOrders: number;
  foldedLines: number;
  ordersByType: Record<string, number>;
}

/**
 * Pull the removal-order detail report for one SP-API region and upsert
 * brain.fba_removal_orders. Idempotent through the table's primary key.
 *
 * The body is streamed to a file and then read back, rather than buffered
 * straight out of the HTTP response. The report has no ceiling in principle: it
 * is one line per removal-order line for the whole window, and a two-year
 * backfill on a busy account is a different size from a weekly one. Streaming
 * the transfer keeps the download itself bounded, and the file on disk is a
 * place to look when a parse goes wrong.
 */
export async function ingestRemovalOrders(
  opts: IngestRemovalOrdersOptions,
): Promise<IngestRemovalOrdersResult> {
  const log = opts.log ?? (() => {});
  const result: IngestRemovalOrdersResult = {
    spApiRegion: opts.spApiRegion,
    reportStatus: 'no_data',
    rawLines: 0,
    linesUpserted: 0,
    removalOrders: 0,
    foldedLines: 0,
    ordersByType: {},
  };

  const dataEndTime = new Date();
  const dataStartTime = new Date(dataEndTime.getTime() - opts.lookbackDays * 86_400_000);

  let meta;
  try {
    const downloaded = await downloadReportToFile(
      opts.spClient,
      {
        reportType: REMOVAL_ORDER_REPORT_TYPE,
        marketplaceIds: opts.marketplaceIds,
        dataStartTime,
        dataEndTime,
      },
      opts.downloadPath,
    );
    meta = downloaded.meta;
    log(`  report ${meta.reportId} downloaded, ${downloaded.bytesWritten} byte(s)`);
  } catch (err) {
    // CANCELLED means Amazon has nothing for this window, not that the run
    // failed. A region with no removals in the period is a normal Tuesday.
    if (err instanceof ReportCancelledError) return result;
    throw err;
  }

  const { readFileSync } = await import('node:fs');
  const rawText = readFileSync(opts.downloadPath, 'utf8');
  const lines = parseRemovalOrderReport(rawText, opts.spApiRegion);
  result.rawLines = lines.reduce((sum, l) => sum + l.reportLineCount, 0);
  result.foldedLines = result.rawLines - lines.length;
  if (lines.length === 0) return result;
  result.reportStatus = 'parsed';

  const rawInsert = await opts.pg.query<{ raw_id: number }>(
    `INSERT INTO raw.sp_api_report
       (connection_id, sync_run_id, report_type, report_id, document_id, marketplace_ids,
        data_start_time, data_end_time, processing_status, payload, payload_bytes, fetched_at, parsed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'{}'::jsonb,$10,NOW(),NOW())
     ON CONFLICT (report_type, report_id) DO UPDATE
       SET payload_bytes = EXCLUDED.payload_bytes, parsed_at = NOW()
     RETURNING raw_id`,
    [
      opts.connectionId, opts.syncRunId, REMOVAL_ORDER_REPORT_TYPE, meta.reportId,
      meta.reportDocumentId ?? null, meta.marketplaceIds ?? opts.marketplaceIds,
      meta.dataStartTime ?? dataStartTime.toISOString(),
      meta.dataEndTime ?? dataEndTime.toISOString(),
      meta.processingStatus, Buffer.byteLength(rawText, 'utf8'),
    ],
  );
  const rawId = rawInsert.rows[0]?.raw_id ?? null;

  const orders = new Set<string>();
  for (const line of lines) {
    orders.add(line.removalOrderId);
    const route = exitRouteForOrderType(line.orderType);
    result.ordersByType[route] = (result.ordersByType[route] ?? 0) + 1;

    await opts.pg.query(
      `INSERT INTO brain.fba_removal_orders (
         removal_order_id, sku, fnsku, disposition, order_type,
         order_source, order_status, service_speed,
         request_date, last_updated_date,
         requested_quantity, cancelled_quantity, disposed_quantity,
         shipped_quantity, in_process_quantity,
         reported_removal_fee, currency_code, sp_api_region,
         report_line_count, raw_id, ingested_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,NOW())
       ON CONFLICT (removal_order_id, sku, fnsku, disposition, order_type) DO UPDATE SET
         order_source        = EXCLUDED.order_source,
         order_status        = EXCLUDED.order_status,
         service_speed       = COALESCE(EXCLUDED.service_speed, brain.fba_removal_orders.service_speed),
         request_date        = COALESCE(brain.fba_removal_orders.request_date, EXCLUDED.request_date),
         last_updated_date   = EXCLUDED.last_updated_date,
         requested_quantity  = EXCLUDED.requested_quantity,
         cancelled_quantity  = EXCLUDED.cancelled_quantity,
         disposed_quantity   = EXCLUDED.disposed_quantity,
         shipped_quantity    = EXCLUDED.shipped_quantity,
         in_process_quantity = EXCLUDED.in_process_quantity,
         reported_removal_fee = EXCLUDED.reported_removal_fee,
         currency_code       = COALESCE(EXCLUDED.currency_code, brain.fba_removal_orders.currency_code),
         sp_api_region       = EXCLUDED.sp_api_region,
         report_line_count   = EXCLUDED.report_line_count,
         raw_id              = EXCLUDED.raw_id,
         ingested_at         = NOW()`,
      [
        line.removalOrderId, line.sku, line.fnsku, line.disposition, line.orderType,
        line.orderSource, line.orderStatus, line.serviceSpeed,
        line.requestDate, line.lastUpdatedDate,
        line.requestedQuantity, line.cancelledQuantity, line.disposedQuantity,
        line.shippedQuantity, line.inProcessQuantity,
        line.reportedRemovalFee, line.currencyCode, line.spApiRegion,
        line.reportLineCount, rawId,
      ],
    );
    result.linesUpserted += 1;
  }

  result.removalOrders = orders.size;
  return result;
}
