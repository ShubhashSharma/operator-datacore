-- ============================================================================
-- 0082_warehouse_marketplace_scope.sql
-- Stop analytics.inventory_health_by_asin reporting one UK pallet as stock in
-- six countries at once.
--
-- WHAT WAS WRONG (found 2026-08-18, from the weekly command centre)
--   The view's `wh` CTE reads brain.warehouse_inventory_snapshot, which has no
--   marketplace column, and joined it on ASIN ALONE:
--
--       LEFT JOIN wh ON wh.asin = inv.asin
--
--   The view has one row per (marketplace_id, asin), so every unit in the
--   Lemonpath UK 3PL was added to the DE, IT, ES, FR, UK and US row of that
--   ASIN — and then folded into total_available_all_layers and
--   days_on_hand_all_layers.
--
--   0060 documented this ("a SHARED pool shown on every marketplace row") and
--   told readers not to sum across marketplaces. That was the wrong remedy for
--   a column called total_available_ALL_LAYERS: three separate consumers read
--   it as this marketplace's stock, because that is what the name says, and
--   nobody sums anything to be wrong. What it cost, measured on prod today:
--
--     region  FBA real   AWD    UK 3PL added   view said   truth
--     EU       9,401       0        +84,328      93,729     9,401
--     US      13,444   9,652        +30,658      53,754    23,096
--     UK      12,810       0        +32,030      44,840    44,840
--
--   114,986 units of stock that is not where the view says it is. Downstream:
--   EU capital parked read £100,491 against £3,684; the PPC pillar told the
--   operator "473d cover — under-fed" for B0BLZ93P73 in Germany, where German
--   cover is 46.7 days and the other 768 units are in Lincolnshire and cannot
--   be sold to a German customer; and the reorder pillar counted the same
--   30,658 units as US supply AND as UK supply in one build, so it under-raised
--   POs. Advice to spend more and buy less, both from one missing join key.
--
-- WHAT THIS FILE DOES
--   Gives the warehouse a marketplace, in data rather than in a WHERE clause.
--
--   meta.warehouse maps warehouse_code -> the marketplace the stock can serve
--   without an international transfer. lemonpath_uk is in Lincolnshire, so it
--   serves A1F83G8C2ARO7P. The view joins the 3PL through that map on
--   (marketplace_id, asin), exactly as the AWD layer already does.
--
--   A table, not a hard-coded id in the view body, because the failure mode
--   this fixes is a missing marketplace CONCEPT. The second 3PL — a US or an EU
--   one — would reintroduce the bug the moment somebody added a second
--   warehouse_code to a view that only knew about the UK. Now it is an INSERT.
--
--   FAILS CLOSED. A warehouse_code absent from meta.warehouse contributes to no
--   marketplace at all, rather than to every one. Under-counting stock causes an
--   over-order, which costs cash; over-counting causes a stockout and, as above,
--   wrong ad spend. Given one of the two has to happen when the map is
--   incomplete, this is the cheaper direction — and the map has a NOT NULL
--   marketplace_id and a foreign key, so an unmappable warehouse is visible
--   rather than silent.
--
-- WHAT DOES NOT CHANGE
--   Column names, types and order are untouched, so CREATE OR REPLACE VIEW is
--   legal and no dependent object is dropped. The FBA-only columns
--   (afn_*, days_on_hand_fulfillable, days_on_hand_total,
--   days_on_hand_with_inbound) never touched the 3PL and are byte-identical.
--
--   The three dependent views were checked against prod before writing this:
--     analytics.inventory_health_by_brand   sums afn_fulfillable_quantity only
--     analytics.storage_cost_by_asin        afn_fulfillable_quantity + days_on_hand_fulfillable
--     analytics.product_title_canonical     product_name only
--   None reads either changed column, so none changes value.
--
--   warehouse_uk_available_quantity is scoped too. It kept its name (renaming a
--   column is not something CREATE OR REPLACE VIEW can do, and consumers exist),
--   but it now reports on UK rows only instead of repeating on all six. The name
--   was always UK-specific; the value now agrees with it.
--
-- Idempotent: CREATE TABLE IF NOT EXISTS, INSERT ... ON CONFLICT DO NOTHING,
-- CREATE OR REPLACE VIEW. Re-applying against prod is a no-op.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- meta.warehouse — which marketplace a third-party warehouse can serve.
--
-- "Serves" means: stock here can fulfil an order in that marketplace without
-- crossing a customs border. The Lemonpath pallet CAN eventually reach FBA US
-- and FBA EU — the shipment planner models exactly those lanes — but it is not
-- AVAILABLE there, and the difference between "we own it" and "it is where the
-- customer is" is the whole of this migration.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS meta.warehouse (
    warehouse_code  TEXT PRIMARY KEY,
    marketplace_id  TEXT NOT NULL REFERENCES meta.marketplace (marketplace_id),
    country_code    CHAR(2) NOT NULL,
    operator        TEXT,
    note            TEXT
);

COMMENT ON TABLE meta.warehouse IS
'Maps brain.warehouse_inventory_snapshot.warehouse_code to the ONE marketplace its stock can serve without an international transfer. Read by analytics.inventory_health_by_asin to scope the 3PL layer. A warehouse_code missing from this table contributes to no marketplace: fail closed, because over-counting stock reads as cover that is not there.';

INSERT INTO meta.warehouse (warehouse_code, marketplace_id, country_code, operator, note) VALUES
    ('lemonpath_uk', 'A1F83G8C2ARO7P', 'GB', 'Lemonpath',
     'UK 3PL, Lincolnshire. Feeds FBA UK directly and FBA US / FBA EU via the shipment planner lanes, which is why its stock is NOT counted as available in those marketplaces.')
ON CONFLICT (warehouse_code) DO NOTHING;

ALTER TABLE meta.warehouse ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON meta.warehouse;
    CREATE POLICY operator_readwrite_all ON meta.warehouse
      FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
    GRANT SELECT, INSERT, UPDATE ON meta.warehouse TO operator_readwrite;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- analytics.inventory_health_by_asin
--
-- Body reproduced from 0060 verbatim except for the `wh` CTE and its join,
-- which now carry a marketplace_id. Diffing this against 0060 should show
-- exactly those two hunks and nothing else.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.inventory_health_by_asin AS
WITH velocity AS (
    SELECT marketplace_id,
           child_asin AS asin,
           sum(units_ordered)                  AS units_30d,
           sum(units_ordered)::numeric / 30.0  AS units_per_day
    FROM brain.sales_traffic_daily
    WHERE metric_date >= (CURRENT_DATE - '30 days'::interval)
      AND metric_date <  CURRENT_DATE
    GROUP BY marketplace_id, child_asin
), inv AS (
    SELECT snapshot_date,
           marketplace_id,
           asin,
           min(product_name)                AS product_name,
           count(*)                         AS fnsku_count,
           sum(sku_count)                   AS sku_alias_count,
           sum(afn_fulfillable_quantity)    AS afn_fulfillable_quantity,
           sum(afn_reserved_quantity)       AS afn_reserved_quantity,
           sum(afn_unsellable_quantity)     AS afn_unsellable_quantity,
           sum(afn_inbound_total)           AS afn_inbound_total,
           sum(afn_total_quantity)          AS afn_total_quantity,
           max(ingested_at)                 AS ingested_at
    FROM analytics.fba_inventory_per_fnsku
    WHERE condition = 'NewItem'::text AND asin IS NOT NULL
    GROUP BY snapshot_date, marketplace_id, asin
), awd AS (
    SELECT marketplace_id,
           asin,
           sum(available_quantity) AS awd_available
    FROM brain.awd_inventory_snapshot
    WHERE asin IS NOT NULL
      AND snapshot_date = (SELECT max(snapshot_date) FROM brain.awd_inventory_snapshot)
    GROUP BY marketplace_id, asin
), wh AS (
    -- THE FIX. w.marketplace_id comes from meta.warehouse, so this CTE now has
    -- the same grain as `awd` above and joins the same way. An INNER join to the
    -- map is deliberate: an unmapped warehouse_code drops out here rather than
    -- landing on every marketplace, which is the failure this migration exists
    -- to end.
    --
    -- Two things 0060 hard-coded are gone with it. There is no
    -- `warehouse_code = 'lemonpath_uk'` filter — the map decides which
    -- warehouses count, so a second 3PL is an INSERT rather than a view edit —
    -- and "latest snapshot" is now resolved PER warehouse_code. Under the old
    -- global max(), the day a second warehouse first reported would have
    -- silently zeroed Lemonpath, because its own newest count would no longer
    -- be the newest row in the table.
    SELECT w.marketplace_id,
           s.asin,
           sum(s.available_quantity) AS warehouse_available
    FROM brain.warehouse_inventory_snapshot s
    JOIN meta.warehouse w ON w.warehouse_code = s.warehouse_code
    JOIN (
        SELECT warehouse_code, max(snapshot_date) AS snapshot_date
        FROM brain.warehouse_inventory_snapshot
        GROUP BY warehouse_code
    ) latest ON latest.warehouse_code = s.warehouse_code
            AND latest.snapshot_date  = s.snapshot_date
    WHERE s.asin IS NOT NULL
    GROUP BY w.marketplace_id, s.asin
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
       CASE WHEN COALESCE(v.units_per_day, 0::numeric) = 0::numeric THEN NULL::numeric
            ELSE round(inv.afn_fulfillable_quantity::numeric / v.units_per_day, 1)
       END AS days_on_hand_fulfillable,
       CASE WHEN COALESCE(v.units_per_day, 0::numeric) = 0::numeric THEN NULL::numeric
            ELSE round(inv.afn_total_quantity::numeric / v.units_per_day, 1)
       END AS days_on_hand_total,
       CASE WHEN COALESCE(v.units_per_day, 0::numeric) = 0::numeric THEN NULL::numeric
            ELSE round((inv.afn_fulfillable_quantity + inv.afn_inbound_total)::numeric / v.units_per_day, 1)
       END AS days_on_hand_with_inbound,
       inv.ingested_at,
       EXTRACT(epoch FROM now() - inv.ingested_at) / 3600.0 AS lake_age_hours,
       COALESCE(awd.awd_available, 0::bigint) AS awd_available_quantity,
       COALESCE(wh.warehouse_available, 0::bigint) AS warehouse_uk_available_quantity,
       inv.afn_fulfillable_quantity
         + COALESCE(awd.awd_available, 0::bigint)
         + COALESCE(wh.warehouse_available, 0::bigint) AS total_available_all_layers,
       CASE WHEN COALESCE(v.units_per_day, 0::numeric) = 0::numeric THEN NULL::numeric
            ELSE round((inv.afn_fulfillable_quantity
                        + COALESCE(awd.awd_available, 0::bigint)
                        + COALESCE(wh.warehouse_available, 0::bigint))::numeric / v.units_per_day, 1)
       END AS days_on_hand_all_layers
FROM inv
LEFT JOIN meta.marketplace m ON m.marketplace_id = inv.marketplace_id
LEFT JOIN velocity v         ON v.marketplace_id = inv.marketplace_id AND v.asin = inv.asin
LEFT JOIN awd                ON awd.marketplace_id = inv.marketplace_id AND awd.asin = inv.asin
LEFT JOIN wh                 ON wh.marketplace_id = inv.marketplace_id AND wh.asin = inv.asin;

COMMENT ON VIEW analytics.inventory_health_by_asin IS
'One row per (snapshot_date, marketplace_id, asin), NewItem only. Every stock column is scoped to ITS OWN marketplace: afn_* from FBA, awd_available_quantity from the US AWD programme, warehouse_uk_available_quantity from the 3PL mapped to that marketplace by meta.warehouse. total_available_all_layers and days_on_hand_all_layers are the sum of those three over velocity. Summing across the marketplaces of one ASIN is now correct arithmetic — it was not before 0082, when the UK 3PL pool was repeated on all six rows. Use days_on_hand_all_layers for restock decisions and days_on_hand_fulfillable for the Amazon-only view. NOTE both extra layers read only the LATEST snapshot_date in their source, so a stale feed keeps reporting an old figure; freshness budgets live with the consumers (3 days AWD, 7 days 3PL).';

INSERT INTO meta.migration_history (filename)
VALUES ('0082_warehouse_marketplace_scope.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
