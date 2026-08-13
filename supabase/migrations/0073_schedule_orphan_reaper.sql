-- ============================================================================
-- 0073_schedule_orphan_reaper.sql
-- Put meta.reap_orphaned_sync_runs() on a schedule.
--
-- WHY
--   The function exists, works, and is not wired to anything. pg_cron carries
--   exactly two jobs, operator-datacore-daily at 14:30 and
--   operator-datacore-forecast-refresh at 02:30, and neither calls it. So the
--   91 rows it once closed were closed by a person running it by hand, once.
--
--   That matters more than a row count suggests. A sync_run stuck in 'running'
--   makes meta.sync_freshness read the object as busy rather than dead, and
--   that is precisely how a 284-hour Search Query Performance outage stayed
--   invisible: 12 stuck rows made a feed that had not succeeded in weeks look
--   like it was mid-pull. The mechanism is live again, and re-accumulated 11
--   rows within days of the manual clear. Four more had appeared by 2026-08-13.
--
--   The handover calls this the cheapest item on its backlog. It is item 3 there
--   and it is cheap precisely because the hard part, the function, already
--   exists.
--
-- CADENCE
--   Hourly at :15. The function only closes runs older than its 24-hour
--   threshold, so a frequent schedule does not shorten anyone's legitimate
--   long-running pull; it just means an orphan is cleared within the hour
--   instead of whenever somebody next thinks to look. :15 keeps it clear of the
--   two existing jobs on the half hour.
--
-- IDEMPOTENT
--   cron.schedule raises on a duplicate job name, so the job is unscheduled
--   first if it is already present. Re-applying is a no-op.
-- ============================================================================

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'operator-datacore-reap-orphans') THEN
    PERFORM cron.unschedule('operator-datacore-reap-orphans');
  END IF;

  PERFORM cron.schedule(
    'operator-datacore-reap-orphans',
    '15 * * * *',
    'SELECT meta.reap_orphaned_sync_runs();'
  );
END $$;

COMMENT ON FUNCTION meta.reap_orphaned_sync_runs(interval) IS
'Closes sync_run rows left in ''running'' past the given age, defaulting to 24 hours. Scheduled hourly at :15 by 0073. Left unscheduled it does nothing, and a stuck ''running'' row makes meta.sync_freshness report a dead object as busy: that is how a 284-hour SQP outage stayed invisible behind 12 stuck rows. Run it before trusting any freshness reading taken by hand.';

INSERT INTO meta.migration_history (filename)
VALUES ('0073_schedule_orphan_reaper.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
