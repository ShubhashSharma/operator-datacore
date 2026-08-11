// ============================================================================
// finances-dedup.ts
// Pure helpers for making financial-event ingestion idempotent across the
// overlapping windows daily-sync re-pulls.
//
// THE BUG THIS EXISTS FOR (found 2026-08-11)
//   brain.financial_events is upserted ON CONFLICT
//   (marketplace_id, event_type, posted_date, event_hash), and event_hash is
//   built from eventType|subtype|orderId|sku|asin|amount|currency|feeDescription.
//
//   Storage fees and other service fees carry NO order id, sku or asin, so
//   their hash collapses to essentially the amount. That would be fine, except
//   `posted_date` is part of the conflict key and Amazon re-reports an
//   unsettled charge on a NEW posted_date each day it remains open. daily-sync
//   re-pulls a rolling 3-day window, so the same charge inserts again and
//   again under a different date instead of updating.
//
//   Measured on US June storage: $17,810 recorded against $3,455 actually
//   settled, a 5.2x overstatement, with one charge traced across four posted
//   dates and eight raw reports. That inflated storage flowed into
//   analytics.storage_settled_by_asin, which product_profitability_30d then
//   modelled the current month from, understating CM3 (18.5% against roughly
//   30% once corrected) and painting 41 US ASINs as loss-making.
//
// THE FIX
//   Order-BEARING events are already safe: the order id makes their hash
//   unique, so the existing upsert dedups them correctly. Only order-LESS
//   events need help, and for those the honest semantics are "this window's
//   fees are whatever Amazon says they are right now", i.e. replace rather
//   than append. That mirrors the day-replace pattern inventory-snapshot.ts
//   already uses.
// ============================================================================

export interface OrderPresencePartition<T> {
  /** Events tied to a specific order: the existing hash upsert dedups these. */
  orderBound: T[];
  /** Order-less events (service fees, standalone adjustments): window-replaced. */
  orderLess: T[];
}

/**
 * Split parsed rows by whether they carry an Amazon order id. Pure so the
 * partition rule is unit-testable without a database or the SP-API.
 */
export function partitionByOrderPresence<T extends { amazonOrderId?: string | null }>(
  rows: readonly T[],
): OrderPresencePartition<T> {
  const orderBound: T[] = [];
  const orderLess: T[] = [];
  for (const r of rows) {
    // Treat empty string and whitespace as absent: Amazon occasionally returns
    // '' rather than omitting the field, and '' would otherwise look like a
    // distinct, stable key.
    const id = typeof r.amazonOrderId === 'string' ? r.amazonOrderId.trim() : r.amazonOrderId;
    if (id) orderBound.push(r);
    else orderLess.push(r);
  }
  return { orderBound, orderLess };
}

/**
 * True when a window-replace should run for this ingest: only worth doing when
 * the page actually produced order-less rows, so an empty or order-only page
 * never deletes anything.
 */
export function shouldReplaceWindow(orderLessCount: number): boolean {
  return orderLessCount > 0;
}
