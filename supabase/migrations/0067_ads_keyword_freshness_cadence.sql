-- ============================================================================
-- 0067 — freshness cadence for the SP keyword-level ads objects
--
-- brain.ads_sp_targeting_daily and brain.ads_sp_searchterm_daily stop dead at
-- 2026-06-17. They were never stale in the ordinary sense: NOTHING in this
-- repo wrote them. No CLI, no workflow, no npm script — the only mention was a
-- comment in import-ads-entity-names.ts. Whatever populated them between
-- 2026-04-19 and 2026-06-17 was outside the repo and stopped. They could not
-- self-heal, and no alert could fire because the objects had no cadence and
-- no meta.sync_run rows.
--
-- The accompanying change gives them an owner (ads-keywords.yml, driving
-- `ads-ingest --products SPT,SPST`), which is the precondition for an SLA:
-- per 0062's rule, an object with a scheduled runner MUST have a cadence and
-- an object without one MUST NOT, or the alert becomes noise people learn to
-- ignore. Now that they are scheduled daily at D-1, they get the same 30h
-- budget as the other ads objects.
--
-- REBASE NOTE — read before editing this view again:
-- meta.sync_freshness has now been replaced by 0037 -> 0055 -> 0061 -> 0062 ->
-- 0067. The CASE below is 0062's, plus two branches. Copy the CASE from the
-- migration that MOST RECENTLY replaced this view, never from the one you
-- remember: re-issuing an older body silently reverts every cadence added
-- since, with no error and no failing test — only a feed that quietly stops
-- alerting. This PR must therefore merge AFTER the PR carrying 0062.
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
  -- Per-object expected cadence in hours. Read directly by the
  -- verify-sync-freshness CLI, which holds no cadence map of its own.
  CASE object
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
    WHEN 'search_query_performance_report'     THEN 8 * 24  -- weekly (sqp-sync.yml: WEEK Wed, MONTH 8th)
    WHEN 'fba_inbound_shipments'               THEN 3 * 24  -- 3-day budget (0061)
    -- Added by 0062 --------------------------------------------------------
    WHEN 'ads_sp_report'                       THEN 30      -- daily-sync.yml, D-1
    WHEN 'ads_sd_report'                       THEN 30      -- daily-sync.yml, D-1
    WHEN 'ads_sb_report'                       THEN 30      -- daily-sync.yml, D-1
    WHEN 'fba_inventory_age'                   THEN 48      -- daily inside daily-sync
    -- Added by 0067 -------------------------------------------------------
    WHEN 'ads_sp_targeting_report'             THEN 30      -- ads-keywords.yml, D-1
    WHEN 'ads_sp_searchterm_report'            THEN 30      -- ads-keywords.yml, D-1
    WHEN 'demand_forecast'                     THEN NULL    -- operator-driven, ignore
    WHEN 'fba_fees'                            THEN NULL    -- unscheduled; see header
    WHEN 'awd_inventory_snapshot'              THEN NULL    -- unscheduled; see header
    ELSE NULL                                               -- unknown = not alerted
  END AS expected_max_hours_since_success,
  ROUND(
    EXTRACT(EPOCH FROM (NOW() - last_success_at)) / 3600.0,
    1
  ) AS hours_since_last_success
FROM per_object
ORDER BY object, source;

COMMENT ON VIEW meta.sync_freshness IS
  'Dead-man''s-switch view: one row per (object, source) showing latest activity + a per-object cadence expectation. The verify-sync-freshness CLI fails CI when an object''s hours_since_last_success exceeds expected_max_hours_since_success. Cadences are intentionally inline in the CASE so a new ingest object explicitly opts in to alerting — silent is better than false-positive, but an object that IS scheduled must opt in (0062 added the three ads objects + fba_inventory_age; 0067 added the two SP keyword objects once ads-keywords.yml began writing them). Objects with no scheduled runner stay NULL on purpose. When adding a cadence, copy the CASE from the migration that most recently replaced this view (0037 -> 0055 -> 0061 -> 0062 -> 0067), never from an older one.';

INSERT INTO meta.migration_history (filename)
VALUES ('0067_ads_keyword_freshness_cadence.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
