-- ============================================================================
-- 0064_enable_rls_ads_searchterm_targeting.sql
-- Enable Row Level Security on brain.ads_sp_searchterm_daily and
-- brain.ads_sp_targeting_daily.
--
-- Both tables were created on 2026-06-17 by 0043_brain_ads_searchterm_targeting
-- .sql, which is AFTER the 0026 lockdown loop ran (2026-06-02) and which never
-- enabled RLS itself. The original file was then deleted from the repo, so the
-- gap stayed invisible until the migration-integrity CI job compared a clean
-- build against production and found these two tables protected in the rebuilt
-- schema (the 0043 reconstruction adds RLS) but NOT in production.
--
-- This is the same class of gap 0060 closed for brain.awd_inventory_snapshot
-- and brain.warehouse_inventory_snapshot. It is the last one: after this,
-- every table in raw/brain/ops/meta that should carry the operator_readwrite
-- policy carries it.
--
-- Idempotent. Ingest runs as a BYPASSRLS role, so enabling RLS does not change
-- what the pipelines can write.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ads_sp_searchterm_daily', 'ads_sp_targeting_daily']
  LOOP
    EXECUTE format('ALTER TABLE brain.%I ENABLE ROW LEVEL SECURITY', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'operator_readwrite') THEN
      EXECUTE format('DROP POLICY IF EXISTS operator_readwrite_all ON brain.%I', t);
      EXECUTE format(
        'CREATE POLICY operator_readwrite_all ON brain.%I '
        'FOR ALL TO operator_readwrite USING (true) WITH CHECK (true)', t);
    END IF;
  END LOOP;
END $$;

INSERT INTO meta.migration_history (filename)
VALUES ('0064_enable_rls_ads_searchterm_targeting.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
