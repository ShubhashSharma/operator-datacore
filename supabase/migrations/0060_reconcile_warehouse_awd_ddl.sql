-- ============================================================================
-- 0060_reconcile_warehouse_awd_ddl.sql
-- Put the AWD and 3PL-warehouse inventory DDL back under source control.
--
-- WHAT WENT WRONG (found 2026-08-08)
--   meta.migration_history records three migrations as applied on
--   2026-06-19:
--       0046_brain_awd_inventory_snapshot.sql
--       0047_brain_warehouse_inventory_snapshot.sql
--       0048_extend_inventory_health_all_layers.sql
--   None of those three files exists in any branch of this repository. The
--   repo separately contains DIFFERENT files also numbered 0046 and 0047
--   (0046_meta_report_fatal_marker.sql, 0047_storage_cost_aged_allocation.sql,
--   both applied 2026-07-16), so the numbers collided and the originals were
--   never committed.
--
--   Consequence: brain.awd_inventory_snapshot and
--   brain.warehouse_inventory_snapshot exist and hold data in the live
--   database, and analytics.inventory_health_by_asin already reads both, but a
--   clean apply of supabase/migrations/ from an empty database reproduces
--   NONE of it. The weekly restock planner is about to make ship-from-here
--   decisions on top of tables that source control does not know about.
--
-- WHAT THIS FILE DOES
--   Reconstructs that DDL exactly, by introspecting the live database on
--   2026-08-08 (\d+, pg_indexes, pg_get_viewdef, pg_policies,
--   information_schema.role_table_grants). Everything is written idempotently
--   (CREATE TABLE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS / CREATE INDEX IF
--   NOT EXISTS / CREATE OR REPLACE VIEW) so that:
--     - a clean apply reproduces what is live, and
--     - a re-apply against the live database is a no-op.
--
--   It also fixes a real gap found while introspecting: NEITHER table had
--   Row Level Security enabled. The 0026 lockdown loop ran on 2026-06-02,
--   before these tables existed on 2026-06-19, and nothing enabled RLS
--   afterwards. `npm run check:migrations` fails on exactly this. RLS is
--   enabled here with the standard operator_readwrite policy.
--
-- FIDELITY NOTES
--   - The COMMENT ON text below is reproduced VERBATIM from the live
--     database (obj_description) so that re-applying changes nothing. Its
--     punctuation is therefore not house style.
--   - No COMMENT ON COLUMN statements: the live tables carry none, and
--     adding some would make a re-apply a change rather than a no-op.
--   - Grants are reproduced as live: operator_readwrite holds
--     SELECT/INSERT/UPDATE on both tables, not DELETE. That is narrower than
--     the grant in 0058 and is left as-is deliberately.
--   - brain.awd_inventory_snapshot's table comment names
--     GET_FBA_AWD_INVENTORY_REPORT as the source. The CLI added alongside
--     this migration (src/cli/awd-inventory-snapshot.ts) instead reads the
--     live AWD API (GET /awd/2024-05-09/inventory), which is the same data
--     without the report-polling round-trip. The comment is left untouched
--     here to preserve the no-op property; changing it is a separate call.
--   - analytics.inventory_health_by_asin is re-stated in full because 0048
--     appended four columns to the 0020 body and 0048 is one of the lost
--     files. The four appended columns sit at the END of the select list, so
--     CREATE OR REPLACE VIEW is legal on top of the 0020 shape.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- brain.awd_inventory_snapshot  (was 0046_brain_awd_inventory_snapshot.sql)
--
-- One row per (snapshot_date, marketplace_id, sku, fnsku). fnsku is part of
-- the primary key and defaults to the empty string rather than NULL, because
-- the AWD feed does not always carry an FNSKU and a NULL key column would
-- let duplicate rows land.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS brain.awd_inventory_snapshot (
    snapshot_date       date        NOT NULL,
    marketplace_id      text        NOT NULL,
    asin                text,
    sku                 text        NOT NULL,
    fnsku               text        NOT NULL DEFAULT '',
    product_name        text,
    available_quantity  integer     NOT NULL DEFAULT 0,
    reserved_quantity   integer     NOT NULL DEFAULT 0,
    inbound_quantity    integer     NOT NULL DEFAULT 0,
    unsellable_quantity integer     NOT NULL DEFAULT 0,
    source_report_id    text,
    raw_id              bigint,
    ingested_at         timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (snapshot_date, marketplace_id, sku, fnsku)
);

-- Column-level catch-up, for the case where an earlier partial version of the
-- table exists. No-ops on both the live database and a clean apply.
ALTER TABLE brain.awd_inventory_snapshot
    ADD COLUMN IF NOT EXISTS asin                text,
    ADD COLUMN IF NOT EXISTS product_name        text,
    ADD COLUMN IF NOT EXISTS available_quantity  integer     NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS reserved_quantity   integer     NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS inbound_quantity    integer     NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS unsellable_quantity integer     NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS source_report_id    text,
    ADD COLUMN IF NOT EXISTS raw_id              bigint,
    ADD COLUMN IF NOT EXISTS ingested_at         timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_awd_inv_asin
    ON brain.awd_inventory_snapshot (asin, marketplace_id, snapshot_date DESC)
    WHERE asin IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_awd_inv_snapshot
    ON brain.awd_inventory_snapshot (snapshot_date DESC);

COMMENT ON TABLE brain.awd_inventory_snapshot IS
'Amazon Warehousing & Distribution (AWD) inventory, one row per (snapshot_date, marketplace_id, sku, fnsku). Source: SP-API GET_FBA_AWD_INVENTORY_REPORT (US-only at RW). available_quantity is sellable-from-AWD (auto-replenishable to FBA). Folded into analytics.inventory_health_by_asin (0048) as the AWD layer of days_on_hand_all_layers. Idempotent on PK.';

-- ----------------------------------------------------------------------------
-- brain.warehouse_inventory_snapshot
--                            (was 0047_brain_warehouse_inventory_snapshot.sql)
--
-- One row per (snapshot_date, warehouse_code, ean). EAN is the key, not the
-- seller SKU: a 3PL counts physical barcodes, and one EAN can carry several
-- marketplace SKUs.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS brain.warehouse_inventory_snapshot (
    snapshot_date      date        NOT NULL,
    warehouse_code     text        NOT NULL,
    ean                text        NOT NULL,
    asin               text,
    seller_sku         text,
    product_name       text,
    on_hand_quantity   integer     NOT NULL DEFAULT 0,
    available_quantity integer     NOT NULL DEFAULT 0,
    reserved_quantity  integer     NOT NULL DEFAULT 0,
    inbound_quantity   integer     NOT NULL DEFAULT 0,
    source_file        text,
    ingested_at        timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (snapshot_date, warehouse_code, ean)
);

ALTER TABLE brain.warehouse_inventory_snapshot
    ADD COLUMN IF NOT EXISTS asin               text,
    ADD COLUMN IF NOT EXISTS seller_sku         text,
    ADD COLUMN IF NOT EXISTS product_name       text,
    ADD COLUMN IF NOT EXISTS on_hand_quantity   integer     NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS available_quantity integer     NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS reserved_quantity  integer     NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS inbound_quantity   integer     NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS source_file        text,
    ADD COLUMN IF NOT EXISTS ingested_at        timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_wh_inv_asin
    ON brain.warehouse_inventory_snapshot (asin, warehouse_code, snapshot_date DESC)
    WHERE asin IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wh_inv_snapshot
    ON brain.warehouse_inventory_snapshot (snapshot_date DESC);

COMMENT ON TABLE brain.warehouse_inventory_snapshot IS
'Third-party-warehouse (3PL) inventory, one row per (snapshot_date, warehouse_code, ean). First warehouse lemonpath_uk via weekly CSV import. available_quantity is shippable-to-FBA (on_hand minus reserved). asin/seller_sku resolved from the SKU master by EAN at import; unknown EANs are kept (asin NULL) and logged, never dropped. Folded into analytics.inventory_health_by_asin (0048) as the warehouse layer of days_on_hand_all_layers. Idempotent on PK.';

-- ----------------------------------------------------------------------------
-- Row Level Security.
--
-- Both tables were created on 2026-06-19, seventeen days after the 0026
-- lockdown loop ran, and were never picked up. service_role (every ingest
-- CLI) has BYPASSRLS; analytics views read through their owner. The policy
-- below is what keeps direct operator_readwrite psql sessions working.
-- Guarded on the role existing so this stays portable to a fresh setup.
-- ----------------------------------------------------------------------------
ALTER TABLE brain.awd_inventory_snapshot       ENABLE ROW LEVEL SECURITY;
ALTER TABLE brain.warehouse_inventory_snapshot ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.awd_inventory_snapshot;
    CREATE POLICY operator_readwrite_all ON brain.awd_inventory_snapshot
      FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
    GRANT SELECT, INSERT, UPDATE ON brain.awd_inventory_snapshot TO operator_readwrite;

    DROP POLICY IF EXISTS operator_readwrite_all ON brain.warehouse_inventory_snapshot;
    CREATE POLICY operator_readwrite_all ON brain.warehouse_inventory_snapshot
      FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
    GRANT SELECT, INSERT, UPDATE ON brain.warehouse_inventory_snapshot TO operator_readwrite;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- analytics.inventory_health_by_asin
--                          (was 0048_extend_inventory_health_all_layers.sql)
--
-- The 0020 body, plus the four columns 0048 appended:
--   awd_available_quantity, warehouse_uk_available_quantity,
--   total_available_all_layers, days_on_hand_all_layers.
--
-- Two grain warnings that the view body encodes and the comment repeats:
--   - AWD joins on (marketplace_id, asin), so US AWD stock only lands on US
--     rows. Correct: AWD is a US programme.
--   - The UK 3PL pool joins on asin ALONE. It is one shared pool, so it is
--     repeated on every marketplace row of that ASIN. Summing
--     total_available_all_layers across marketplaces double-counts it.
--
-- Both layers read only the LATEST snapshot_date in their source table, so a
-- stale feed silently keeps reporting an old figure. The freshness budgets
-- live with the consumers: 3 days for AWD, 7 days for the 3PL sheet.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.inventory_health_by_asin AS
WITH velocity AS (
    SELECT
        marketplace_id,
        child_asin                           AS asin,
        SUM(units_ordered)                   AS units_30d,
        (SUM(units_ordered)::numeric / 30.0) AS units_per_day
    FROM brain.sales_traffic_daily
    WHERE metric_date >= CURRENT_DATE - INTERVAL '30 days'
      AND metric_date <  CURRENT_DATE
    GROUP BY marketplace_id, child_asin
),
inv AS (
    SELECT
        snapshot_date,
        marketplace_id,
        asin,
        MIN(product_name)                AS product_name,
        COUNT(*)                         AS fnsku_count,
        SUM(sku_count)                   AS sku_alias_count,
        SUM(afn_fulfillable_quantity)    AS afn_fulfillable_quantity,
        SUM(afn_reserved_quantity)       AS afn_reserved_quantity,
        SUM(afn_unsellable_quantity)     AS afn_unsellable_quantity,
        SUM(afn_inbound_total)           AS afn_inbound_total,
        SUM(afn_total_quantity)          AS afn_total_quantity,
        MAX(ingested_at)                 AS ingested_at
    FROM analytics.fba_inventory_per_fnsku
    WHERE condition = 'NewItem'
      AND asin IS NOT NULL
    GROUP BY snapshot_date, marketplace_id, asin
),
awd AS (
    SELECT
        marketplace_id,
        asin,
        SUM(available_quantity) AS awd_available
    FROM brain.awd_inventory_snapshot
    WHERE asin IS NOT NULL
      AND snapshot_date = (SELECT MAX(snapshot_date) FROM brain.awd_inventory_snapshot)
    GROUP BY marketplace_id, asin
),
wh AS (
    SELECT
        asin,
        SUM(available_quantity) AS warehouse_available
    FROM brain.warehouse_inventory_snapshot
    WHERE asin IS NOT NULL
      AND warehouse_code = 'lemonpath_uk'
      AND snapshot_date = (
          SELECT MAX(snapshot_date)
          FROM brain.warehouse_inventory_snapshot
          WHERE warehouse_code = 'lemonpath_uk'
      )
    GROUP BY asin
)
SELECT
    inv.snapshot_date,
    inv.marketplace_id,
    m.country_code,
    m.country_name,
    inv.asin,
    inv.product_name,
    inv.fnsku_count,
    inv.sku_alias_count,
    inv.afn_fulfillable_quantity,
    inv.afn_reserved_quantity,
    inv.afn_unsellable_quantity,
    inv.afn_inbound_total,
    inv.afn_total_quantity,
    v.units_30d,
    v.units_per_day,
    CASE
        WHEN COALESCE(v.units_per_day, 0) = 0 THEN NULL
        ELSE ROUND((inv.afn_fulfillable_quantity::numeric / v.units_per_day), 1)
    END AS days_on_hand_fulfillable,
    CASE
        WHEN COALESCE(v.units_per_day, 0) = 0 THEN NULL
        ELSE ROUND((inv.afn_total_quantity::numeric / v.units_per_day), 1)
    END AS days_on_hand_total,
    CASE
        WHEN COALESCE(v.units_per_day, 0) = 0 THEN NULL
        ELSE ROUND(((inv.afn_fulfillable_quantity + inv.afn_inbound_total)::numeric / v.units_per_day), 1)
    END AS days_on_hand_with_inbound,
    inv.ingested_at,
    EXTRACT(EPOCH FROM (NOW() - inv.ingested_at)) / 3600.0 AS lake_age_hours,
    COALESCE(awd.awd_available, 0)       AS awd_available_quantity,
    COALESCE(wh.warehouse_available, 0)  AS warehouse_uk_available_quantity,
    (inv.afn_fulfillable_quantity
        + COALESCE(awd.awd_available, 0)
        + COALESCE(wh.warehouse_available, 0)) AS total_available_all_layers,
    CASE
        WHEN COALESCE(v.units_per_day, 0) = 0 THEN NULL
        ELSE ROUND(
            ((inv.afn_fulfillable_quantity
                + COALESCE(awd.awd_available, 0)
                + COALESCE(wh.warehouse_available, 0))::numeric / v.units_per_day), 1)
    END AS days_on_hand_all_layers
FROM inv
LEFT JOIN meta.marketplace m ON m.marketplace_id = inv.marketplace_id
LEFT JOIN velocity v         ON v.marketplace_id = inv.marketplace_id AND v.asin = inv.asin
LEFT JOIN awd                ON awd.marketplace_id = inv.marketplace_id AND awd.asin = inv.asin
LEFT JOIN wh                 ON wh.asin = inv.asin;

COMMENT ON VIEW analytics.inventory_health_by_asin IS
'One row per (snapshot_date, marketplace_id, asin), NewItem only. FBA-only days_on_hand_* columns are unchanged from 0020. Appended (0048): awd_available_quantity (US AWD, joined per marketplace+asin), warehouse_uk_available_quantity (Lemonpath UK 3PL, a SHARED pool shown on every marketplace row of the asin), total_available_all_layers and days_on_hand_all_layers (FBA + AWD + UK 3PL / velocity). Use days_on_hand_all_layers for honest restock decisions; use days_on_hand_fulfillable for the Amazon-only view. Do NOT sum days_on_hand_all_layers across marketplaces of one asin — the UK 3PL pool is counted on each row.';

-- ----------------------------------------------------------------------------
-- The three lost filenames are deliberately NOT inserted into
-- meta.migration_history. On the live database those rows already exist with
-- their real 2026-06-19 timestamps; on a clean apply they should never appear,
-- because the files genuinely do not exist. This file is their replacement.
-- ----------------------------------------------------------------------------
INSERT INTO meta.migration_history (filename)
VALUES ('0060_reconcile_warehouse_awd_ddl.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
