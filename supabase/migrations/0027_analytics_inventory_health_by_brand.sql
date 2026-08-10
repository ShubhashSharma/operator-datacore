-- ============================================================================
-- 0027_analytics_inventory_health_by_brand.sql
-- AS-APPLIED RECONSTRUCTION (2026-08-10). Applied to prod 2026-06-02 per
-- meta.migration_history, then deleted from the repo. Found by the full
-- prod-vs-repo reconciliation during the platform-hardening review: it is a
-- ninth missing migration, outside the 0043-0050 band handled earlier.
--
-- Regenerated from the live prod catalog. The view reads only
-- analytics.inventory_health_by_asin and brain.sku_master, both of which
-- exist by this point in the chain, so it rebuilds correctly from clean.
-- Idempotent; prod skips it via migration_history (same filename).
-- ============================================================================

BEGIN;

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

INSERT INTO meta.migration_history (filename) VALUES ('0027_analytics_inventory_health_by_brand.sql') ON CONFLICT (filename) DO NOTHING;

COMMIT;
