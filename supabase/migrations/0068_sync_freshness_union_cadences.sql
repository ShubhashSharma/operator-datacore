-- ============================================================================
-- 0068 — reunite the two competing meta.sync_freshness definitions
--
-- WHAT WENT WRONG
-- Two migrations numbered 0062 both CREATE OR REPLACE meta.sync_freshness:
--
--   0062_ads_freshness_cadence.sql              (ads + fba_inventory_age)
--   0062_reconcile_cashflow_and_drifted_views.sql   (bigcommerce_orders)
--
-- migrate.ts applies files in FILENAME order, not merge order, and
-- "ads" < "reconcile". So on a clean build the reconcile body wins and the ads
-- cadences vanish. In prod the opposite happened: reconcile was applied days
-- earlier, then the ads migration landed on 2026-08-11 and overwrote it.
--
-- Consequences, both real:
--   * prod lost the bigcommerce_orders cadence -- it read sla=NULL, i.e.
--     UNMONITORED, on a feed that was 20.6h stale at the time. Silently.
--   * a rebuild-from-clean would have lost the four ads cadences instead,
--     which is what the Migration Integrity check was failing on.
--
-- Neither migration is wrong on its own. The defect is structural: every
-- cadence change replaces the WHOLE view, so two authors touching different
-- cadences in the same release silently clobber each other, with no conflict
-- for git to report and no test to fail. This is the second time it has bitten
-- in one week (0061's fba_inbound_shipments budget was nearly lost the same
-- way, caught only in review).
--
-- WHAT THIS DOES
-- Re-asserts the view with the UNION of both CASE lists. Nothing is invented:
-- every branch below appears in one or both of the 0062 pair, plus 0061.
--
-- WHAT SHOULD HAPPEN NEXT (not done here)
-- Move the cadences OUT of the view body into a small table --
-- meta.sync_cadence(object, max_hours, note) -- and have the view JOIN it.
-- A new cadence then becomes an INSERT, which two authors can do concurrently
-- without touching each other's rows, and which git CAN conflict on if they
-- collide. That removes this failure class rather than patching it again.
-- Deliberately out of scope: it changes the view's shape and wants its own
-- review, whereas this migration has to be surgical because prod is currently
-- mis-configured.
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
    ELSE NULL                                               -- unknown = not alerted
  END AS expected_max_hours_since_success,
  ROUND(
    EXTRACT(EPOCH FROM (NOW() - last_success_at)) / 3600.0,
    1
  ) AS hours_since_last_success
FROM per_object
ORDER BY object, source;

COMMENT ON VIEW meta.sync_freshness IS
  'Dead-man''s-switch view: one row per (object, source) with a per-object cadence expectation. verify-sync-freshness fails when hours_since_last_success exceeds expected_max_hours_since_success. WARNING: the cadences live inline in the CASE, so ANY migration that replaces this view must carry EVERY branch — two migrations numbered 0062 each replaced it with a partial list and silently clobbered one another (prod lost bigcommerce_orders; a clean build lost the ads cadences). 0068 restored the union. Before editing, copy the CASE from the migration that most recently replaced this view, and prefer moving the cadences into a meta.sync_cadence table so this stops being possible.';

INSERT INTO meta.migration_history (filename)
VALUES ('0068_sync_freshness_union_cadences.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
