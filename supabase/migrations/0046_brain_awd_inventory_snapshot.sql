-- ============================================================================
-- 0046_brain_awd_inventory_snapshot.sql
-- AS-APPLIED RECONSTRUCTION (2026-08-10). The original migration file was
-- applied to prod (meta.migration_history) and later deleted from the repo.
-- Regenerated from the live prod catalog so a fresh database build reaches
-- prod's actual state. Content = brain.awd_inventory_snapshot as live in prod. NOTE: number 0046 was later reused by 0046_meta_report_fatal_marker.sql; both applied, filenames coexist in sort order.
-- Idempotent; prod skips it via migration_history (same filename).
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS brain.awd_inventory_snapshot (
    snapshot_date date NOT NULL,
    marketplace_id text NOT NULL,
    asin text,
    sku text NOT NULL,
    fnsku text DEFAULT ''::text NOT NULL,
    product_name text,
    available_quantity integer DEFAULT 0 NOT NULL,
    reserved_quantity integer DEFAULT 0 NOT NULL,
    inbound_quantity integer DEFAULT 0 NOT NULL,
    unsellable_quantity integer DEFAULT 0 NOT NULL,
    source_report_id text,
    raw_id bigint,
    ingested_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (snapshot_date, marketplace_id, sku, fnsku)
);
CREATE INDEX IF NOT EXISTS idx_awd_inv_asin ON brain.awd_inventory_snapshot USING btree (asin, marketplace_id, snapshot_date DESC) WHERE (asin IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_awd_inv_snapshot ON brain.awd_inventory_snapshot USING btree (snapshot_date DESC);
ALTER TABLE brain.awd_inventory_snapshot ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.awd_inventory_snapshot;
    CREATE POLICY operator_readwrite_all ON brain.awd_inventory_snapshot FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;

INSERT INTO meta.migration_history (filename) VALUES ('0046_brain_awd_inventory_snapshot.sql') ON CONFLICT (filename) DO NOTHING;

COMMIT;
