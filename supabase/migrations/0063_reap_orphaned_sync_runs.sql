-- ============================================================================
-- 0063 — reap orphaned meta.sync_run rows stuck in 'running'
--
-- The problem (measured 2026-08-03, trailing 30 days):
--     sales_traffic_report              53 rows stuck at status='running'
--     search_query_performance_report    8
--     fba_storage_fees                   2
--
-- Why they exist. withSyncRun/withSyncRuns (src/lib/sync-run.ts) open a
-- 'running' row and close it in both the success and catch branches, so an
-- ordinary exception is handled. What is NOT handled is the process never
-- reaching either branch: a GitHub Actions job timeout/cancellation, a laptop
-- suspend mid-backfill, or the Supabase pooler dropping the connection so the
-- closing UPDATE itself cannot land. No in-process handler can fix that — by
-- definition the process is gone. It needs an out-of-band sweep.
--
-- Why it matters beyond tidiness: meta.sync_freshness derives last_run_status
-- from the most recent row by started_at. A permanent 'running' orphan makes
-- an object read as "currently in progress" forever, which is exactly how the
-- SQP feed sat ~29 days stale while looking busy rather than broken.
--
-- NOT the fix the first-draft runbook proposed. That draft asked for a
-- terminal condition on report polling. src/lib/sp-api/reports.ts
-- (pollReportUntilDone) already has one: a 30-minute hard cap plus explicit
-- throws on FATAL and CANCELLED. The polling layer was never the leak; the
-- unclosed lifecycle row was.
--
-- Age default is 24h, not something tighter, because a legitimate ads
-- --from/--to backfill can legitimately run for hours (~9 min per profile-date)
-- and must never be reaped out from under itself. Nothing in the repo runs
-- longer than a day.
--
-- p_max_age must stay under ~24 days: finished_at is stamped as
-- started_at + p_max_age, and duration_ms is an INT4 that overflows beyond
-- 2,147,483,647 ms. The 24h default leaves three orders of magnitude of head
-- room; widening duration_ms to BIGINT would remove the constraint entirely
-- and is worth doing separately.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION meta.reap_orphaned_sync_runs(
  p_max_age interval DEFAULT interval '24 hours'
)
RETURNS TABLE (object text, source text, reaped bigint)
LANGUAGE sql
AS $$
  WITH reaped AS (
    UPDATE meta.sync_run
       SET status        = 'failed',
           -- NOT NOW(). meta.sync_run.duration_ms is GENERATED ALWAYS AS
           --   (EXTRACT(epoch FROM (finished_at - started_at)) * 1000)::integer
           -- an INT4, which overflows past ~24.8 days of run length. Stamping
           -- NOW() on an orphan that started 40 days ago computes 3,451,196,525
           -- ms and the UPDATE fails outright with "integer out of range" --
           -- which is exactly how this migration failed on first application.
           -- The abandonment threshold is also the more honest timestamp: we
           -- do not know when the process died, only that it was gone by then.
           finished_at   = LEAST(NOW(), started_at + p_max_age),
           error_message = COALESCE(error_message, '') ||
             'abandoned: still ''running'' ' || p_max_age::text ||
             ' after started_at; process exited before the closing UPDATE ' ||
             '(job timeout, cancellation, suspend, or dropped pg connection). ' ||
             'Reaped by meta.reap_orphaned_sync_runs.'
     WHERE status = 'running'
       AND finished_at IS NULL
       AND started_at < NOW() - p_max_age
    RETURNING meta.sync_run.object, meta.sync_run.source
  )
  SELECT r.object, r.source, COUNT(*) AS reaped
    FROM reaped r
   GROUP BY r.object, r.source
   ORDER BY COUNT(*) DESC, r.object;
$$;

COMMENT ON FUNCTION meta.reap_orphaned_sync_runs(interval) IS
  'Closes meta.sync_run rows left at status=''running'' by a process that died before its closing UPDATE (job timeout, cancellation, laptop suspend, dropped pg connection). Marks them failed with an explanatory error_message and returns a per-object count of what was reaped. Called at the head of the verify-sync-freshness CLI so the dead-man''s-switch reads a truthful last_run_status. Default age 24h — long enough that a multi-hour ads backfill is never reaped mid-flight.';

-- Retroactive sweep of the existing orphans, same rule the function applies.
SELECT * FROM meta.reap_orphaned_sync_runs(interval '24 hours');

INSERT INTO meta.migration_history (filename)
VALUES ('0063_reap_orphaned_sync_runs.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
