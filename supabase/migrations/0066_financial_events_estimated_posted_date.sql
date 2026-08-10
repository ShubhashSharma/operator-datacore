-- ============================================================================
-- 0066 — collapse ServiceFeeEvent rows duplicated by a fabricated posted_date
--
-- THE BUG
-- Amazon's ServiceFeeEvent (storage fees, service fees) carries NO date field.
-- Verified against raw.sp_api_event: 0 of the sampled ServiceFeeEvents contain
-- PostedDate, while 244 of 244 ShipmentEvents do. finances.ts fell back to
-- `new Date().toISOString()` — the moment of ingest.
--
-- posted_date is part of the uniqueness key
-- (marketplace_id, event_type, posted_date, event_hash), and the daily pull
-- uses an OVERLAPPING 3-day window, so Amazon returns the same undated fee on
-- consecutive days. Each return got a fresh `now()`, therefore a fresh key,
-- therefore a NEW ROW. Idempotency was defeated for exactly the event type
-- that needed it most.
--
-- Measured 2026-08-10:
--   * one UK storage charge of GBP 2,769.75 stored SIX times across four
--     "posted" dates under a single event_hash (raw_ids 89/96/104/112/119/386)
--   * 3,056 of 6,002 ServiceFeeEvent rows (50.9%) carry a fabricated date
--   * 0% of ShipmentEvent / AdjustmentEvent / ProductAdsPaymentEvent rows do
--
-- WHAT IT COST
-- UK storage read as GBP 26,080 for June. Amazon's own FBA monthly storage fee
-- report gives GB June = 2,890.76, and the one storage line in
-- brain.settlement_lines is April = 3,517.27. The lake was ~10x high. Because
-- analytics.product_profitability_30d subtracts storage, UK CM3 presented as
-- -22,339 when the true figure is around +9k. A profitable marketplace looked
-- loss-making. This was caught only because an operator checked the lake
-- against Amazon's own export — every internal cross-check agreed with itself,
-- since they all read this same table.
--
-- THE FIX
-- finances.ts now substitutes estimatedPostedDate(): the first instant of the
-- current UTC month, rather than now(). That is deterministic for any re-pull
-- within the month, so a re-returned fee produces the SAME key and the
-- existing ON CONFLICT DO NOTHING absorbs it. Month granularity fits the
-- events concerned — storage and service fees are charged monthly.
--
-- Accepted trade-off: two genuinely distinct fees with identical type, amount,
-- SKU and description in the SAME month now collapse to one row. That is far
-- rarer than the daily re-return it prevents, and the alternative (a synthetic
-- per-ingest id) would make the table permanently un-deduplicatable.
--
-- This migration does the matching cleanup: flags historical fabricated rows,
-- collapses them per (marketplace, type, hash, month), and rewrites the
-- survivor's posted_date to the month bucket so it matches what the fixed
-- ingest will now produce (making future re-pulls no-ops rather than inserts).
--
-- HOW FAR THIS GETS US — measured, not estimated:
--   GBP storage, June      before  28,804.73
--                    after 0066    19,461.47   (-32%)
--                    + PR #147     16,691.72
--   Amazon's own report, GB June    2,890.76
--
-- So this migration removes a PROVEN class of duplication and still leaves the
-- figure ~5.8x high. Do not read it as "storage is now correct". The residual
-- is only partly characterised (see below), and until it is resolved
-- brain.financial_events must not be the source for storage in any CM3
-- calculation. The authoritative per-ASIN source is Amazon's FBA monthly
-- storage fee report, ingested by `npm run ingest-storage-fees` into
-- brain.fba_storage_fees — analytics.storage_settled_by_asin currently reads
-- financial_events instead, which is the repair that actually matters next.
--
-- NOT FIXED HERE — one characterised residual, deliberately left visible:
-- Amazon sometimes sends the same month's storage as a single aggregate line
-- and sometimes as an itemised breakdown. June shows both: a GBP 3,140.29
-- aggregate and a 45-line itemised set summing GBP 3,180.55 — the same money,
-- 1.3% apart, under different hashes. Deduplication cannot tell them apart
-- (identical fee_description, both SKU-less), so both survive. Choosing a
-- representation is a modelling decision, not a data-integrity one, and it
-- needs its own change. Until then, storage totals remain roughly 2x high even
-- after this migration; do not treat per-marketplace CM3 as final.
-- ============================================================================

BEGIN;

SET LOCAL statement_timeout = 0;

ALTER TABLE brain.financial_events
  ADD COLUMN IF NOT EXISTS posted_date_estimated boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN brain.financial_events.posted_date_estimated IS
  'TRUE when Amazon''s payload carried no date and posted_date is a substitute (first instant of the ingest month, see finances.ts:estimatedPostedDate). Such rows are month-accurate, NOT day-accurate — never use them for daily timeseries. Historically these were stamped with the ingest timestamp, which broke idempotency and duplicated every re-returned fee (migration 0066).';

-- Flag the historical fabricated rows. Signature: posted_date was written as
-- now() at insert, so it equals ingested_at to within the insert latency.
UPDATE brain.financial_events
   SET posted_date_estimated = true
 WHERE abs(EXTRACT(EPOCH FROM (posted_date - ingested_at))) < 60;

-- Collapse the re-returns: keep the earliest row per
-- (marketplace, event_type, event_hash, month). Amounts within such a group
-- are identical by construction — event_hash covers type, subtype, order id,
-- sku, asin, original amount, currency and description — so the choice of
-- survivor cannot move any total.
WITH ranked AS (
  SELECT event_id,
         ROW_NUMBER() OVER (
           PARTITION BY marketplace_id, event_type, event_hash,
                        date_trunc('month', posted_date)
           ORDER BY posted_date, event_id
         ) AS rn
    FROM brain.financial_events
   WHERE posted_date_estimated
)
DELETE FROM brain.financial_events fe
 USING ranked r
 WHERE fe.event_id = r.event_id
   AND r.rn > 1;

-- Align survivors with what the fixed ingest will emit, so tomorrow's pull
-- conflicts (no-op) instead of inserting yet another copy.
UPDATE brain.financial_events
   SET posted_date = date_trunc('month', posted_date)
 WHERE posted_date_estimated
   AND posted_date <> date_trunc('month', posted_date);

INSERT INTO meta.migration_history (filename)
VALUES ('0066_financial_events_estimated_posted_date.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
