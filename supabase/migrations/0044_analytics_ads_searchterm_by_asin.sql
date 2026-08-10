-- ============================================================================
-- 0044_analytics_ads_searchterm_by_asin.sql
-- AS-APPLIED RECONSTRUCTION (2026-08-10). The original migration file was
-- applied to prod (meta.migration_history) and later deleted from the repo.
-- Regenerated from the live prod catalog so a fresh database build reaches
-- prod's actual state. Content = analytics.ads_searchterm_by_asin (view) as live in prod.
-- Idempotent; prod skips it via migration_history (same filename).
-- ============================================================================

BEGIN;

CREATE OR REPLACE VIEW analytics.ads_searchterm_by_asin AS
 WITH profile_market AS (
         SELECT m.profile_id,
            m.marketplace_id
           FROM ( VALUES ('567327329024034'::text,'A1F83G8C2ARO7P'::text), ('863565062493280'::text,'ATVPDKIKX0DER'::text)) m(profile_id, marketplace_id)
        ), st AS (
         SELECT s.profile_id,
            s.campaign_id,
            s.ad_group_id,
            s.metric_date,
            s.search_term,
            max(s.currency_code) AS currency_code,
            sum(s.cost) AS cost,
            sum(s.clicks) AS clicks,
            sum(s.impressions) AS impressions,
            sum(s.sales_7d) AS sales_7d,
            sum(s.units_sold_7d) AS units_7d
           FROM brain.ads_sp_searchterm_daily s
          GROUP BY s.profile_id, s.campaign_id, s.ad_group_id, s.metric_date, s.search_term
        ), ag_asins AS (
         SELECT DISTINCT sp.profile_id,
            sp.campaign_id,
            sp.ad_group_id,
            sp.asin
           FROM brain.ads_sp_daily sp
          WHERE sp.asin IS NOT NULL
        ), ag_counts AS (
         SELECT ag_asins.profile_id,
            ag_asins.campaign_id,
            ag_asins.ad_group_id,
            count(*) AS asin_count
           FROM ag_asins
          GROUP BY ag_asins.profile_id, ag_asins.campaign_id, ag_asins.ad_group_id
        )
 SELECT pm.marketplace_id,
    a.asin,
    st.search_term,
    st.metric_date,
        CASE
            WHEN a.asin IS NULL THEN 'unknown'::text
            WHEN c.asin_count = 1 THEN 'exact'::text
            ELSE 'allocated'::text
        END AS attribution_confidence,
    COALESCE(c.asin_count, 0::bigint) AS ad_group_asin_count,
    st.currency_code,
    st.cost,
    st.clicks,
    st.impressions,
    st.sales_7d,
    st.units_7d,
        CASE
            WHEN st.sales_7d > 0::numeric THEN round(100::numeric * st.cost / st.sales_7d, 2)
            ELSE NULL::numeric
        END AS acos_pct,
        CASE
            WHEN st.clicks > 0::numeric THEN round(100.0 * st.units_7d::numeric / st.clicks, 2)
            ELSE NULL::numeric
        END AS cvr_pct
   FROM st
     JOIN profile_market pm ON pm.profile_id = st.profile_id
     LEFT JOIN ag_counts c ON c.profile_id = st.profile_id AND c.campaign_id = st.campaign_id AND c.ad_group_id = st.ad_group_id
     LEFT JOIN ag_asins a ON a.profile_id = st.profile_id AND a.campaign_id = st.campaign_id AND a.ad_group_id = st.ad_group_id;

INSERT INTO meta.migration_history (filename) VALUES ('0044_analytics_ads_searchterm_by_asin.sql') ON CONFLICT (filename) DO NOTHING;

COMMIT;
