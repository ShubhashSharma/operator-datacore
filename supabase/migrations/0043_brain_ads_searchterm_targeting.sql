-- ============================================================================
-- 0043_brain_ads_searchterm_targeting.sql
-- AS-APPLIED RECONSTRUCTION (2026-08-10). The original migration file was
-- applied to prod (meta.migration_history) and later deleted from the repo.
-- Regenerated from the live prod catalog so a fresh database build reaches
-- prod's actual state. Content = brain.ads_sp_searchterm_daily + brain.ads_sp_targeting_daily as live in prod.
-- Idempotent; prod skips it via migration_history (same filename).
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS brain.ads_sp_searchterm_daily (
    metric_date date NOT NULL,
    profile_id text NOT NULL,
    campaign_id text NOT NULL,
    ad_group_id text DEFAULT ''::text NOT NULL,
    entity_key text NOT NULL,
    keyword_id text,
    keyword_text text,
    match_type text,
    search_term text NOT NULL,
    impressions bigint DEFAULT 0 NOT NULL,
    clicks bigint DEFAULT 0 NOT NULL,
    cost numeric(18,2) DEFAULT 0 NOT NULL,
    sales_1d numeric(18,2) DEFAULT 0 NOT NULL,
    sales_7d numeric(18,2) DEFAULT 0 NOT NULL,
    sales_14d numeric(18,2) DEFAULT 0 NOT NULL,
    sales_30d numeric(18,2) DEFAULT 0 NOT NULL,
    units_sold_1d integer DEFAULT 0 NOT NULL,
    units_sold_7d integer DEFAULT 0 NOT NULL,
    units_sold_14d integer DEFAULT 0 NOT NULL,
    units_sold_30d integer DEFAULT 0 NOT NULL,
    currency_code character,
    source_report_id text,
    raw_id bigint,
    ingested_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (metric_date, campaign_id, ad_group_id, entity_key, search_term)
);
CREATE INDEX IF NOT EXISTS idx_ads_sp_st_search_term ON brain.ads_sp_searchterm_daily USING btree (search_term);
CREATE INDEX IF NOT EXISTS idx_ads_sp_st_metric_date ON brain.ads_sp_searchterm_daily USING btree (metric_date DESC);
CREATE INDEX IF NOT EXISTS idx_ads_sp_st_campaign_date ON brain.ads_sp_searchterm_daily USING btree (campaign_id, metric_date DESC);
CREATE INDEX IF NOT EXISTS idx_ads_sp_st_xwalk ON brain.ads_sp_searchterm_daily USING btree (profile_id, campaign_id, ad_group_id, metric_date);
ALTER TABLE brain.ads_sp_searchterm_daily ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.ads_sp_searchterm_daily;
    CREATE POLICY operator_readwrite_all ON brain.ads_sp_searchterm_daily FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;

CREATE TABLE IF NOT EXISTS brain.ads_sp_targeting_daily (
    metric_date date NOT NULL,
    profile_id text NOT NULL,
    campaign_id text NOT NULL,
    ad_group_id text DEFAULT ''::text NOT NULL,
    entity_key text NOT NULL,
    keyword_id text,
    keyword_text text,
    targeting_expr text,
    match_type text,
    impressions bigint DEFAULT 0 NOT NULL,
    clicks bigint DEFAULT 0 NOT NULL,
    cost numeric(18,2) DEFAULT 0 NOT NULL,
    sales_1d numeric(18,2) DEFAULT 0 NOT NULL,
    sales_7d numeric(18,2) DEFAULT 0 NOT NULL,
    sales_14d numeric(18,2) DEFAULT 0 NOT NULL,
    sales_30d numeric(18,2) DEFAULT 0 NOT NULL,
    units_sold_1d integer DEFAULT 0 NOT NULL,
    units_sold_7d integer DEFAULT 0 NOT NULL,
    units_sold_14d integer DEFAULT 0 NOT NULL,
    units_sold_30d integer DEFAULT 0 NOT NULL,
    currency_code character,
    source_report_id text,
    raw_id bigint,
    ingested_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (metric_date, campaign_id, ad_group_id, entity_key)
);
CREATE INDEX IF NOT EXISTS idx_ads_sp_tgt_metric_date ON brain.ads_sp_targeting_daily USING btree (metric_date DESC);
CREATE INDEX IF NOT EXISTS idx_ads_sp_tgt_campaign_date ON brain.ads_sp_targeting_daily USING btree (campaign_id, metric_date DESC);
ALTER TABLE brain.ads_sp_targeting_daily ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.ads_sp_targeting_daily;
    CREATE POLICY operator_readwrite_all ON brain.ads_sp_targeting_daily FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;

INSERT INTO meta.migration_history (filename) VALUES ('0043_brain_ads_searchterm_targeting.sql') ON CONFLICT (filename) DO NOTHING;

COMMIT;
