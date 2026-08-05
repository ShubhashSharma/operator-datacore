-- ============================================================================
-- 0058_ads_profile_marketplace_table.sql
-- Replace the hardcoded UK+US profile->marketplace VALUES list in
-- analytics.ads_per_asin_daily (0029) with a maintainable
-- meta.ads_profile_marketplace table, and seed it with ALL Amazon Ads
-- profiles this account's tokens can see (from `npm run ads-probe`,
-- 2026-08-05).
--
-- Why: brain.ads_*_daily rows carry only profile_id (no marketplace_id). The
-- 0029 view INNER JOINed a two-row VALUES list (UK + US) to attribute spend to
-- a market, so any other profile's rows were silently dropped. EU ad data
-- (DE/FR/IT/ES) therefore never reached analytics or product_profitability_30d,
-- overstating EU CM3. 0029's own header anticipated this exact fix.
--
-- This flows through automatically to analytics.ads_per_brand_daily (0030) and
-- analytics.product_profitability_30d (0039) — no other consumer hardcodes the
-- profile set. EUR->GBP FX already exists in meta.fx_rates, so EU ad spend
-- converts to reporting-currency CM3 with no further change.
--
-- The view body below is verbatim from 0029 except the profile_market CTE.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS meta.ads_profile_marketplace (
    profile_id     text PRIMARY KEY,
    marketplace_id text NOT NULL,
    country_code   text,
    currency_code  text,
    account_label  text,
    note           text,
    updated_at     timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE meta.ads_profile_marketplace IS
'Amazon Ads profile_id -> marketplace mapping, maintained from `npm run ads-probe`. brain.ads_*_daily rows carry only profile_id; this is how the analytics layer attributes ad spend to a marketplace. Replaces the hardcoded VALUES list formerly inline in analytics.ads_per_asin_daily (0029).';

-- RLS, mirroring the 0026 lockdown pattern for new tables. service_role
-- BYPASSRLS (ingest/migrations); analytics views read via owner privileges.
-- Guarded on the role existing so the migration is portable to a fresh setup.
ALTER TABLE meta.ads_profile_marketplace ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON meta.ads_profile_marketplace;
    CREATE POLICY operator_readwrite_all ON meta.ads_profile_marketplace
      FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
    GRANT SELECT, INSERT, UPDATE, DELETE ON meta.ads_profile_marketplace TO operator_readwrite;
  END IF;
END $$;

-- Seed from ads-probe truth (2026-08-05). Marketplace IDs cross-checked against
-- the Amazon standard constants. Emporium = the main brand account (UK/US +
-- EU-continental DE/FR/IT/ES); Muldale = a second seller account (NL/SE/PL/TR).
-- All are recorded so the mapping is complete; only the ones pinned in
-- ADS_API_EU_PROFILE_IDS are actually ingested.
INSERT INTO meta.ads_profile_marketplace
    (profile_id, marketplace_id, country_code, currency_code, account_label) VALUES
    ('863565062493280',  'ATVPDKIKX0DER', 'US', 'USD', 'Emporium Cookshop & Homewares'),
    ('567327329024034',  'A1F83G8C2ARO7P', 'UK', 'GBP', 'Emporium Cookshop & Homewares'),
    ('4317489429485304', 'A1PA6795UKMFR9', 'DE', 'EUR', 'Emporium Cookshop & Homewares'),
    ('2900362026644059', 'A13V1IB3VIYZZH', 'FR', 'EUR', 'Emporium Cookshop & Homewares'),
    ('3453843904573778', 'APJ6JRA9NG5V4',  'IT', 'EUR', 'Emporium Cookshop & Homewares'),
    ('1361071824787810', 'A1RKKUPIHCS9HS', 'ES', 'EUR', 'Emporium Cookshop & Homewares'),
    ('2194822637033326', 'A1805IZSGTT6HS', 'NL', 'EUR', 'Muldale'),
    ('1799811680993533', 'A2NODRKZP88ZB9', 'SE', 'SEK', 'Muldale'),
    ('433383311849205',  'A1C3SOZRARQ6R3', 'PL', 'PLN', 'Muldale'),
    ('3974707958503880', 'A33AVAJ2PDY3EV', 'TR', 'TRY', 'Muldale')
ON CONFLICT (profile_id) DO UPDATE SET
    marketplace_id = EXCLUDED.marketplace_id,
    country_code   = EXCLUDED.country_code,
    currency_code  = EXCLUDED.currency_code,
    account_label  = EXCLUDED.account_label,
    updated_at     = now();

-- Repoint the view: profile_market now reads the table. Body otherwise
-- identical to 0029.
CREATE OR REPLACE VIEW analytics.ads_per_asin_daily AS
WITH
profile_market AS (
    SELECT profile_id, marketplace_id FROM meta.ads_profile_marketplace
),
sp_per_asin AS (
    SELECT
        pm.marketplace_id,
        sp.asin                 AS child_asin,
        sp.metric_date,
        sp.currency_code,
        SUM(sp.cost)            AS sp_cost,
        SUM(sp.sales_7d)        AS sp_sales_7d,
        SUM(sp.sales_14d)       AS sp_sales_14d,
        SUM(sp.impressions)     AS sp_impressions,
        SUM(sp.clicks)          AS sp_clicks
    FROM brain.ads_sp_daily sp
    JOIN profile_market pm ON pm.profile_id = sp.profile_id
    WHERE sp.asin IS NOT NULL
    GROUP BY pm.marketplace_id, sp.asin, sp.metric_date, sp.currency_code
),
sd_per_asin AS (
    SELECT
        pm.marketplace_id,
        sd.asin                 AS child_asin,
        sd.metric_date,
        sd.currency_code,
        SUM(sd.cost)            AS sd_cost,
        SUM(sd.sales_14d)       AS sd_sales_14d,
        SUM(sd.impressions)     AS sd_impressions,
        SUM(sd.clicks)          AS sd_clicks
    FROM brain.ads_sd_daily sd
    JOIN profile_market pm ON pm.profile_id = sd.profile_id
    WHERE sd.asin IS NOT NULL
    GROUP BY pm.marketplace_id, sd.asin, sd.metric_date, sd.currency_code
),
sb_asin_sales AS (
    SELECT
        pm.marketplace_id,
        sb.asin                 AS child_asin,
        sb.metric_date,
        sb.currency_code,
        sb.campaign_id,
        SUM(sb.sales_14d)       AS asin_sales_14d
    FROM brain.ads_sb_daily sb
    JOIN profile_market pm ON pm.profile_id = sb.profile_id
    WHERE sb.entity_key != 'campaign'
      AND sb.asin IS NOT NULL
    GROUP BY pm.marketplace_id, sb.asin, sb.metric_date, sb.currency_code, sb.campaign_id
),
sb_campaign_totals AS (
    SELECT
        marketplace_id,
        metric_date,
        currency_code,
        campaign_id,
        SUM(asin_sales_14d) AS campaign_total_sales
    FROM sb_asin_sales
    GROUP BY marketplace_id, metric_date, currency_code, campaign_id
),
sb_campaign_costs AS (
    SELECT
        pm.marketplace_id,
        sb.metric_date,
        sb.currency_code,
        sb.campaign_id,
        SUM(sb.cost)            AS campaign_cost,
        SUM(sb.impressions)     AS campaign_impressions,
        SUM(sb.clicks)          AS campaign_clicks
    FROM brain.ads_sb_daily sb
    JOIN profile_market pm ON pm.profile_id = sb.profile_id
    WHERE sb.entity_key = 'campaign'
    GROUP BY pm.marketplace_id, sb.metric_date, sb.currency_code, sb.campaign_id
),
sb_per_asin AS (
    SELECT
        s.marketplace_id,
        s.child_asin,
        s.metric_date,
        s.currency_code,
        SUM(
            CASE
                WHEN ct.campaign_total_sales > 0
                THEN cc.campaign_cost * s.asin_sales_14d / ct.campaign_total_sales
                ELSE 0
            END
        )                       AS sb_allocated_cost,
        SUM(s.asin_sales_14d)   AS sb_sales_14d,
        SUM(
            CASE
                WHEN ct.campaign_total_sales > 0
                THEN cc.campaign_impressions * s.asin_sales_14d / ct.campaign_total_sales
                ELSE 0
            END
        )                       AS sb_allocated_impressions,
        SUM(
            CASE
                WHEN ct.campaign_total_sales > 0
                THEN cc.campaign_clicks * s.asin_sales_14d / ct.campaign_total_sales
                ELSE 0
            END
        )                       AS sb_allocated_clicks
    FROM sb_asin_sales s
    JOIN sb_campaign_totals ct USING (marketplace_id, metric_date, currency_code, campaign_id)
    JOIN sb_campaign_costs  cc USING (marketplace_id, metric_date, currency_code, campaign_id)
    GROUP BY s.marketplace_id, s.child_asin, s.metric_date, s.currency_code
)
SELECT
    COALESCE(sp.marketplace_id, sd.marketplace_id, sb.marketplace_id) AS marketplace_id,
    COALESCE(sp.child_asin, sd.child_asin, sb.child_asin)             AS child_asin,
    COALESCE(sp.metric_date, sd.metric_date, sb.metric_date)          AS metric_date,
    COALESCE(sp.currency_code, sd.currency_code, sb.currency_code)    AS currency_code,

    sp.sp_cost,
    sp.sp_sales_7d,
    sp.sp_sales_14d,
    sp.sp_impressions,
    sp.sp_clicks,

    sd.sd_cost,
    sd.sd_sales_14d,
    sd.sd_impressions,
    sd.sd_clicks,

    sb.sb_allocated_cost,
    sb.sb_sales_14d,
    sb.sb_allocated_impressions,
    sb.sb_allocated_clicks,

    (COALESCE(sp.sp_cost, 0) + COALESCE(sd.sd_cost, 0) + COALESCE(sb.sb_allocated_cost, 0))
        AS total_cost,
    (COALESCE(sp.sp_sales_14d, 0) + COALESCE(sd.sd_sales_14d, 0) + COALESCE(sb.sb_sales_14d, 0))
        AS total_sales_14d,
    CASE
        WHEN (COALESCE(sp.sp_sales_14d, 0) + COALESCE(sd.sd_sales_14d, 0) + COALESCE(sb.sb_sales_14d, 0)) > 0
        THEN ROUND(
            100 * (COALESCE(sp.sp_cost, 0) + COALESCE(sd.sd_cost, 0) + COALESCE(sb.sb_allocated_cost, 0))::numeric
              / (COALESCE(sp.sp_sales_14d, 0) + COALESCE(sd.sd_sales_14d, 0) + COALESCE(sb.sb_sales_14d, 0)),
            2)
        ELSE NULL
    END                                                               AS acos_14d_pct,
    (COALESCE(sp.sp_impressions, 0) + COALESCE(sd.sd_impressions, 0) + COALESCE(sb.sb_allocated_impressions, 0))
        AS total_impressions,
    (COALESCE(sp.sp_clicks, 0) + COALESCE(sd.sd_clicks, 0) + COALESCE(sb.sb_allocated_clicks, 0))
        AS total_clicks

FROM sp_per_asin sp
FULL OUTER JOIN sd_per_asin sd USING (marketplace_id, child_asin, metric_date, currency_code)
FULL OUTER JOIN sb_per_asin sb USING (marketplace_id, child_asin, metric_date, currency_code);

COMMENT ON VIEW analytics.ads_per_asin_daily IS
'Unified ads metrics per (marketplace x child_asin x day). Profile->marketplace attribution reads meta.ads_profile_marketplace (0058, was a hardcoded UK+US VALUES list in 0029). Sums SP+SD direct cost and SB campaign cost allocated to purchased ASINs by sales share. Standardised on 14-day attribution; SP sales_7d also exposed. SB allocated columns are NULL/0 until SB data lands.';

INSERT INTO meta.migration_history (filename)
VALUES ('0058_ads_profile_marketplace_table.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
