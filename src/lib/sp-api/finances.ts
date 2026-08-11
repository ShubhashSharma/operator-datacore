// ============================================================================
// Finances API — listFinancialEvents ingest.
//
// Endpoint: GET /finances/v0/financialEvents
// Synchronous, paginated via NextToken. No createReport-style queue.
//
// What this provides: every fee, refund, sale credit, adjustment, charge that
// has settled — the actuals behind Sales & Traffic's "ordered" numbers.
// Sharpens CM3 because FBA fees / referral fees / storage fees / advertising
// charges all land here as posted amounts.
//
// Three gotchas Amazon's payload baked in (memory:
// feedback_sp_api_financial_events_quirks.md, and 0003 migration header):
//
//   1. Fees come back NEGATIVE.
//      We store the absolute value in `amount` with the direction in
//      `direction` ('credit' | 'debit'). `original_amount` preserves the raw
//      value Amazon sent. Downstream queries should always sum on
//      `amount` filtered by `direction`, never on `original_amount`.
//
//   2. Event type names sometimes drop the 'EventList' suffix in payloads.
//      Amazon's docs say "ShipmentEventList" but the actual key in the
//      response is sometimes "ShipmentEventList" and sometimes the array
//      lives under "ShipmentEvent". We normalize at parse time.
//
//   3. Refunds reduce the original sale, not a separate refund total.
//      A RefundEvent against an existing order doesn't add to a "refund
//      total" — it shrinks the original ShipmentEvent's net contribution.
//      Direction-guard the credit-note rule in rollups.
//
// Scope of v1 parsing:
//   - ShipmentEvent (the bulk of revenue/fee rows)
//   - RefundEvent
//   - ServiceFeeEvent
//   - AdjustmentEvent
//   - ProductAdsPaymentEvent (Ads spend reconciled by Amazon)
// Other event types land their raw payload in raw.sp_api_event but are
// not yet exploded into brain.financial_events rows. That's a tighter-scope
// follow-up as patterns emerge.
//
// Idempotency: event_hash is computed deterministically per row (SHA-256 of
// the row's natural-key fields). UNIQUE (marketplace_id, event_type,
// posted_date, event_hash) on brain.financial_events makes re-pulls of the
// same window safe.
// ============================================================================

import { createHash } from 'node:crypto';
import { Client as PgClient } from 'pg';
import { SpApiClient } from './client.js';
import { partitionByOrderPresence, shouldReplaceWindow } from './finances-dedup.js';

// ---------------------------------------------------------------------------
// SP-API response shapes — narrowed to the fields we actually read. There are
// more fields available; only typed what we parse.
// ---------------------------------------------------------------------------

interface CurrencyAmount {
  CurrencyCode?: string;
  CurrencyAmount?: number;
}

interface ChargeComponent {
  ChargeType?: string;
  ChargeAmount?: CurrencyAmount;
}

interface FeeComponent {
  FeeType?: string;
  FeeAmount?: CurrencyAmount;
}

interface ShipmentItem {
  SellerSKU?: string;
  OrderItemId?: string;
  QuantityShipped?: number;
  ItemChargeList?: ChargeComponent[];
  ItemFeeList?: FeeComponent[];
  ItemTaxWithheldList?: Array<{ TaxesWithheld?: ChargeComponent[] }>;
  PromotionList?: Array<{ PromotionType?: string; PromotionAmount?: CurrencyAmount }>;
}

interface ShipmentEvent {
  AmazonOrderId?: string;
  SellerOrderId?: string;
  MarketplaceName?: string;
  PostedDate?: string;
  ShipmentItemList?: ShipmentItem[];
  // Refund events use the same shape but the principal flips direction.
  ShipmentItemAdjustmentList?: ShipmentItem[];
}

interface ServiceFeeEvent {
  AmazonOrderId?: string;
  AsinForServiceFee?: string;
  FeeReason?: string;
  FeeList?: FeeComponent[];
  SellerSKU?: string;
  FeeDescription?: string;
  PostedDate?: string;
}

interface AdjustmentEvent {
  AdjustmentType?: string;
  PostedDate?: string;
  AdjustmentAmount?: CurrencyAmount;
  AdjustmentItemList?: Array<{
    SellerSKU?: string;
    ASIN?: string;
    Quantity?: string;
    PerUnitAmount?: CurrencyAmount;
    TotalAmount?: CurrencyAmount;
  }>;
}

interface ProductAdsPaymentEvent {
  postedDate?: string;        // camelCase variant Amazon uses for some types
  PostedDate?: string;
  transactionType?: string;
  TransactionType?: string;
  invoiceId?: string;
  InvoiceId?: string;
  baseValue?: CurrencyAmount;
  taxValue?: CurrencyAmount;
  transactionValue?: CurrencyAmount;
  TransactionValue?: CurrencyAmount;
}

interface FinancialEventsPayload {
  FinancialEvents?: {
    ShipmentEventList?: ShipmentEvent[];
    RefundEventList?: ShipmentEvent[];
    ServiceFeeEventList?: ServiceFeeEvent[];
    AdjustmentEventList?: AdjustmentEvent[];
    ProductAdsPaymentEventList?: ProductAdsPaymentEvent[];
    // Many other event types — passed through to raw, not parsed in v1.
    [key: string]: unknown;
  };
  NextToken?: string;
}

/**
 * Amazon's Finances v0 API wraps every response body in a `payload` envelope:
 *   { payload: { FinancialEvents: {...}, NextToken?: string } }
 *
 * This differs from the Reports v2021-06-30 API (root-level body shape) — the
 * Finances v0 envelope is a v0-era SP-API quirk we have to unwrap explicitly.
 * SpApiClient returns the parsed JSON verbatim; the unwrap happens here.
 */
interface FinancialEventsEnvelope {
  payload?: FinancialEventsPayload;
}

// ---------------------------------------------------------------------------
// Normalised row that lands in brain.financial_events.
// ---------------------------------------------------------------------------

export interface FinancialEventRow {
  marketplaceId: string;
  eventType: string;        // 'ShipmentEvent' | 'RefundEvent' | 'ServiceFeeEvent' | ...
  eventSubtype: string | null;
  postedDate: string;       // ISO timestamp
  amazonOrderId: string | null;
  sellerOrderId: string | null;
  sku: string | null;
  asin: string | null;
  amount: number;           // absolute value, always positive
  direction: 'credit' | 'debit';
  originalAmount: number;   // raw value as Amazon sent it (may be negative)
  currencyCode: string;
  feeDescription: string | null;
  /**
   * True when Amazon's payload carried no date and we substituted one. See
   * estimatedPostedDate(windowEnd) for why that substitution is month-bucketed.
   */
  postedDateEstimated: boolean;
}

// ---------------------------------------------------------------------------
// Pagination + ingest.
// ---------------------------------------------------------------------------

export interface ListFinancialEventsOptions {
  postedAfter: Date;
  postedBefore: Date;
  /** Default 100; Amazon's cap. Lower if you want smaller pages. */
  maxResultsPerPage?: number;
}

/**
 * Async iterator over financial-event pages. Each yield is one response
 * payload (one page). Caller drives consumption; pagination is automatic.
 */
export async function* listFinancialEvents(
  client: SpApiClient,
  opts: ListFinancialEventsOptions,
): AsyncGenerator<{ payload: FinancialEventsPayload; nextToken: string | undefined }, void, void> {
  let nextToken: string | undefined;
  const baseQuery: Record<string, string> = {
    PostedAfter: opts.postedAfter.toISOString(),
    PostedBefore: opts.postedBefore.toISOString(),
    MaxResultsPerPage: String(opts.maxResultsPerPage ?? 100),
  };

  do {
    const query = nextToken ? { ...baseQuery, NextToken: nextToken } : baseQuery;
    const res = await client.request<FinancialEventsEnvelope>({
      method: 'GET',
      path: '/finances/v0/financialEvents',
      query,
    });
    // Unwrap the v0-era `payload` envelope. Fall back to the root in case
    // Amazon ever stops wrapping (defensive — would only matter on a future
    // API revision).
    const inner: FinancialEventsPayload =
      res.payload.payload ?? (res.payload as unknown as FinancialEventsPayload);
    yield { payload: inner, nextToken: inner.NextToken };
    nextToken = inner.NextToken;
  } while (nextToken);
}

// ---------------------------------------------------------------------------
// Parsing — turn one raw event into one or more FinancialEventRow.
// ---------------------------------------------------------------------------

function abs(n: number): number {
  return Math.abs(n);
}

/**
 * Sign → direction mapping. Exported for the foundational test fixtures —
 * inverting this (or even just changing the zero-case from credit to debit)
 * would silently flip the meaning of every fee/charge in
 * brain.financial_events and corrupt cash-position downstream.
 */
export function direction(n: number): 'credit' | 'debit' {
  return n >= 0 ? 'credit' : 'debit';
}

function emit(
  marketplaceId: string,
  eventType: string,
  postedDate: string,
  amazonOrderId: string | null,
  sku: string | null,
  asin: string | null,
  subtype: string | null,
  amountRaw: number,
  currency: string,
  feeDescription: string | null,
): FinancialEventRow | null {
  if (!Number.isFinite(amountRaw) || amountRaw === 0) return null;
  return {
    marketplaceId,
    eventType,
    eventSubtype: subtype,
    postedDate,
    amazonOrderId,
    sellerOrderId: null,
    sku,
    asin,
    amount: abs(amountRaw),
    direction: direction(amountRaw),
    originalAmount: amountRaw,
    currencyCode: currency,
    feeDescription,
    // Parsers that substituted a date flip this after emit() returns.
    postedDateEstimated: false,
  };
}

function parseShipmentEvent(
  ev: ShipmentEvent,
  eventType: 'ShipmentEvent' | 'RefundEvent',
  marketplaceId: string,
  windowEnd: Date,
): FinancialEventRow[] {
  const rows: FinancialEventRow[] = [];
  const postedDate = ev.PostedDate ?? estimatedPostedDate(windowEnd);
  const postedDateEstimated = !ev.PostedDate;
  const orderId = ev.AmazonOrderId ?? null;
  // RefundEvent reuses the ShipmentEvent shape but the items are in
  // ShipmentItemAdjustmentList; principal flips to debit (the sale is reversed).
  const items =
    eventType === 'RefundEvent'
      ? ev.ShipmentItemAdjustmentList ?? ev.ShipmentItemList ?? []
      : ev.ShipmentItemList ?? [];

  for (const item of items) {
    const sku = item.SellerSKU ?? null;

    for (const charge of item.ItemChargeList ?? []) {
      const amount = charge.ChargeAmount?.CurrencyAmount ?? 0;
      const ccy = charge.ChargeAmount?.CurrencyCode ?? 'USD';
      const row = emit(
        marketplaceId, eventType, postedDate, orderId, sku, null,
        charge.ChargeType ?? null, amount, ccy, charge.ChargeType ?? null,
      );
      if (row) rows.push(row);
    }

    for (const fee of item.ItemFeeList ?? []) {
      const amount = fee.FeeAmount?.CurrencyAmount ?? 0;
      const ccy = fee.FeeAmount?.CurrencyCode ?? 'USD';
      const row = emit(
        marketplaceId, eventType, postedDate, orderId, sku, null,
        fee.FeeType ?? null, amount, ccy, fee.FeeType ?? null,
      );
      if (row) rows.push(row);
    }

    for (const promo of item.PromotionList ?? []) {
      const amount = promo.PromotionAmount?.CurrencyAmount ?? 0;
      const ccy = promo.PromotionAmount?.CurrencyCode ?? 'USD';
      const row = emit(
        marketplaceId, eventType, postedDate, orderId, sku, null,
        promo.PromotionType ?? 'Promotion', amount, ccy, promo.PromotionType ?? null,
      );
      if (row) rows.push(row);
    }
  }
  if (postedDateEstimated) for (const r of rows) r.postedDateEstimated = true;
  return rows;
}

function parseServiceFeeEvent(
  ev: ServiceFeeEvent,
  marketplaceId: string,
  windowEnd: Date,
): FinancialEventRow[] {
  const rows: FinancialEventRow[] = [];
  const postedDate = ev.PostedDate ?? estimatedPostedDate(windowEnd);
  const postedDateEstimated = !ev.PostedDate;
  for (const fee of ev.FeeList ?? []) {
    const amount = fee.FeeAmount?.CurrencyAmount ?? 0;
    const ccy = fee.FeeAmount?.CurrencyCode ?? 'USD';
    const row = emit(
      marketplaceId, 'ServiceFeeEvent', postedDate,
      ev.AmazonOrderId ?? null, ev.SellerSKU ?? null, ev.AsinForServiceFee ?? null,
      fee.FeeType ?? ev.FeeReason ?? null, amount, ccy,
      ev.FeeDescription ?? fee.FeeType ?? null,
    );
    if (row) rows.push(row);
  }
  if (postedDateEstimated) for (const r of rows) r.postedDateEstimated = true;
  return rows;
}

function parseAdjustmentEvent(
  ev: AdjustmentEvent,
  marketplaceId: string,
  windowEnd: Date,
): FinancialEventRow[] {
  const rows: FinancialEventRow[] = [];
  const postedDate = ev.PostedDate ?? estimatedPostedDate(windowEnd);
  const postedDateEstimated = !ev.PostedDate;
  const subtype = ev.AdjustmentType ?? null;

  // Per-item lines if present.
  for (const item of ev.AdjustmentItemList ?? []) {
    const amount = item.TotalAmount?.CurrencyAmount ?? 0;
    const ccy = item.TotalAmount?.CurrencyCode ?? 'USD';
    const row = emit(
      marketplaceId, 'AdjustmentEvent', postedDate, null,
      item.SellerSKU ?? null, item.ASIN ?? null,
      subtype, amount, ccy, subtype,
    );
    if (row) rows.push(row);
  }

  // Header-level amount as a fallback (when AdjustmentItemList is absent).
  if (rows.length === 0 && ev.AdjustmentAmount?.CurrencyAmount) {
    const ccy = ev.AdjustmentAmount.CurrencyCode ?? 'USD';
    const row = emit(
      marketplaceId, 'AdjustmentEvent', postedDate, null, null, null,
      subtype, ev.AdjustmentAmount.CurrencyAmount, ccy, subtype,
    );
    if (row) rows.push(row);
  }

  if (postedDateEstimated) for (const r of rows) r.postedDateEstimated = true;
  return rows;
}

function parseProductAdsPaymentEvent(
  ev: ProductAdsPaymentEvent,
  marketplaceId: string,
  windowEnd: Date,
): FinancialEventRow[] {
  const postedDate = ev.PostedDate ?? ev.postedDate ?? estimatedPostedDate(windowEnd);
  const postedDateEstimated = !(ev.PostedDate ?? ev.postedDate);
  const txVal = ev.TransactionValue ?? ev.transactionValue;
  const amount = txVal?.CurrencyAmount ?? 0;
  const ccy = txVal?.CurrencyCode ?? 'USD';
  const subtype = ev.TransactionType ?? ev.transactionType ?? null;
  const invoiceId = ev.InvoiceId ?? ev.invoiceId ?? null;
  const row = emit(
    marketplaceId, 'ProductAdsPaymentEvent', postedDate, null, null, null,
    subtype, amount, ccy, invoiceId,
  );
  if (row) row.postedDateEstimated = postedDateEstimated;
  return row ? [row] : [];
}

/**
 * Pull every parseable event out of one paginated response payload.
 * Each returned row is one financial line; one ShipmentEvent typically
 * explodes to 5-15 rows (principal + tax + shipping + fees + promotions).
 */
export function parseFinancialEvents(
  payload: FinancialEventsPayload,
  marketplaceId: string,
  /** End of the request window; dates events Amazon sends with no date. */
  windowEnd: Date,
): FinancialEventRow[] {
  const rows: FinancialEventRow[] = [];
  const fe = payload.FinancialEvents ?? {};
  for (const ev of fe.ShipmentEventList ?? []) {
    rows.push(...parseShipmentEvent(ev, 'ShipmentEvent', marketplaceId, windowEnd));
  }
  for (const ev of fe.RefundEventList ?? []) {
    rows.push(...parseShipmentEvent(ev, 'RefundEvent', marketplaceId, windowEnd));
  }
  for (const ev of fe.ServiceFeeEventList ?? []) {
    rows.push(...parseServiceFeeEvent(ev, marketplaceId, windowEnd));
  }
  for (const ev of fe.AdjustmentEventList ?? []) {
    rows.push(...parseAdjustmentEvent(ev, marketplaceId, windowEnd));
  }
  for (const ev of fe.ProductAdsPaymentEventList ?? []) {
    rows.push(...parseProductAdsPaymentEvent(ev, marketplaceId, windowEnd));
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Hash + upsert.
// ---------------------------------------------------------------------------

/**
 * Substitute date for events Amazon sends with no date at all.
 *
 * ServiceFeeEvent (storage fees, service fees) carries no PostedDate --
 * verified against raw payloads: 0 of the sampled ServiceFeeEvents have one,
 * against 244 of 244 ShipmentEvents. Something has to go in posted_date, which
 * is NOT NULL and part of the conflict key.
 *
 * This returns the END of the request window, and that choice is load-bearing.
 * Order-less rows are made idempotent by the window-replace in
 * ingestFinancialEventsWindow: it deletes the estimated order-less rows inside
 * [postedAfter, postedBefore] and re-inserts whatever Amazon reports now. For
 * that to work the fabricated date MUST fall inside the window it will later
 * be replaced from -- delete scope has to equal refetch scope.
 *
 * Two rejected alternatives, both of which we shipped or nearly shipped:
 *
 *   NOW() (original)      -- differs on every run, so each re-pull of the same
 *                            fee inserted a new row. 3,056 of 6,002
 *                            ServiceFeeEvent rows were duplicates this way.
 *   Month start (0066)    -- deterministic, so identical re-reports stop
 *                            duplicating, but it dates rows OUTSIDE the 3-day
 *                            window, so the replace matches nothing and an
 *                            ACCRUING charge (Amazon re-reporting an open fee
 *                            at a new amount) still appends a fresh row under
 *                            a new hash. It fixed a third of the problem and
 *                            silently disabled the fix for the rest.
 *
 * Window end works across days because consecutive windows overlap: today's
 * window end falls inside tomorrow's window, so tomorrow's run replaces it.
 */
function estimatedPostedDate(windowEnd: Date): string {
  return windowEnd.toISOString();
}

function hashRow(r: FinancialEventRow): string {
  const sig = [
    r.eventType,
    r.eventSubtype ?? '',
    r.amazonOrderId ?? '',
    r.sku ?? '',
    r.asin ?? '',
    r.originalAmount.toFixed(4),
    r.currencyCode,
    r.feeDescription ?? '',
  ].join('|');
  return createHash('sha256').update(sig).digest('hex').slice(0, 32);
}

export interface IngestFinancialEventsOptions {
  spClient: SpApiClient;
  pg: PgClient;
  connectionId: string;
  syncRunId: string;
  /** Filter parsed rows to these marketplaces. Finances API returns events
   *  for all marketplaces in the account; we filter post-parse. Pass an empty
   *  array to keep every row (rare; usually you want at least one filter). */
  marketplaceIds: string[];
  /**
   * Marketplace this batch will be tagged with on `brain.financial_events.marketplace_id`.
   * Finances API events don't reliably carry a marketplaceId field, so we
   * stamp the request-level marketplace context. If you want per-event
   * marketplace resolution, you'll need to join via amazon_order_id on
   * brain.orders post-ingest.
   */
  marketplaceTag: string;
  postedAfter: Date;
  postedBefore: Date;
}

export interface IngestFinancialEventsResult {
  pagesFetched: number;
  rowsParsed: number;
  rowsUpserted: number;
  rowsSkippedDuplicate: number;
  /** Order-less rows deleted by the window-replace (see finances-dedup.ts). */
  rowsReplaced: number;
  byEventType: Record<string, number>;
}

/**
 * Full window ingest. Iterates pages, lands raw payloads in raw.sp_api_event,
 * parses to brain.financial_events with idempotent UPSERT on the unique key
 * (marketplace_id, event_type, posted_date, event_hash).
 */
export async function ingestFinancialEventsWindow(
  opts: IngestFinancialEventsOptions,
): Promise<IngestFinancialEventsResult> {
  let pagesFetched = 0;
  let rowsParsed = 0;
  let rowsUpserted = 0;
  let rowsSkippedDuplicate = 0;
  // Window-replace bookkeeping for order-less events (see step 2b below).
  let windowReplaced = false;
  let rowsReplaced = 0;
  const byEventType: Record<string, number> = {};

  for await (const { payload, nextToken } of listFinancialEvents(opts.spClient, {
    postedAfter: opts.postedAfter,
    postedBefore: opts.postedBefore,
  })) {
    pagesFetched += 1;

    // 1. Land the raw page.
    const rawInsert = await opts.pg.query<{ raw_id: number }>(
      `INSERT INTO raw.sp_api_event
         (connection_id, sync_run_id, endpoint, request_params, response_payload, next_token)
       VALUES ($1, $2, 'listFinancialEvents', $3, $4, $5)
       RETURNING raw_id`,
      [
        opts.connectionId,
        opts.syncRunId,
        JSON.stringify({
          PostedAfter: opts.postedAfter.toISOString(),
          PostedBefore: opts.postedBefore.toISOString(),
          marketplaceTag: opts.marketplaceTag,
        }),
        JSON.stringify(payload),
        nextToken ?? null,
      ],
    );
    const rawId = rawInsert.rows[0]!.raw_id;

    // 2. Parse the page into normalised rows.
    const rows = parseFinancialEvents(payload, opts.marketplaceTag, opts.postedBefore);
    rowsParsed += rows.length;

    // 2b. Window-replace the ORDER-LESS rows once per run, on the first page
    // that actually produced some. Order-less events (service fees such as
    // FBAStorageFee) carry no order id, so their hash cannot distinguish them
    // and Amazon re-reports open charges on a fresh posted_date each day. The
    // conflict key includes posted_date, so a rolling re-pull appended a new
    // duplicate every run rather than updating. See finances-dedup.ts for the
    // measured impact. Replacing means this window's fees are exactly what
    // Amazon reports now.
    //
    // Deliberately deferred until after a successful parse so an API error
    // never deletes rows it cannot replace; if the run dies mid-window the
    // next daily run re-fetches the same 3-day window and heals it.
    if (!windowReplaced) {
      const { orderLess } = partitionByOrderPresence(rows);
      if (shouldReplaceWindow(orderLess.length)) {
        const del = await opts.pg.query(
          // Scoped deliberately tighter than "all order-less rows in the
          // window": only rows whose date WE fabricated. An order-less event
          // that carried a real PostedDate (some AdjustmentEvents do) is a
          // fact about a specific day and must not be deleted by a window
          // sweep. Upper bound is inclusive because estimatedPostedDate()
          // stamps exactly postedBefore, so a same-day re-run must match it.
          `DELETE FROM brain.financial_events
            WHERE marketplace_id = $1
              AND amazon_order_id IS NULL
              AND posted_date_estimated
              AND posted_date >= $2 AND posted_date <= $3`,
          [opts.marketplaceTag, opts.postedAfter, opts.postedBefore],
        );
        rowsReplaced = del.rowCount ?? 0;
        windowReplaced = true;
      }
    }

    // 3. Upsert each row.
    for (const r of rows) {
      const ev = (byEventType[r.eventType] ?? 0) + 1;
      byEventType[r.eventType] = ev;
      const eventHash = hashRow(r);
      const insertResult = await opts.pg.query<{ event_id: string }>(
        `INSERT INTO brain.financial_events (
           marketplace_id, event_type, event_subtype, posted_date,
           amazon_order_id, seller_order_id, sku, asin,
           amount, direction, original_amount, currency_code,
           fee_description, event_hash, raw_id, posted_date_estimated
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         ON CONFLICT (marketplace_id, event_type, posted_date, event_hash)
         DO NOTHING
         RETURNING event_id`,
        [
          r.marketplaceId,
          r.eventType,
          r.eventSubtype,
          r.postedDate,
          r.amazonOrderId,
          r.sellerOrderId,
          r.sku,
          r.asin,
          r.amount,
          r.direction,
          r.originalAmount,
          r.currencyCode,
          r.feeDescription,
          eventHash,
          rawId,
          r.postedDateEstimated,
        ],
      );
      if (insertResult.rows.length > 0) {
        rowsUpserted += 1;
      } else {
        rowsSkippedDuplicate += 1;
      }
    }

    // 4. Mark page parsed.
    await opts.pg.query(
      'UPDATE raw.sp_api_event SET parsed_at = NOW() WHERE raw_id = $1',
      [rawId],
    );
  }

  return { pagesFetched, rowsParsed, rowsUpserted, rowsSkippedDuplicate, rowsReplaced, byEventType };
}
