-- ============================================================================
-- 0049_fix_de_marketplace_id.sql
-- AS-APPLIED RECONSTRUCTION (2026-08-10). The original migration file was
-- applied to prod (meta.migration_history) and later deleted from the repo.
-- Regenerated from the live prod catalog so a fresh database build reaches
-- prod's actual state. Content = a DE marketplace-id change fully reverted by 0050. Record-only; net state captured in 0050.
-- Idempotent; prod skips it via migration_history (same filename).
-- ============================================================================

BEGIN;


INSERT INTO meta.migration_history (filename) VALUES ('0049_fix_de_marketplace_id.sql') ON CONFLICT (filename) DO NOTHING;

COMMIT;
