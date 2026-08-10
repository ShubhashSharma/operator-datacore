-- ============================================================================
-- 0048_extend_inventory_health_all_layers.sql
-- AS-APPLIED RECONSTRUCTION (2026-08-10). The original migration file was
-- applied to prod (meta.migration_history) and later deleted from the repo.
-- Regenerated from the live prod catalog so a fresh database build reaches
-- prod's actual state. Content = inventory-health views extended with all-layers columns (AWD + warehouse): analytics.inventory_health, analytics.inventory_health_by_asin, analytics.inventory_health_by_brand as live in prod.
-- Idempotent; prod skips it via migration_history (same filename).
-- ============================================================================

BEGIN;

CREATE OR REPLACE VIEW analytics.inventory_health AS
 WITH velocity AS (
         SELECT sales_traffic_daily.marketplace_id,
            sales_traffic_daily.child_asin AS asin,
            sum(sales_traffic_daily.units_ordered) AS units_30d,
            sum(sales_traffic_daily.units_ordered)::numeric / 30.0 AS units_per_day
           FROM brain.sales_traffic_daily
          WHERE sales_traffic_daily.metric_date >= (CURRENT_DATE - '30 days'::interval) AND sales_traffic_daily.metric_date < CURRENT_DATE
          GROUP BY sales_traffic_daily.marketplace_id, sales_traffic_daily.child_asin
        )
 SELECT inv.snapshot_date,
    inv.marketplace_id,
    m.country_code,
    m.country_name,
    inv.canonical_sku AS sku,
    inv.sku_count,
    inv.all_skus,
    inv.fnsku,
    inv.asin,
    inv.product_name,
    inv.condition,
    inv.afn_fulfillable_quantity,
    inv.afn_reserved_quantity,
    inv.afn_unsellable_quantity,
    inv.afn_inbound_total,
    inv.afn_total_quantity,
    v.units_30d,
    v.units_per_day,
    inv.ingested_at,
    EXTRACT(epoch FROM now() - inv.ingested_at) / 3600.0 AS lake_age_hours
   FROM analytics.fba_inventory_per_fnsku inv
     LEFT JOIN meta.marketplace m ON m.marketplace_id = inv.marketplace_id
     LEFT JOIN velocity v ON v.marketplace_id = inv.marketplace_id AND v.asin = inv.asin;

CREATE OR REPLACE VIEW analytics.inventory_health_by_asin AS
 WITH velocity AS (
         SELECT sales_traffic_daily.marketplace_id,
            sales_traffic_daily.child_asin AS asin,
            sum(sales_traffic_daily.units_ordered) AS units_30d,
            sum(sales_traffic_daily.units_ordered)::numeric / 30.0 AS units_per_day
           FROM brain.sales_traffic_daily
          WHERE sales_traffic_daily.metric_date >= (CURRENT_DATE - '30 days'::interval) AND sales_traffic_daily.metric_date < CURRENT_DATE
          GROUP BY sales_traffic_daily.marketplace_id, sales_traffic_daily.child_asin
        ), inv AS (
         SELECT fba_inventory_per_fnsku.snapshot_date,
            fba_inventory_per_fnsku.marketplace_id,
            fba_inventory_per_fnsku.asin,
            min(fba_inventory_per_fnsku.product_name) AS product_name,
            count(*) AS fnsku_count,
            sum(fba_inventory_per_fnsku.sku_count) AS sku_alias_count,
            sum(fba_inventory_per_fnsku.afn_fulfillable_quantity) AS afn_fulfillable_quantity,
            sum(fba_inventory_per_fnsku.afn_reserved_quantity) AS afn_reserved_quantity,
            sum(fba_inventory_per_fnsku.afn_unsellable_quantity) AS afn_unsellable_quantity,
            sum(fba_inventory_per_fnsku.afn_inbound_total) AS afn_inbound_total,
            sum(fba_inventory_per_fnsku.afn_total_quantity) AS afn_total_quantity,
            max(fba_inventory_per_fnsku.ingested_at) AS ingested_at
           FROM analytics.fba_inventory_per_fnsku
          WHERE fba_inventory_per_fnsku.condition = 'NewItem'::text AND fba_inventory_per_fnsku.asin IS NOT NULL
          GROUP BY fba_inventory_per_fnsku.snapshot_date, fba_inventory_per_fnsku.marketplace_id, fba_inventory_per_fnsku.asin
        ), awd AS (
         SELECT awd_inventory_snapshot.marketplace_id,
            awd_inventory_snapshot.asin,
            sum(awd_inventory_snapshot.available_quantity) AS awd_available
           FROM brain.awd_inventory_snapshot
          WHERE awd_inventory_snapshot.asin IS NOT NULL AND awd_inventory_snapshot.snapshot_date = (( SELECT max(awd_inventory_snapshot_1.snapshot_date) AS max
                   FROM brain.awd_inventory_snapshot awd_inventory_snapshot_1))
          GROUP BY awd_inventory_snapshot.marketplace_id, awd_inventory_snapshot.asin
        ), wh AS (
         SELECT warehouse_inventory_snapshot.asin,
            sum(warehouse_inventory_snapshot.available_quantity) AS warehouse_available
           FROM brain.warehouse_inventory_snapshot
          WHERE warehouse_inventory_snapshot.asin IS NOT NULL AND warehouse_inventory_snapshot.warehouse_code = 'lemonpath_uk'::text AND warehouse_inventory_snapshot.snapshot_date = (( SELECT max(warehouse_inventory_snapshot_1.snapshot_date) AS max
                   FROM brain.warehouse_inventory_snapshot warehouse_inventory_snapshot_1
                  WHERE warehouse_inventory_snapshot_1.warehouse_code = 'lemonpath_uk'::text))
          GROUP BY warehouse_inventory_snapshot.asin
        )
 SELECT inv.snapshot_date,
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
            WHEN COALESCE(v.units_per_day, 0::numeric) = 0::numeric THEN NULL::numeric
            ELSE round(inv.afn_fulfillable_quantity::numeric / v.units_per_day, 1)
        END AS days_on_hand_fulfillable,
        CASE
            WHEN COALESCE(v.units_per_day, 0::numeric) = 0::numeric THEN NULL::numeric
            ELSE round(inv.afn_total_quantity::numeric / v.units_per_day, 1)
        END AS days_on_hand_total,
        CASE
            WHEN COALESCE(v.units_per_day, 0::numeric) = 0::numeric THEN NULL::numeric
            ELSE round((inv.afn_fulfillable_quantity + inv.afn_inbound_total)::numeric / v.units_per_day, 1)
        END AS days_on_hand_with_inbound,
    inv.ingested_at,
    EXTRACT(epoch FROM now() - inv.ingested_at) / 3600.0 AS lake_age_hours,
    COALESCE(awd.awd_available, 0::bigint) AS awd_available_quantity,
    COALESCE(wh.warehouse_available, 0::bigint) AS warehouse_uk_available_quantity,
    inv.afn_fulfillable_quantity + COALESCE(awd.awd_available, 0::bigint) + COALESCE(wh.warehouse_available, 0::bigint) AS total_available_all_layers,
        CASE
            WHEN COALESCE(v.units_per_day, 0::numeric) = 0::numeric THEN NULL::numeric
            ELSE round((inv.afn_fulfillable_quantity + COALESCE(awd.awd_available, 0::bigint) + COALESCE(wh.warehouse_available, 0::bigint))::numeric / v.units_per_day, 1)
        END AS days_on_hand_all_layers
   FROM inv
     LEFT JOIN meta.marketplace m ON m.marketplace_id = inv.marketplace_id
     LEFT JOIN velocity v ON v.marketplace_id = inv.marketplace_id AND v.asin = inv.asin
     LEFT JOIN awd ON awd.marketplace_id = inv.marketplace_id AND awd.asin = inv.asin
     LEFT JOIN wh ON wh.asin = inv.asin;

CREATE OR REPLACE VIEW analytics.inventory_health_by_brand AS
 SELECT ih.marketplace_id,
    ih.country_code,
    COALESCE(sm.brand, 'unknown'::text) AS brand,
    COALESCE(sm.status, 'unknown'::text) AS status,
    count(DISTINCT ih.asin) AS asins,
    sum(ih.afn_fulfillable_quantity) AS fulfillable_units,
    sum(ih.afn_reserved_quantity) AS reserved_units,
    sum(ih.afn_inbound_total) AS inbound_units,
    sum(ih.units_30d) AS units_30d,
        CASE
            WHEN sum(ih.units_30d) > 0::numeric THEN round(sum(ih.afn_fulfillable_quantity) / (sum(ih.units_30d) / 30.0), 1)
            ELSE NULL::numeric
        END AS days_cover_at_30d_rate,
    max(ih.lake_age_hours) AS lake_age_hours,
    max(ih.snapshot_date) AS snapshot_date
   FROM analytics.inventory_health_by_asin ih
     LEFT JOIN ( SELECT sku_master.asin,
            max(sku_master.brand) AS brand,
            max(sku_master.status) AS status
           FROM brain.sku_master
          WHERE sku_master.asin IS NOT NULL
          GROUP BY sku_master.asin) sm USING (asin)
  GROUP BY ih.marketplace_id, ih.country_code, (COALESCE(sm.brand, 'unknown'::text)), (COALESCE(sm.status, 'unknown'::text));


INSERT INTO meta.migration_history (filename) VALUES ('0048_extend_inventory_health_all_layers.sql') ON CONFLICT (filename) DO NOTHING;

COMMIT;
