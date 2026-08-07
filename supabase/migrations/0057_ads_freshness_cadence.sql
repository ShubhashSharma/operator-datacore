-- ============================================================================
-- 0057 — turn on the freshness cadence for the Ads objects + inventory age
--
-- Background: the ads pipeline sat entirely outside the dead-man's switch.
-- ads_sp_report / ads_sd_report fell through the CASE in 0055 to the ELSE NULL
-- branch, so no staleness on them ever alerted, and ads_sb_report never even
-- appeared in meta.sync_run. The consequence, found 2026-08-03: 33 missing
-- (profile, date) pairs across brain.ads_sp_daily / ads_sd_daily / ads_sb_daily
-- — a 7-day UK SP hole in May and a 6-day US hole in July — while every
-- freshness check stayed green.
--
-- Cadences below are set from what actually schedules each object, not from
-- what we would like it to be. An SLA on an object nothing runs is a permanent
-- red light that trains operators to ignore the alert:
--
--   ads_sp/sd/sb_report   30h   daily-sync.yml (cron 15:00 UTC), pulls D-1.
--                               30h = one daily cycle + 6h of slack for a
--                               retried/slow Amazon report.
--   fba_inventory_age     48h   runs daily inside daily-sync.yml (step
--                               "Ingest FBA inventory age"). NOTE: as of this
--                               migration its last success is ~166h old, so
--                               this cadence goes red immediately — that is
--                               the point, the step has been failing silently
--                               for a week.
--
-- Deliberately left NULL (and why — do not "complete the set" without also
-- scheduling the job, or you just add noise):
--
--   fba_fees              no workflow references import-fba-fees; operator runs
--                         it by hand after a fee-schedule change.
--   awd_inventory_snapshot no workflow references it — manual today.
--   demand_forecast        operator_local, run on demand.
--   purchase_orders        operator_local (already NULL in 0037/0055).
--   master_import          operator_local (already NULL in 0037/0055).
--
-- Idempotent: CREATE OR REPLACE VIEW. Only the CASE branches change versus
-- 0055; every column is identical, so analytics.freshness_gate (0052), which
-- selects FROM this view, keeps working unchanged.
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
    WHEN 'ads_sp_report'                       THEN 30      -- daily-sync.yml, D-1 (0057)
    WHEN 'ads_sd_report'                       THEN 30      -- daily-sync.yml, D-1 (0057)
    WHEN 'ads_sb_report'                       THEN 30      -- daily-sync.yml, D-1 (0057)
    WHEN 'fba_inventory_snapshot'              THEN 8 * 24  -- weekly
    WHEN 'fba_inventory_age'                   THEN 48      -- daily inside daily-sync (0057)
    WHEN 'fba_storage_fees'                    THEN 35 * 24 -- monthly (early/mid month)
    WHEN 'fba_returns'                         THEN 8 * 24  -- weekly
    WHEN 'fba_item_dimensions'                 THEN 35 * 24 -- monthly
    WHEN 'restock_engine'                      THEN 8 * 24  -- weekly
    WHEN 'master_import'                       THEN NULL    -- operator-driven, ignore
    WHEN 'purchase_orders'                     THEN NULL    -- operator-driven, ignore
    WHEN 'demand_forecast'                     THEN NULL    -- operator-driven, ignore
    WHEN 'fba_fees'                            THEN NULL    -- unscheduled; see header
    WHEN 'awd_inventory_snapshot'              THEN NULL    -- unscheduled; see header
    WHEN 'search_query_performance_report'     THEN 8 * 24  -- weekly (sqp-sync.yml)
    ELSE NULL                                               -- unknown = not alerted
  END AS expected_max_hours_since_success,
  ROUND(
    EXTRACT(EPOCH FROM (NOW() - last_success_at)) / 3600.0,
    1
  ) AS hours_since_last_success
FROM per_object
ORDER BY object, source;

COMMENT ON VIEW meta.sync_freshness IS
  'Dead-man''s-switch view: one row per (object, source) showing latest activity + a per-object cadence expectation. The verify-sync-freshness CLI fails CI when any object''s hours_since_last_success exceeds expected_max_hours_since_success. Per-object cadences are intentionally inline in the CASE so a new ingest object explicitly opts in to alerting — silent is better than false-positive, but an object that IS scheduled must opt in (0057 added the three ads objects + fba_inventory_age after a silent 33-day-pair ads gap). Objects with no scheduled runner stay NULL on purpose.';

INSERT INTO meta.migration_history (filename)
VALUES ('0057_ads_freshness_cadence.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
