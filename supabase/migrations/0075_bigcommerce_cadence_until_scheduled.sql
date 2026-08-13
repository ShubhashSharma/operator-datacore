-- ============================================================================
-- 0075_bigcommerce_cadence_until_scheduled.sql
-- Stop alerting bigcommerce_orders as a late feed, because it is not a feed yet.
--
-- WHY
--   The handover lists it as backlog item 5, "65h stale and worsening,
--   uninvestigated". Investigated 2026-08-13:
--
--     - src/cli/ingest-bigcommerce-orders.ts is NOT on main
--     - it is NOT registered in package.json on main
--     - NO workflow in either repo runs it
--     - meta.sync_run holds exactly two runs, both on 2026-08-10, one backfill
--       and one incremental, minutes apart: a person running it by hand
--
--   So it was never late. Nothing schedules it, so there is nothing for it to
--   be late against, and a 25-hour budget against an unscheduled object is red
--   forever by construction. That is the alarm fatigue this programme exists to
--   remove, arriving in a new place.
--
--   The code came from a commit that lived only on one laptop until 2026-08-13
--   and is now preserved on the branch feat/bigcommerce-dtc-orders. Its
--   migration 0062_brain_bigcommerce.sql WAS applied to production, which is why
--   the tables exist and the object appears in sync_run at all.
--
-- WHAT THIS IS NOT
--   This is not "the alert was annoying so it was silenced". The underlying
--   work is real and is now stated plainly rather than expressed as a
--   permanently red row: BigCommerce DTC orders are not being ingested, the
--   connector needs reviewing and merging, and then scheduling. Give it a
--   budget on the day it gets a schedule, per the rule written into
--   meta.sync_cadence in 0074.
-- ============================================================================

BEGIN;

UPDATE meta.sync_cadence
   SET expected_max_hours = NULL,
       note = 'NOT SCHEDULED. The CLI is not on main, not in package.json, and no workflow runs it; the only two runs were by hand on 2026-08-10. Code is on branch feat/bigcommerce-dtc-orders and its migration 0062_brain_bigcommerce.sql is applied, which is why the tables exist. Restore a 25h budget when it is merged and scheduled, not before.',
       updated_at = now()
 WHERE object = 'bigcommerce_orders';

INSERT INTO meta.migration_history (filename)
VALUES ('0075_bigcommerce_cadence_until_scheduled.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
