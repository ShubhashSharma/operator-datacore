-- ============================================================================
-- 0072_storage_settled_from_canonical_report.sql
-- Point analytics.storage_settled_by_asin at the storage report Amazon
-- actually bills from, instead of at financial_events.
--
-- WHY (measured 2026-08-13)
--   analytics.storage_settled_by_asin, and therefore product_profitability_30d
--   and every CM3 figure downstream, reads analytics.financial_events_attributed.
--   For UK July 2026 that source carries 500 rows summing GBP 43,980.75 against
--   Amazon's own GBP 2,608.52. Sixteen point nine times the real charge.
--
--   The 500 rows carry 500 DISTINCT event hashes, so this is not something a
--   dedupe can reach. Amazon re-reports an open storage charge as it accrues and
--   each re-report lands as a new event; summing them multiplies the bill by the
--   number of times it was re-reported. The US does not show the fault only
--   because Amazon sends it one aggregate line a month: 1 row, 2,040.41 against
--   a settled 1,888.64, a ratio of 1.1.
--
--   The handover recorded this repoint as attempted and abandoned on 2026-08-12.
--   The reason given was that brain.fba_storage_fees itself then held only about
--   15% of the truth, so it could not carry the load. Migration 0071 and the
--   re-ingest that followed fixed exactly that: GB June now reads 2,889.38
--   against Amazon's 2,890.76, which is 99.95%. The stated blocker is gone, so
--   the decision it was blocking can be taken.
--
-- WHY THIS SOURCE
--   brain.fba_storage_fees is the monthly storage report, one row per
--   (fnsku, fulfilment centre, fee type), and it is a different lineage from
--   financial_events rather than a derivative of it. That matters: the existing
--   analytics.storage_reconciliation compares financial_events against something
--   derived from financial_events, which is why it reported variance 0.00 and
--   "pass" throughout a period when storage was inflated five to ten times. A
--   check that cannot go red is not a check.
--
--   Every one of the 13,272 fee rows carries a native asin, so this attributes
--   storage directly to a product instead of allocating a marketplace total
--   across ASINs by a volume proxy. allocation_method changes from the old
--   basis-allocation label to 'per_fnsku_settled' to say so, and basis_missing
--   is false because there is no longer a basis that can go missing.
--
-- WHAT CHANGES DOWNSTREAM
--   UK storage in product_profitability_30d falls from roughly 34,178 to the
--   settled figure, which releases the command centre's CM3 credibility gate for
--   the UK. The four EU marketplaces gain real storage for the first time: they
--   currently report storage_source = 'missing' and charge zero, which flattered
--   their CM3.
--
--   The column list, order and types are unchanged, so product_profitability_30d,
--   storage_cost_by_asin and storage_reconciliation continue to compile against
--   it untouched. aged_surcharge is unaffected: it comes from
--   brain.fba_inventory_age via storage_cost_by_asin, not from this view.
--
-- WHAT THIS DOES NOT FIX
--   brain.financial_events still holds the inflated storage rows and the
--   contaminated marketplace tags. This migration stops them reaching margin, it
--   does not clean them. That surgery is still owed, and is a separate change
--   with its own dry run.
-- ============================================================================

BEGIN;

CREATE OR REPLACE VIEW analytics.storage_settled_by_asin AS
WITH per_asin AS (
    -- One row per (month, marketplace, ASIN). The report is per fulfilment
    -- centre, so a product stored in 37 centres arrives as 37 rows and they are
    -- summed here. That per-centre grain is the thing 0071 restored, and
    -- collapsing it at read time is correct; collapsing it at write time was
    -- the bug 0071 fixed.
    SELECT
        f.charge_month::date                        AS charge_month,
        f.marketplace_id,
        f.asin,
        min(f.product_name)                         AS product_name,
        min(f.currency_code)::text                  AS currency_code,
        sum(f.average_quantity_on_hand)::bigint     AS fc_units,
        sum(f.storage_volume)::numeric              AS volume_basis_m3,
        sum(f.estimated_fee)::numeric               AS storage_base_allocated
    FROM brain.fba_storage_fees f
    WHERE f.asin IS NOT NULL
    GROUP BY f.charge_month, f.marketplace_id, f.asin
),
per_marketplace AS (
    -- The marketplace total includes rows with no ASIN, so the per-ASIN figures
    -- summing to slightly under this total is a true statement about coverage
    -- rather than an accounting error. Today that gap is nil: all 13,272 rows
    -- carry an ASIN.
    SELECT
        f.charge_month::date            AS charge_month,
        f.marketplace_id,
        sum(f.estimated_fee)::numeric   AS marketplace_settled_base
    FROM brain.fba_storage_fees f
    GROUP BY f.charge_month, f.marketplace_id
)
SELECT
    a.charge_month,
    a.marketplace_id,
    a.asin,
    a.product_name,
    a.currency_code,
    a.fc_units,
    a.volume_basis_m3,
    a.storage_base_allocated,
    m.marketplace_settled_base,
    'per_fnsku_settled'::text   AS allocation_method,
    false                       AS basis_missing
FROM per_asin a
JOIN per_marketplace m
  ON m.marketplace_id = a.marketplace_id
 AND m.charge_month   = a.charge_month;

COMMENT ON VIEW analytics.storage_settled_by_asin IS
'Monthly FBA storage per (charge_month, marketplace, ASIN), read from brain.fba_storage_fees, which is the report Amazon bills from. Repointed here in 0072 from analytics.financial_events_attributed, where accrual re-reports of an open charge each landed as a distinct event and summing them inflated UK July 2026 to 43,980.75 against a settled 2,608.52. Every fee row carries a native ASIN, so storage is attributed directly rather than allocated across ASINs by a volume proxy: allocation_method is ''per_fnsku_settled'' and basis_missing is always false. The report is per fulfilment centre and is summed to ASIN here; that per-centre grain is what 0071 restored and must not be collapsed at write time. Does not carry the aged surcharge, which reaches storage_cost_by_asin from brain.fba_inventory_age.';

INSERT INTO meta.migration_history (filename)
VALUES ('0072_storage_settled_from_canonical_report.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
