-- ============================================================================
-- 0077_fba_removal_orders.sql
-- Make removal and disposal fees attributable to the products they removed.
--
-- WHY (2026-08-13)
--   /storage-review exists to decide whether to hold, clear, remove or dispose
--   of stock. The cost of an exit is exactly what it weighs, and that cost is
--   currently unattributable: GBP 7,136 of FBADisposalFee and FBARemovalFee in
--   brain.financial_events carries no SKU and no ASIN. This is item B of
--   handover-data-remediation section 7.1, ranked with the top of the backlog
--   because a skill in daily use reads it.
--
--   The parser is not at fault. parseServiceFeeEvent already reads SellerSKU
--   and AsinForServiceFee; Amazon sends neither on these events. Checked across
--   all ten ServiceFeeEvent subtypes: zero SKU, zero ASIN, every time.
--
--   Every one of them does carry an amazon_order_id, in two shapes that need
--   different treatment:
--
--     removal order   718 rows, 218 ids, GBP 6,530 (92%)  -> the new table here
--     sales order     232 rows, 145 ids, GBP   606        -> brain.order_items
--
--   So this migration adds the missing half of the join, and a view that does
--   the dividing.
--
-- WHAT LANDS HERE
--   brain.fba_removal_orders                  one row per removal-order line
--   analytics.removal_disposal_cost_by_asin   cost per marketplace / ASIN / month
--   meta.sync_cadence row for fba_removal_orders
--
-- WHY THE TOTAL IN THIS VIEW IS 6,808.76 AND NOT 7,136.05
--   The view reads analytics.financial_events_attributed, not
--   brain.financial_events, for the two reasons 0059 and 0070 already settled.
--   First, marketplace_id in the brain table is a request-level tag, not a
--   per-event fact, so keying a marketplace view on it would file EU money
--   under the US. Second, the attributed layer collapses cross-region
--   duplicates. Twenty of these 950 fee rows, worth 327.29, are the same fee
--   read once through the na endpoint and once through eu; each has an
--   event_hash twin that survives. Reconciling to 7,136.05 would mean counting
--   that 327.29 twice, so the view reconciles to the deduplicated 6,808.76 and
--   the difference is stated here rather than left to be rediscovered.
--
-- MEASURED ON THE LIVE LAKE, 2026-08-13, WITH THE REPORT PULLED FOR BOTH
-- REGIONS OVER 730 DAYS (3,492 report lines, 1,311 removal orders):
--
--   attributed to an ASIN                     6,339.24   93.1%
--     removal order, single quantity-bearing line   3,816.41
--     removal order, apportioned by quantity        2,343.19
--     sales order, single ASIN                        179.64
--   admitted as unattributed                    469.52    6.9%
--     sales order with no rows in order_items       411.79
--     removal line whose SKU resolves to no ASIN     57.73
--
--   By id shape: removal-order-shaped money is 99.1% attributed (6,159.60 of
--   6,217.33). Sales-order-shaped money is 30.4% attributed (179.64 of 591.43),
--   because brain.order_items only holds the orders the orders ingest has
--   pulled and most of these disposals are of units from older orders.
--
--   Not one penny is dropped: across all 930 fee events the slices sum back to
--   the fee exactly, checked event by event with zero drift.
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- The removal-order lines themselves
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS brain.fba_removal_orders (
    removal_order_id     TEXT        NOT NULL,
    sku                  TEXT        NOT NULL,
    fnsku                TEXT        NOT NULL,
    disposition          TEXT        NOT NULL,
    order_type           TEXT        NOT NULL,

    order_source         TEXT,
    order_status         TEXT,
    service_speed        TEXT,
    request_date         TIMESTAMPTZ,
    last_updated_date    TIMESTAMPTZ,

    requested_quantity   INTEGER     NOT NULL DEFAULT 0,
    cancelled_quantity   INTEGER     NOT NULL DEFAULT 0,
    disposed_quantity    INTEGER     NOT NULL DEFAULT 0,
    shipped_quantity     INTEGER     NOT NULL DEFAULT 0,
    in_process_quantity  INTEGER     NOT NULL DEFAULT 0,

    reported_removal_fee NUMERIC(12,2),
    currency_code        TEXT,
    sp_api_region        TEXT,
    report_line_count    INTEGER     NOT NULL DEFAULT 1,
    raw_id               BIGINT,
    ingested_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    PRIMARY KEY (removal_order_id, sku, fnsku, disposition, order_type)
);

CREATE INDEX IF NOT EXISTS idx_fba_removal_orders_order
    ON brain.fba_removal_orders (removal_order_id);
CREATE INDEX IF NOT EXISTS idx_fba_removal_orders_sku
    ON brain.fba_removal_orders (sku);
CREATE INDEX IF NOT EXISTS idx_fba_removal_orders_fnsku
    ON brain.fba_removal_orders (fnsku);
CREATE INDEX IF NOT EXISTS idx_fba_removal_orders_request_date
    ON brain.fba_removal_orders (request_date DESC);

COMMENT ON TABLE brain.fba_removal_orders IS
'One row per line of an FBA removal or disposal order, from the SP-API flat file GET_FBA_FULFILLMENT_REMOVAL_ORDER_DETAIL_DATA. This is the missing half of the join that makes a removal or disposal fee attributable: the fee event names a removal order and nothing else, and this table says which SKUs, in what quantities, that order removed. Refreshed by `npm run ingest-removal-orders`, once per SP-API region. The report is account-wide within a region and the two regions do not overlap, so a removal order appears exactly once. Deliberately carries NO marketplace column: the report has no country or marketplace field, and guessing one from currency would misfile every EUR line, so the marketplace on the attribution view comes from the fee event instead.';

COMMENT ON COLUMN brain.fba_removal_orders.removal_order_id IS
'Amazon''s removal order identifier, and the join key back to financial_events.amazon_order_id. Comes in two forms and both are real: date-coded (260813VP6) for seller-initiated removals, and opaque ten-character (Jxh/WJWZKj, d9N+E2rse5) for the automated removal systems. Neither form ever collides with a sales order id, checked against brain.order_items.';
COMMENT ON COLUMN brain.fba_removal_orders.sku IS
'Seller SKU on the removal line. Resolved to an ASIN by analytics.removal_disposal_cost_by_asin, which tries FNSKU first because it is the more specific key.';
COMMENT ON COLUMN brain.fba_removal_orders.fnsku IS
'Amazon fulfilment network SKU. Part of the primary key, so an absent one is stored as the literal ''(unknown)'': an empty string would let two genuinely different lines collide on upsert and silently drop one. For unlabelled and transparency items this is the ASIN itself, which the attribution view uses as a fallback.';
COMMENT ON COLUMN brain.fba_removal_orders.disposition IS
'Condition of the units as Amazon graded them, Sellable or Unsellable. A separate axis from order_type: sellable stock is liquidated or returned, unsellable stock is usually destroyed, but all six combinations occur.';
COMMENT ON COLUMN brain.fba_removal_orders.order_type IS
'What happened to the units: Disposal, Return or Liquidations. This is the column that tells "destroyed" apart from "returned to seller", which are different business events and which /storage-review has to price separately. Constant within an order on every order seen so far, but stored per line because nothing in the report guarantees that.';
COMMENT ON COLUMN brain.fba_removal_orders.order_source IS
'Who asked for the removal: Seller-initiated Manual Removal, Seller-configured Automated Unfulfillable Removal System, Amazon-initiated Automated Aged fulfillable Removal System, Automated Stranded Removal System, and so on. Worth keeping because an exit cost that the seller chose reads differently from one Amazon forced.';
COMMENT ON COLUMN brain.fba_removal_orders.order_status IS
'Completed, Pending or Cancelled. A Cancelled line still exists and still has requested units, so it is kept; its quantity columns are what stop it drawing any fee.';
COMMENT ON COLUMN brain.fba_removal_orders.service_speed IS
'Removal service speed. NULL on every NA row because the NA report omits the column entirely; the parser matches headers by alias rather than position for exactly this reason.';
COMMENT ON COLUMN brain.fba_removal_orders.request_date IS
'When the removal was requested, as an absolute instant. Amazon stamps this field with an arbitrary UTC offset that changes between calls for the same rows (+02:00 on one pull, +05:30 on the next), so it is parsed rather than string-sliced, and never overwritten once set.';
COMMENT ON COLUMN brain.fba_removal_orders.last_updated_date IS
'When Amazon last touched the line. Moves as a Pending removal completes, which is why the ingest window has to reach back past the request date of anything still in flight.';
COMMENT ON COLUMN brain.fba_removal_orders.requested_quantity IS
'Units asked for on this line.';
COMMENT ON COLUMN brain.fba_removal_orders.cancelled_quantity IS
'Units of the request Amazon did not carry out. Subtracted from requested_quantity in the last-resort apportionment basis, because cancelled units drew no fee.';
COMMENT ON COLUMN brain.fba_removal_orders.disposed_quantity IS
'Units destroyed. Blank in the report on every non-disposal line and stored as 0. This is the weight a disposal fee is apportioned on: checked against every fee-bearing order in the lake, an FBADisposalFee always lands on an order with disposed units.';
COMMENT ON COLUMN brain.fba_removal_orders.shipped_quantity IS
'Units shipped back to the seller or to liquidation. Blank in the report on every disposal line and stored as 0. This is the weight a removal fee is apportioned on, and an FBARemovalFee always lands on an order with shipped units.';
COMMENT ON COLUMN brain.fba_removal_orders.in_process_quantity IS
'Units Amazon is still working through. Not used as an apportionment weight: they have not left yet, so they have not been charged for.';
COMMENT ON COLUMN brain.fba_removal_orders.reported_removal_fee IS
'The fee the report itself states for the line. Kept for cross-checking only and never used as the cost, because it is blank on roughly half the lines. The money that has to reconcile is the fee event.';
COMMENT ON COLUMN brain.fba_removal_orders.currency_code IS
'Currency of reported_removal_fee as the report states it, or NULL where the report gives none. Not a marketplace: EUR spans DE, FR, IT, ES and more, which is why no marketplace is derived from it here.';
COMMENT ON COLUMN brain.fba_removal_orders.sp_api_region IS
'SP-API endpoint the line was read through, na or eu. Provenance only. The eu report covers UK and continental Europe alike, so this is not a market.';
COMMENT ON COLUMN brain.fba_removal_orders.report_line_count IS
'How many raw report lines were folded into this row, normally 1. Amazon occasionally splits one SKU across two lines of the same order with no column that tells them apart (6 cases in 3,492 on 2026-08-13). Those are summed, because both lots of units really were removed and quantity is what apportionment weighs. This column keeps the fold auditable.';
COMMENT ON COLUMN brain.fba_removal_orders.raw_id IS
'raw.sp_api_report row for the pull that produced this line.';
COMMENT ON COLUMN brain.fba_removal_orders.ingested_at IS
'When the ingest last wrote this row.';

-- ---------------------------------------------------------------------------
-- RLS, following the 0026 lockdown pattern. service_role has BYPASSRLS, which
-- is how the ingest and the migrations write; the analytics view reads through
-- owner privileges. Guarded on the role existing so a fresh setup still applies.
-- ---------------------------------------------------------------------------

ALTER TABLE brain.fba_removal_orders ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.fba_removal_orders;
    CREATE POLICY operator_readwrite_all ON brain.fba_removal_orders
      FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
    GRANT SELECT, INSERT, UPDATE, DELETE ON brain.fba_removal_orders TO operator_readwrite;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Attribution
--
-- HOW THE APPORTIONMENT WORKS, AND WHY IT CANNOT LEAK
--   A fee is divided across its order''s lines in integer pennies, never in
--   pounds. Each line takes floor(fee_pennies * its_quantity / total_quantity),
--   and the pennies left over go one each to the largest division remainders.
--   Because every remainder is smaller than the total quantity, the number of
--   spare pennies is always smaller than the number of lines that earned one,
--   so a zero-quantity line can never be handed a penny, and the parts sum back
--   to the whole by construction rather than by luck. Rounding each share to
--   two decimal places instead would lose money: 10.00 split three ways gives
--   3.33 three times and leaves a penny on the floor.
--
--   src/lib/sp-api/removal-orders.ts carries the same algorithm as a pure
--   function, apportionMinorUnits, and tests/unit/removal-orders.test.ts holds
--   it to the sum-to-the-whole contract. The ORDER BY on penny_rank here
--   matches the order that helper is documented to expect, so the two agree.
--
-- WHAT IS APPORTIONED ON WHAT
--   A disposal fee is charged on units destroyed and a removal fee on units
--   shipped back, so each is weighted on its own quantity column first. Two
--   fallbacks follow, disposed-plus-shipped and then requested-net-of-cancelled,
--   and quantity_basis always records which was used. On the live lake the
--   first choice has never yet failed; the fallbacks exist so an order that
--   breaks the pattern is apportioned on a worse basis that is recorded, rather
--   than dropped.
--
-- WHAT IS DELIBERATELY NOT HIDDEN
--   Money that cannot be placed is emitted with a NULL asin and an
--   allocation_method that names the reason, never dropped. /storage-review
--   needs to know how much of an exit cost it cannot see, and a view that
--   quietly loses money it cannot place is worse than one that admits it.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE VIEW analytics.removal_disposal_cost_by_asin AS
WITH fee_event AS (
    SELECT f.event_id,
           f.marketplace_id,
           date_trunc('month', f.posted_date)::DATE           AS cost_month,
           CASE f.event_subtype WHEN 'FBADisposalFee' THEN 'disposal' ELSE 'removal' END AS fee_type,
           NULLIF(btrim(COALESCE(f.amazon_order_id, '')), '') AS order_id,
           f.currency_code,
           ROUND(f.amount * 100)::BIGINT                      AS fee_minor,
           CASE
             WHEN NULLIF(btrim(COALESCE(f.amazon_order_id, '')), '') IS NULL THEN 'none'
             WHEN f.amazon_order_id ~ '^[0-9]{3}-[0-9]{7}-[0-9]{7}$'         THEN 'sales_order'
             ELSE 'removal_order'
           END                                                AS id_shape
      FROM analytics.financial_events_attributed f
     WHERE f.event_subtype IN ('FBADisposalFee', 'FBARemovalFee')
),
-- Three sources of SKU-to-ASIN, unioned because no single one covers the SKUs
-- on a removal: the crosswalk and the current snapshot both go stale for stock
-- that has already left, and the storage-fee table reaches further back. Taking
-- MIN(asin) per key keeps a fanned-out FNSKU from multiplying a line.
asin_source AS (
    SELECT seller_sku AS sku, fnsku, asin FROM analytics.product_cost_crosswalk WHERE asin IS NOT NULL
    UNION ALL
    SELECT sku,          fnsku, asin FROM brain.fba_inventory_snapshot          WHERE asin IS NOT NULL
    UNION ALL
    SELECT canonical_sku, fnsku, asin FROM brain.fba_storage_fees               WHERE asin IS NOT NULL
),
fnsku_asin AS (SELECT fnsku, MIN(asin) AS asin FROM asin_source WHERE fnsku IS NOT NULL GROUP BY fnsku),
sku_asin   AS (SELECT sku,   MIN(asin) AS asin FROM asin_source WHERE sku   IS NOT NULL GROUP BY sku),
removal_line AS (
    SELECT r.removal_order_id, r.sku, r.disposition, r.order_type,
           COALESCE(
               fa.asin,
               sa.asin,
               -- Unlabelled and transparency items carry the ASIN as their
               -- FNSKU, so it is a safe third attempt.
               CASE WHEN r.fnsku ~ '^B0[A-Z0-9]{8}$' THEN r.fnsku END,
               -- And Amazon''s own placeholder SKUs (Amazon.Found.B0CX9FCC59)
               -- spell the ASIN out in the SKU.
               substring(r.sku FROM '(B0[A-Z0-9]{8})')
           )                                                        AS asin,
           r.disposed_quantity, r.shipped_quantity,
           GREATEST(r.requested_quantity - r.cancelled_quantity, 0) AS net_requested_quantity
      FROM brain.fba_removal_orders r
      LEFT JOIN fnsku_asin fa ON fa.fnsku = r.fnsku
      LEFT JOIN sku_asin   sa ON sa.sku   = r.sku
),
sales_line AS (
    SELECT oi.amazon_order_id, oi.asin, MIN(oi.sku) AS sku,
           SUM(GREATEST(COALESCE(oi.quantity, 0), 0))::INT AS quantity
      FROM brain.order_items oi
     WHERE oi.asin IS NOT NULL
     GROUP BY oi.amazon_order_id, oi.asin
),
candidate AS (
    SELECT f.event_id, f.marketplace_id, f.cost_month, f.fee_type, f.currency_code,
           f.fee_minor, f.id_shape, f.order_id,
           l.asin, l.sku,
           CASE l.order_type WHEN 'Return'       THEN 'returned_to_seller'
                             WHEN 'Disposal'     THEN 'destroyed'
                             WHEN 'Liquidations' THEN 'liquidated'
                             ELSE 'unknown' END AS exit_route,
           l.disposition,
           CASE WHEN f.fee_type = 'disposal' THEN l.disposed_quantity ELSE l.shipped_quantity END AS q_primary,
           l.disposed_quantity + l.shipped_quantity AS q_both,
           l.net_requested_quantity                 AS q_net
      FROM fee_event f
      JOIN removal_line l ON l.removal_order_id = f.order_id
     WHERE f.id_shape = 'removal_order'
    UNION ALL
    -- Sales-order-shaped fees have no removal order to read an order-type from,
    -- so the exit route is inferred from the fee itself: a disposal fee on a
    -- customer order means those units were destroyed.
    SELECT f.event_id, f.marketplace_id, f.cost_month, f.fee_type, f.currency_code,
           f.fee_minor, f.id_shape, f.order_id,
           s.asin, s.sku,
           CASE f.fee_type WHEN 'disposal' THEN 'destroyed' ELSE 'returned_to_seller' END,
           NULL,
           s.quantity, s.quantity, s.quantity
      FROM fee_event f
      JOIN sales_line s ON s.amazon_order_id = f.order_id
     WHERE f.id_shape = 'sales_order'
),
weighted AS (
    SELECT c.*,
           CASE WHEN SUM(c.q_primary) OVER w > 0 THEN c.q_primary
                WHEN SUM(c.q_both)    OVER w > 0 THEN c.q_both
                WHEN SUM(c.q_net)     OVER w > 0 THEN c.q_net
                ELSE 0 END AS q,
           CASE WHEN SUM(c.q_primary) OVER w > 0 THEN
                       CASE WHEN c.id_shape = 'sales_order' THEN 'order_item_quantity'
                            WHEN c.fee_type = 'disposal'    THEN 'disposed_quantity'
                            ELSE 'shipped_quantity' END
                WHEN SUM(c.q_both) OVER w > 0 THEN 'disposed_plus_shipped'
                WHEN SUM(c.q_net)  OVER w > 0 THEN 'requested_net_of_cancelled'
                ELSE 'none' END AS quantity_basis
      FROM candidate c
    WINDOW w AS (PARTITION BY c.event_id)
),
split AS (
    SELECT w.*,
           SUM(w.q) OVER p                                   AS total_q,
           COUNT(*) FILTER (WHERE w.q > 0) OVER p            AS bearing_lines,
           (w.fee_minor * w.q) / NULLIF(SUM(w.q) OVER p, 0)  AS base_minor,
           (w.fee_minor * w.q) % NULLIF(SUM(w.q) OVER p, 0)  AS penny_remainder
      FROM weighted w
    WINDOW p AS (PARTITION BY w.event_id)
),
allocated AS (
    SELECT s.*,
           s.fee_minor - SUM(s.base_minor) OVER p AS pennies_left,
           ROW_NUMBER() OVER (PARTITION BY s.event_id
                              ORDER BY s.penny_remainder DESC, s.q DESC, s.sku, s.asin) AS penny_rank
      FROM split s
     WHERE s.total_q > 0
    WINDOW p AS (PARTITION BY s.event_id)
),
placed AS (
    SELECT a.marketplace_id, a.cost_month, a.fee_type, a.currency_code, a.event_id, a.order_id,
           a.asin, a.exit_route, a.disposition, a.quantity_basis,
           CASE WHEN a.asin IS NULL                                   THEN 'unattributed_line_asin_unresolved'
                WHEN a.id_shape = 'sales_order' AND a.bearing_lines = 1 THEN 'sales_order_sole_asin'
                WHEN a.id_shape = 'sales_order'                       THEN 'sales_order_by_quantity'
                WHEN a.bearing_lines = 1                              THEN 'removal_order_sole_line'
                ELSE 'removal_order_by_quantity' END                  AS allocation_method,
           a.base_minor + CASE WHEN a.penny_rank <= a.pennies_left THEN 1 ELSE 0 END AS share_minor,
           a.q AS units
      FROM allocated a
),
unplaced AS (
    SELECT f.marketplace_id, f.cost_month, f.fee_type, f.currency_code, f.event_id, f.order_id,
           NULL::TEXT   AS asin,
           NULL::TEXT   AS exit_route,
           NULL::TEXT   AS disposition,
           'none'::TEXT AS quantity_basis,
           CASE WHEN f.id_shape = 'none' THEN 'unattributed_no_order_id'
                WHEN f.id_shape = 'sales_order'
                     AND NOT EXISTS (SELECT 1 FROM sales_line s WHERE s.amazon_order_id = f.order_id)
                     THEN 'unattributed_sales_order_not_ingested'
                WHEN f.id_shape = 'removal_order'
                     AND NOT EXISTS (SELECT 1 FROM removal_line l WHERE l.removal_order_id = f.order_id)
                     THEN 'unattributed_removal_order_not_ingested'
                ELSE 'unattributed_order_no_quantity' END AS allocation_method,
           f.fee_minor AS share_minor,
           0           AS units
      FROM fee_event f
     WHERE NOT EXISTS (SELECT 1 FROM allocated a WHERE a.event_id = f.event_id)
),
all_slices AS (
    SELECT * FROM placed
    UNION ALL
    SELECT * FROM unplaced
)
SELECT marketplace_id,
       cost_month,
       fee_type,
       asin,
       exit_route,
       disposition,
       allocation_method,
       quantity_basis,
       currency_code,
       (asin IS NOT NULL)                        AS is_attributed,
       (SUM(share_minor) / 100.0)::NUMERIC(14,2) AS fee_amount,
       SUM(units)::BIGINT                        AS units_removed,
       COUNT(DISTINCT event_id)::INT             AS fee_event_count,
       COUNT(DISTINCT order_id)::INT             AS order_count
  FROM all_slices
 WHERE share_minor <> 0
 GROUP BY marketplace_id, cost_month, fee_type, asin, exit_route, disposition,
          allocation_method, quantity_basis, currency_code, (asin IS NOT NULL);

COMMENT ON VIEW analytics.removal_disposal_cost_by_asin IS
'What it cost to get stock out of FBA, per marketplace, ASIN and month, split into removal and disposal. The answer /storage-review needs before it recommends an exit, and the fix for handover-data-remediation item B: FBADisposalFee and FBARemovalFee arrive from Amazon with no SKU and no ASIN, only an order id, so this view attributes them through brain.fba_removal_orders (removal-order-shaped ids, 92% of the money) and brain.order_items (sales-order-shaped ids). Fees are apportioned across an order''s SKUs in integer pennies by quantity, largest remainder first, so the parts sum back to the whole exactly; allocation_method and quantity_basis say how each slice was placed. Money that cannot be placed is NOT dropped: it appears with a NULL asin and an allocation_method naming the reason, so the view always totals to the source. Reads analytics.financial_events_attributed, so the total is 6,808.76 rather than the 7,136.05 in brain.financial_events; the 327.29 difference is 20 cross-region duplicate rows that 0059 collapses, each with a surviving event_hash twin. Measured 2026-08-13: 6,339.24 attributed (93.1%), 469.52 admitted unattributed (6.9%), zero drift across all 930 fee events.';

COMMENT ON COLUMN analytics.removal_disposal_cost_by_asin.marketplace_id IS
'Marketplace the fee posted in, resolved by analytics.financial_events_attributed rather than taken from the removal report, which has no marketplace column at all. NULL is the honest EU-unallocated bucket from 0059: an order-less EUR fee cannot be pinned to DE, FR, IT or ES, and a guess would be worse than a NULL.';
COMMENT ON COLUMN analytics.removal_disposal_cost_by_asin.cost_month IS
'First of the month the fee posted in, from posted_date. This is when the money left, not when the removal was requested; a removal requested in one month is frequently charged in the next.';
COMMENT ON COLUMN analytics.removal_disposal_cost_by_asin.fee_type IS
'removal for FBARemovalFee, disposal for FBADisposalFee. The charge, not the outcome. For the outcome read exit_route: a Liquidations order is billed as a removal fee but the stock is not coming back.';
COMMENT ON COLUMN analytics.removal_disposal_cost_by_asin.asin IS
'ASIN the cost is attributed to, resolved from the removal line''s FNSKU first and its seller SKU second, then from an ASIN-shaped FNSKU, then from an ASIN spelled out inside the SKU. NULL means the cost could not be placed and this row is part of the unattributed bucket; filter on is_attributed rather than assuming.';
COMMENT ON COLUMN analytics.removal_disposal_cost_by_asin.exit_route IS
'What became of the units: returned_to_seller, destroyed or liquidated, from the removal report''s order-type. Different business events with different consequences, which is why they are not merged. On the sales-order path there is no order-type to read, so the route is inferred from the fee subtype instead. NULL on unattributed rows.';
COMMENT ON COLUMN analytics.removal_disposal_cost_by_asin.disposition IS
'How Amazon graded the units, Sellable or Unsellable. Sellable stock being destroyed is worth a second look; unsellable stock coming back needs somewhere to go. NULL on the sales-order path and on unattributed rows.';
COMMENT ON COLUMN analytics.removal_disposal_cost_by_asin.allocation_method IS
'How this slice came to sit where it sits. Attributed: removal_order_sole_line, removal_order_by_quantity, sales_order_sole_asin, sales_order_by_quantity. Unattributed: unattributed_no_order_id, unattributed_removal_order_not_ingested (the removal report has not been pulled far enough back, and the usual signature of a stale ingest), unattributed_sales_order_not_ingested (the order predates what the orders ingest holds), unattributed_order_no_quantity (the order is known but every line has zero units on every basis), unattributed_line_asin_unresolved (the line''s share of the fee, for a SKU that resolves to no ASIN).';
COMMENT ON COLUMN analytics.removal_disposal_cost_by_asin.quantity_basis IS
'Which quantity the split was weighted on: disposed_quantity for a disposal fee, shipped_quantity for a removal fee, order_item_quantity on the sales-order path, then the disposed_plus_shipped and requested_net_of_cancelled fallbacks, and none where no split was possible. Recorded rather than assumed, so a slice apportioned on a weaker basis can be found later.';
COMMENT ON COLUMN analytics.removal_disposal_cost_by_asin.currency_code IS
'Native currency of the fee. No FX is applied here; per house rule 7 conversion belongs to whatever reads this.';
COMMENT ON COLUMN analytics.removal_disposal_cost_by_asin.is_attributed IS
'True when the row names an ASIN. SUM(fee_amount) over the whole view always equals the source total, so SUM(fee_amount) FILTER (WHERE NOT is_attributed) is exactly the exit cost /storage-review cannot see.';
COMMENT ON COLUMN analytics.removal_disposal_cost_by_asin.fee_amount IS
'Cost in the native currency. Built by summing integer pennies and dividing once at the end, so no slice is rounded twice and the parts sum to the whole.';
COMMENT ON COLUMN analytics.removal_disposal_cost_by_asin.units_removed IS
'Units this slice was weighted on, in the units of quantity_basis. Zero on unattributed rows, where by definition no quantity was found.';
COMMENT ON COLUMN analytics.removal_disposal_cost_by_asin.fee_event_count IS
'Distinct fee events contributing. One event can appear in several rows when its order covered several SKUs.';
COMMENT ON COLUMN analytics.removal_disposal_cost_by_asin.order_count IS
'Distinct removal orders or sales orders behind the number, so a figure can be traced back to Seller Central.';

-- ---------------------------------------------------------------------------
-- Freshness
--
-- Weekly, budgeted at 8 days, which is what every other weekly object in this
-- table carries. Reasoning is on the row itself; see the note column.
-- ---------------------------------------------------------------------------

INSERT INTO meta.sync_cadence (object, expected_max_hours, note) VALUES
    ('fba_removal_orders', 8 * 24,
     'Weekly, matching the other weekly objects at 8 days so one missed run does not shout. Not daily: removal orders are sporadic and the report takes minutes to generate, so a daily pull would spend quota re-reading a file that has not changed. Not monthly either: fees post within a day or two of the removal completing, and anything slower than weekly leaves a month of fresh exit cost sitting in the unattributed bucket where /storage-review reads it every day. NOT YET IN A WORKFLOW, and not yet run at all: the report was probed read-only on 2026-08-13 but nothing has been written. Run `npm run ingest-removal-orders -- --lookback-days 730` once as the backfill, then register the weekly run in daily-sync.yml on the Monday gate alongside fba_inventory_age. If it is not scheduled, set this back to NULL before the eighth day makes verify-sync-freshness fail CI, per the rule 0074 sets out for unscheduled objects.')
ON CONFLICT (object) DO UPDATE
    SET expected_max_hours = EXCLUDED.expected_max_hours,
        note               = EXCLUDED.note,
        updated_at         = now();

INSERT INTO meta.migration_history (filename)
VALUES ('0077_fba_removal_orders.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
