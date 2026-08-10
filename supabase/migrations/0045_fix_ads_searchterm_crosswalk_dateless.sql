-- ============================================================================
-- 0045_fix_ads_searchterm_crosswalk_dateless.sql
-- AS-APPLIED RECONSTRUCTION (2026-08-10). The original migration file was
-- applied to prod (meta.migration_history) and later deleted from the repo.
-- Regenerated from the live prod catalog so a fresh database build reaches
-- prod's actual state. Content = a fix to the 0044 view whose net effect is already captured in the reconstructed 0044 definition. Record-only.
-- Idempotent; prod skips it via migration_history (same filename).
-- ============================================================================

BEGIN;


INSERT INTO meta.migration_history (filename) VALUES ('0045_fix_ads_searchterm_crosswalk_dateless.sql') ON CONFLICT (filename) DO NOTHING;

COMMIT;
