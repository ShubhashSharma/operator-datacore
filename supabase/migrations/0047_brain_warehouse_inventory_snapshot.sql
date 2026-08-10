-- ============================================================================
-- 0047_brain_warehouse_inventory_snapshot.sql
-- AS-APPLIED RECONSTRUCTION (2026-08-10). The original migration file was
-- applied to prod (meta.migration_history) and later deleted from the repo.
-- Regenerated from the live prod catalog so a fresh database build reaches
-- prod's actual state. Content = brain.warehouse_inventory_snapshot as live in prod. NOTE: number 0047 later reused by 0047_storage_cost_aged_allocation.sql; both applied.
-- Idempotent; prod skips it via migration_history (same filename).
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS brain.warehouse_inventory_snapshot (
    snapshot_date date NOT NULL,
    warehouse_code text NOT NULL,
    ean text NOT NULL,
    asin text,
    seller_sku text,
    product_name text,
    on_hand_quantity integer DEFAULT 0 NOT NULL,
    available_quantity integer DEFAULT 0 NOT NULL,
    reserved_quantity integer DEFAULT 0 NOT NULL,
    inbound_quantity integer DEFAULT 0 NOT NULL,
    source_file text,
    ingested_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (snapshot_date, warehouse_code, ean)
);
CREATE INDEX IF NOT EXISTS idx_wh_inv_asin ON brain.warehouse_inventory_snapshot USING btree (asin, warehouse_code, snapshot_date DESC) WHERE (asin IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_wh_inv_snapshot ON brain.warehouse_inventory_snapshot USING btree (snapshot_date DESC);
ALTER TABLE brain.warehouse_inventory_snapshot ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.warehouse_inventory_snapshot;
    CREATE POLICY operator_readwrite_all ON brain.warehouse_inventory_snapshot FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;

INSERT INTO meta.migration_history (filename) VALUES ('0047_brain_warehouse_inventory_snapshot.sql') ON CONFLICT (filename) DO NOTHING;

COMMIT;
