-- ============================================================================
-- 0071 — brain.fba_storage_fees: key per fulfillment centre, drop the
--        cross-marketplace duplicates
--
-- TWO DEFECTS, MEASURED
--
-- 1. THE PRIMARY KEY DISCARDS MOST OF THE REPORT.
--    PK was (charge_month, marketplace_id, fnsku, fee_type). The FBA storage
--    report is one row per (fnsku, FULFILLMENT CENTRE) — 38 centres for GB in
--    2026-06 — so every centre after the first overwrote the previous rather
--    than adding to it. Last write wins, silently.
--
--    Measured against Amazon's own export for GB 2026-06:
--      rows in report                      1,895
--      distinct (fnsku, fulfilment centre) 1,879
--      distinct fnsku                        352
--      correct total                    GBP 2,890.76
--      last-write-wins per fnsku        GBP   517.14
--      what this table actually held    GBP   438.09  (326 rows)
--
--    So the table has been holding roughly 15% of the real storage bill. Note
--    it was NOT a parse failure: run the parser over the same report and it
--    returns GBP 2,890.75 against Amazon's 2,890.76. The loss is entirely in
--    the upsert key.
--
-- 2. THE REPORT IS ACCOUNT-WIDE, INGESTED ONCE PER MARKETPLACE.
--    ingest-storage-fees.ts iterates the region's marketplaces and requests
--    the report for each, commenting "Storage report is per-marketplace". It
--    is not. Proof from raw.sp_api_report: the five EU requests on 2026-07-18
--    returned byte-identical payloads (787,133 bytes each, raw_ids
--    9903/9904/9905/9907/9908). Because marketplace_id is in the PK, the same
--    rows were stored five times under five different marketplaces — so UK,
--    DE, FR, IT and ES each showed an identical 326 rows / GBP 438.09.
--
--    This is the third instance of the account-wide-report-stamped-per-
--    marketplace bug on this codebase: orders (fixed 0054/0057), finances
--    (fixed 0059/0070), and now storage fees.
--
-- WHAT THIS MIGRATION DOES
--   * adds fulfillment_center and puts it in the primary key, so per-centre
--     rows accumulate instead of overwriting
--   * adds country_code, so the accompanying code change can attribute each
--     row to its real marketplace from the report itself rather than from
--     whichever marketplace happened to request it
--   * DELETES every existing row. Not a decision taken lightly, but every row
--     in the table is either a cross-marketplace duplicate or a
--     last-write-wins collapse, and there is no way to reconstruct the
--     discarded centres from what survived. Re-ingest is the only path to
--     correct data, and the report is re-requestable per charge month.
--
-- BLAST RADIUS
--   analytics.product_profitability_30d reads this table. It currently reads
--   ~15% of true storage from it, so emptying it does not make that view less
--   correct — it makes the gap visible instead of quietly wrong. The view's
--   storage_source column already distinguishes per-FNSKU from modelled.
-- ============================================================================

BEGIN;

SET LOCAL statement_timeout = 0;

ALTER TABLE brain.fba_storage_fees
  ADD COLUMN IF NOT EXISTS fulfillment_center text,
  ADD COLUMN IF NOT EXISTS country_code       text;

COMMENT ON COLUMN brain.fba_storage_fees.fulfillment_center IS
  'Fulfilment centre from the report. PART OF THE PRIMARY KEY: the report is one row per (fnsku, centre) and GB alone spans 38 centres, so omitting it collapsed ~1,879 rows to 352 and lost ~85% of the storage bill (migration 0071).';

COMMENT ON COLUMN brain.fba_storage_fees.country_code IS
  'Country from the report row itself (GB/DE/FR/IT/ES/...). The storage report is ACCOUNT-WIDE — one request returns every marketplace — so marketplace_id must be derived from this, never from the marketplace that requested the report (migration 0071).';

-- Every surviving row is unreliable: cross-marketplace duplicate, or a
-- last-write-wins collapse across fulfilment centres, or both. Re-ingest.
DELETE FROM brain.fba_storage_fees;

ALTER TABLE brain.fba_storage_fees
  DROP CONSTRAINT IF EXISTS fba_storage_fees_pkey;

ALTER TABLE brain.fba_storage_fees
  ADD CONSTRAINT fba_storage_fees_pkey
  PRIMARY KEY (charge_month, marketplace_id, fnsku, fulfillment_center, fee_type);

COMMENT ON TABLE brain.fba_storage_fees IS
  'Per-(fnsku, fulfilment centre, fee type) FBA storage charges from GET_FBA_STORAGE_FEE_CHARGES_DATA, one row per charge month. Reconciles to Amazon''s monthly storage report when summed across centres — verified GBP 2,890.75 vs 2,890.76 for GB 2026-06. marketplace_id is derived from the row''s own country_code because the report is account-wide; do not attribute it to the requesting marketplace (migration 0071).';

INSERT INTO meta.migration_history (filename)
VALUES ('0071_fba_storage_fees_per_fulfillment_center.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
