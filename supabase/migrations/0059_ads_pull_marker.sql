-- ============================================================================
-- 0059_ads_pull_marker.sql
-- Records every (profile, date, ad_product) the ads backfill has pulled, even
-- when the report came back with ZERO rows, so ads-ingest --skip-existing can
-- resume past empty dates.
--
-- Why: ads-ingest decided a (profile, date) was "done" only when rows existed
-- in brain.ads_sp/sd/sb_daily for ALL requested products. Markets/products
-- with no ad activity (e.g. EU has no Sponsored Display / Sponsored Brands, and
-- FR/ES have near-zero SP) return valid but EMPTY reports, so those dates were
-- never marked complete and got re-pulled every run. The EU backfill therefore
-- looped on empty dates and made almost no progress (skip-set grew 60->71 over
-- four days). This is the ads analogue of the sales-traffic no-data marker.
--
-- ads-ingest now upserts a marker after each successfully pulled report and
-- treats a (profile, date) as complete for a product when it has rows OR a
-- marker. rows_ingested is kept for observability (0 = genuinely empty).
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS meta.ads_pull_marker (
    profile_id     text NOT NULL,
    metric_date    date NOT NULL,
    ad_product     text NOT NULL CHECK (ad_product IN ('SP','SD','SB')),
    rows_ingested  integer NOT NULL DEFAULT 0,
    pulled_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (profile_id, metric_date, ad_product)
);

COMMENT ON TABLE meta.ads_pull_marker IS
'One row per (ads profile, date, ad_product) successfully pulled by ads-ingest, including zero-row reports. Lets --skip-existing resume past dates/products with no ad activity instead of re-pulling them every run. rows_ingested is observability only (0 = report was empty).';

-- RLS mirroring the 0026 lockdown; service_role BYPASSRLS does ingest/migrations.
ALTER TABLE meta.ads_pull_marker ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON meta.ads_pull_marker;
    CREATE POLICY operator_readwrite_all ON meta.ads_pull_marker
      FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
    GRANT SELECT, INSERT, UPDATE, DELETE ON meta.ads_pull_marker TO operator_readwrite;
  END IF;
END $$;

INSERT INTO meta.migration_history (filename)
VALUES ('0059_ads_pull_marker.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
