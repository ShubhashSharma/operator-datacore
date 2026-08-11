-- ============================================================================
-- 0069 — freshness cadence for the SP keyword-level ads objects
--
-- brain.ads_sp_targeting_daily and brain.ads_sp_searchterm_daily stop dead at
-- 2026-06-17. They were never stale in the ordinary sense: NOTHING in this
-- repo wrote them. No CLI, no workflow, no npm script -- the only mention was
-- a comment in import-ads-entity-names.ts. Whatever populated them between
-- 2026-04-19 and 2026-06-17 lived outside the repo and stopped. They could not
-- self-heal, and no alert could fire because the objects had no cadence and
-- produced no meta.sync_run rows.
--
-- The accompanying change gives them an owner (ads-keywords.yml, driving
-- `ads-ingest --products SPT,SPST`), which is the precondition for an SLA: an
-- object with a scheduled runner MUST have a cadence and an object without one
-- MUST NOT, or the alert becomes noise people learn to ignore. Now that they
-- are scheduled daily at D-1, they get the same 30h budget as the other ads
-- objects.
--
-- NUMBERING — this was authored as 0067 and renumbered to 0069.
-- meta.sync_freshness holds its cadences inline in a CASE, so the LAST
-- migration to replace the view by FILENAME order decides every cadence, not
-- just its own. At 0067 this file sorted BEFORE 0068 and would have silently
-- reverted the union 0068 had just restored -- re-breaking bigcommerce_orders
-- and the four ads cadences the moment it applied. That is the third time this
-- shape of bug has surfaced in a week (0061 caught in review, bigcommerce_orders
-- caught only in prod). The CASE below is therefore 0068's, verbatim, plus two
-- branches.
--
-- The durable fix is to stop putting cadences in the view at all -- see 0068's
-- header for the meta.sync_cadence table proposal. Until that lands, every
-- author touching this view must copy the CASE from the migration that most
-- recently replaced it and check nothing sorts between them.
-- ============================================================================

BEGIN;

CREATE OR REPLACE VIEW meta.sync_freshness AS
WITH per_object AS (
  SELECT
    object,
    source,
    MAX(finished_at) FILTER (WHERE status = 'success')              AS last_success_at,
    MAX(started_at)                                                  AS last_run_started_at,
    (ARRAY_AGG(status ORDER BY started_at DESC NULLS LAST))[1]      AS last_run_status,
    COUNT(*) FILTER (
      WHERE status = 'failed' AND started_at > NOW() - INTERVAL '24 hours'
    )                                                                AS failures_last_24h,
    COUNT(*) FILTER (
      WHERE status = 'success' AND started_at > NOW() - INTERVAL '7 days'
    )                                                                AS successes_last_7d
  FROM meta.sync_run
  WHERE object IS NOT NULL
  GROUP BY object, source
)
SELECT
  object,
  source,
  last_success_at,
  last_run_started_at,
  last_run_status,
  failures_last_24h,
  successes_last_7d,
  CASE object
    -- from 0037 / 0055 / 0061, unchanged
    WHEN 'orders_report'                       THEN 25      -- daily + small safety
    WHEN 'sales_traffic_report'                THEN 25
    WHEN 'financial_events'                    THEN 25
    WHEN 'settlement_report'                   THEN 25
    WHEN 'fba_inventory_snapshot'              THEN 8 * 24  -- weekly
    WHEN 'fba_storage_fees'                    THEN 35 * 24 -- monthly (early/mid month)
    WHEN 'fba_returns'                         THEN 8 * 24  -- weekly
    WHEN 'fba_item_dimensions'                 THEN 35 * 24 -- monthly
    WHEN 'restock_engine'                      THEN 8 * 24  -- weekly
    WHEN 'master_import'                       THEN NULL    -- operator-driven, ignore
    WHEN 'purchase_orders'                     THEN NULL    -- operator-driven, ignore
    WHEN 'search_query_performance_report'     THEN 8 * 24  -- weekly (sqp-sync.yml)
    WHEN 'fba_inbound_shipments'               THEN 3 * 24  -- 3-day budget (0061)
    -- from 0062_reconcile_cashflow_and_drifted_views
    WHEN 'bigcommerce_orders'                  THEN 25      -- daily
    -- from 0062_ads_freshness_cadence
    WHEN 'ads_sp_report'                       THEN 30      -- daily-sync.yml, D-1
    WHEN 'ads_sd_report'                       THEN 30      -- daily-sync.yml, D-1
    WHEN 'ads_sb_report'                       THEN 30      -- daily-sync.yml, D-1
    WHEN 'fba_inventory_age'                   THEN 48      -- daily inside daily-sync
    WHEN 'demand_forecast'                     THEN NULL    -- operator-driven, ignore
    WHEN 'fba_fees'                            THEN NULL    -- unscheduled, no runner
    WHEN 'awd_inventory_snapshot'              THEN NULL    -- unscheduled, no runner
    -- Added by 0069, once ads-keywords.yml began writing these two tables
    WHEN 'ads_sp_targeting_report'             THEN 30      -- ads-keywords.yml, D-1
    WHEN 'ads_sp_searchterm_report'            THEN 30      -- ads-keywords.yml, D-1
    ELSE NULL                                               -- unknown = not alerted
  END AS expected_max_hours_since_success,
  ROUND(
    EXTRACT(EPOCH FROM (NOW() - last_success_at)) / 3600.0,
    1
  ) AS hours_since_last_success
FROM per_object
ORDER BY object, source;

COMMENT ON VIEW meta.sync_freshness IS
  'Dead-man''s-switch view: one row per (object, source) with a per-object cadence expectation. verify-sync-freshness fails when hours_since_last_success exceeds expected_max_hours_since_success. WARNING: the cadences live inline in the CASE, so ANY migration that replaces this view must carry EVERY branch — two migrations numbered 0062 each replaced it with a partial list and silently clobbered one another (prod lost bigcommerce_orders; a clean build lost the ads cadences). 0068 restored the union; 0069 added the two SP keyword objects. Before editing, copy the CASE from the migration that most recently replaced this view, and prefer moving the cadences into a meta.sync_cadence table so this stops being possible.';

INSERT INTO meta.migration_history (filename)
VALUES ('0069_ads_keyword_freshness_cadence.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
