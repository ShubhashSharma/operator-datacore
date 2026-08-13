-- ============================================================================
-- 0074_sync_cadence_table.sql
-- Move the freshness cadences out of an inline CASE and into a table.
--
-- WHY
--   meta.sync_freshness decides, for every ingest object, how stale is too
--   stale. Those budgets live in a CASE inside the view body, which means the
--   LAST migration to replace that view by filename order silently decides
--   EVERY cadence, not just the one it was written to change. Two migrations
--   numbered 0062 clobbered each other exactly this way, 0068 had to reunite
--   two competing definitions, and the handover lists the durable fix as
--   backlog item 8 with the note "not done".
--
--   The failure is quiet by construction. Restoring the view from a branch cut
--   earlier drops whatever cadence landed on main meanwhile, with no conflict
--   and no failing check. The handover records three silent reverts of this
--   shape in two days.
--
--   A table fixes that because adding a cadence becomes an INSERT, which git
--   can conflict on, and changing one no longer touches the view at all.
--
-- ALSO FIXED HERE: fba_inventory_age
--   Its budget said 48 hours. The job is gated to Mondays in daily-sync.yml, so
--   by design it cannot succeed more than once a week and was red for five days
--   out of every seven. That is the pattern that trains people to ignore an
--   alert. Corrected to 8 days, matching the other weekly objects.
--
--   The budgets are otherwise carried over exactly as they were, so this
--   migration changes one number and one mechanism, not twenty-three numbers.
--
-- WHY SOME ARE NULL
--   NULL means "not alerted", and it is a deliberate opt-in: an object nobody
--   schedules would otherwise be permanently red, which is the same alarm
--   fatigue in a new place. awd_inventory_snapshot and fba_inbound_shipments
--   are the two to watch. Both were run by hand on 2026-08-13 and neither is in
--   a workflow yet, so awd stays NULL until it is scheduled. fba_inbound_shipments
--   keeps its 3-day budget because it was added with one, and going quiet is
--   exactly the fault it needs to report.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS meta.sync_cadence (
    object                    text        PRIMARY KEY,
    expected_max_hours        integer,
    note                      text,
    updated_at                timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE meta.sync_cadence IS
'How stale each ingest object may get before meta.sync_freshness calls it red, in hours since its last successful run. NULL means not alerted, which is a deliberate opt-in rather than an oversight: an object nobody schedules would be permanently red and would rebuild the alarm fatigue this is meant to remove. Replaced the inline CASE in the view body in 0074, because the last migration to replace that view by filename order silently decided every cadence, and two migrations numbered 0062 clobbered each other that way.';

COMMENT ON COLUMN meta.sync_cadence.note IS
'Why this budget, in one line. Worth filling in: a bare number invites someone to "tidy" a loose-looking budget that is loose for a reason.';

INSERT INTO meta.sync_cadence (object, expected_max_hours, note) VALUES
    ('orders_report',                     25,      'daily-sync, 15:00 UTC'),
    ('sales_traffic_report',              25,      'daily-sync, 15:00 UTC'),
    ('financial_events',                  25,      'daily-sync, 15:00 UTC'),
    ('settlement_report',                 25,      'daily-sync, 15:00 UTC'),
    ('fba_inventory_snapshot',            8 * 24,  'weekly cadence in practice'),
    ('fba_storage_fees',      35 * 24,  'Runs only on days 1-7 and 15-18: storage posts in the first week of the following month and the long-term fee settles mid-month. Longest legitimate gap is about 14 days, or 23 if a whole window fails. A 25h budget would be red for most of the month.'),
    ('fba_returns',                       8 * 24,  'weekly'),
    ('fba_item_dimensions',               35 * 24, 'monthly'),
    ('restock_engine',                    8 * 24,  'restock-engine-weekly.yml, Mondays 06:00'),
    ('master_import',                     NULL,    'operator-driven, no schedule to be late against'),
    ('purchase_orders',                   NULL,    'operator-driven'),
    ('search_query_performance_report',   8 * 24,  'sqp-sync.yml, Wednesdays'),
    ('fba_inbound_shipments',             3 * 24,  'Added with M0. Not yet in a workflow: run by hand 2026-08-13. Keeps its budget because a planner that cannot see what is already in transit re-proposes shipments that are already moving.'),
    ('bigcommerce_orders',                25,      'daily'),
    ('ads_sp_report',                     30,      'daily-sync plus ripen'),
    ('ads_sd_report',                     30,      'daily-sync plus ripen'),
    ('ads_sb_report',                     30,      'daily-sync plus ripen'),
    ('fba_inventory_age',      8 * 24,  'CORRECTED in 0074 from 48h. The step is gated to Mondays in daily-sync.yml, so a 48h budget was red five days in seven by design.'),
    ('demand_forecast',                   NULL,    'operator-driven'),
    ('fba_fees',                          NULL,    'unscheduled; operator runs it after a fee-schedule change'),
    ('awd_inventory_snapshot',            NULL,    'Not in any workflow. Run by hand 2026-08-13. Give it a budget when it is scheduled, not before, or it is permanently red.'),
    ('ads_sp_targeting_report',           30,      'ads-keywords.yml, daily'),
    ('ads_sp_searchterm_report',          30,      'ads-keywords.yml, daily')
ON CONFLICT (object) DO UPDATE
    SET expected_max_hours = EXCLUDED.expected_max_hours,
        note               = EXCLUDED.note,
        updated_at         = now();

ALTER TABLE meta.sync_cadence ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON meta.sync_cadence;
    CREATE POLICY operator_readwrite_all ON meta.sync_cadence
      FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
    GRANT SELECT, INSERT, UPDATE ON meta.sync_cadence TO operator_readwrite;
  END IF;
END $$;

-- The view body is unchanged except that the CASE becomes a join. An object
-- with no row in the table reads NULL, which is "not alerted", so a new ingest
-- opts in by inserting a cadence rather than by being silently watched against
-- a number nobody chose.
CREATE OR REPLACE VIEW meta.sync_freshness AS
WITH per_object AS (
    SELECT sync_run.object,
           sync_run.source,
           max(sync_run.finished_at) FILTER (WHERE sync_run.status = 'success') AS last_success_at,
           max(sync_run.started_at) AS last_run_started_at,
           (array_agg(sync_run.status ORDER BY sync_run.started_at DESC NULLS LAST))[1] AS last_run_status,
           count(*) FILTER (WHERE sync_run.status = 'failed'
                              AND sync_run.started_at > (now() - '24:00:00'::interval)) AS failures_last_24h,
           count(*) FILTER (WHERE sync_run.status = 'success'
                              AND sync_run.started_at > (now() - '7 days'::interval)) AS successes_last_7d
      FROM meta.sync_run
     WHERE sync_run.object IS NOT NULL
     GROUP BY sync_run.object, sync_run.source
)
SELECT p.object,
       p.source,
       p.last_success_at,
       p.last_run_started_at,
       p.last_run_status,
       p.failures_last_24h,
       p.successes_last_7d,
       c.expected_max_hours AS expected_max_hours_since_success,
       round(EXTRACT(epoch FROM now() - p.last_success_at) / 3600.0, 1) AS hours_since_last_success
  FROM per_object p
  LEFT JOIN meta.sync_cadence c ON c.object = p.object
 ORDER BY p.object, p.source;

COMMENT ON VIEW meta.sync_freshness IS
'Per-object ingest freshness. Cadences come from meta.sync_cadence since 0074; they used to sit in a CASE in this body, where the last migration to replace the view by filename order silently decided all of them. An object with no cadence row reads NULL and is not alerted, so a new ingest opts in explicitly. Run SELECT meta.reap_orphaned_sync_runs() before trusting a reading taken by hand: a run stuck in ''running'' makes a dead object look busy, which is how a 284-hour SQP outage stayed invisible.';

INSERT INTO meta.migration_history (filename)
VALUES ('0074_sync_cadence_table.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
