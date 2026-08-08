-- ============================================================================
-- 0061_fba_inbound_shipments.sql
-- FBA inbound shipments with destinations and ETAs, plus the committed-supply
-- view the weekly restock planner reads.
--
-- Why (2026-08-08): analytics.inventory_health_by_asin.afn_inbound_total says
-- how MANY units are inbound for an ASIN, and nothing else. It cannot say
-- which shipment they are in, which region they are heading to, or when they
-- land. The planner therefore has no way to avoid re-proposing units that are
-- already on a truck, and no way to tell a UK shipment from a US one when the
-- same ASIN sells in both. On the 2026-08-07 snapshot that blind spot covered
-- 3,740 units across 421 ASIN rows, 3,672 of them heading to the US.
--
-- Two tables and one view:
--
--   brain.fba_inbound_shipments        one row per FBA shipment
--   brain.fba_inbound_shipment_items   one row per (shipment, seller SKU)
--   analytics.inbound_supply_by_asin   (destination_region, asin) -> open units
--
-- Source: SP-API Fulfillment Inbound v0 getShipments + getShipmentItems,
-- with created dates and delivery windows recovered from the newer
-- v2024-03-20 getShipment. v0 is the spine because it is the only one of the
-- two that returns QuantityReceived, without which "still owed" cannot be
-- computed, and because the v2024-03-20 shipment LIST endpoint answers 403 for
-- every inbound plan on this account (the plans were built in Seller Central,
-- not by this application). Populated by `npm run ingest-inbound-shipments`.
--
-- destination_region carries the planner''s own vocabulary, UK / US / EU, not
-- Amazon''s fulfilment-centre codes. EU is a single pooled region covering
-- DE / FR / IT / ES, matching the pooling already used by
-- analytics.inventory_health_by_asin. The fulfilment-centre-to-region mapping
-- lives in one place in code, FC_PREFIX_REGION in src/lib/sp-api/inbound.ts.
--
-- The view resolves seller SKU to ASIN through analytics.product_cost_crosswalk
-- rather than brain.sku_master.seller_sku, because that column is NULL on all
-- 293 sku_master rows and joining on it would match nothing. sku_master is
-- still joined, on asin, for the brand label. See the view comment.
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- Shipments
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS brain.fba_inbound_shipments (
    shipment_id        TEXT        PRIMARY KEY,
    destination_region TEXT,
    destination_fc     TEXT,
    sp_api_region      TEXT,
    status             TEXT        NOT NULL,
    shipment_name      TEXT,
    created_date       DATE,
    expected_arrival   DATE,
    last_updated       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ingested_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT fba_inbound_shipments_destination_region_check
        CHECK (destination_region IS NULL OR destination_region IN ('UK', 'US', 'EU'))
);

CREATE INDEX IF NOT EXISTS idx_fba_inbound_shipments_region_status
    ON brain.fba_inbound_shipments (destination_region, status);
CREATE INDEX IF NOT EXISTS idx_fba_inbound_shipments_last_updated
    ON brain.fba_inbound_shipments (last_updated DESC);

COMMENT ON TABLE brain.fba_inbound_shipments IS
'One row per FBA inbound shipment, from SP-API Fulfillment Inbound v0 getShipments. The lake''s answer to "which shipment, to where, arriving when" - afn_inbound_total in analytics.inventory_health_by_asin only answers "how many". Refreshed by `npm run ingest-inbound-shipments`; freshness budget 3 days (see meta.sync_freshness, object fba_inbound_shipments). Only shipments seen in an open status are inserted; a shipment that later closes is updated in place rather than deleted, so the row is a history of what happened to it.';

COMMENT ON COLUMN brain.fba_inbound_shipments.shipment_id IS
'Amazon''s FBA shipment identifier, for example FBA15M437CHW. Same string as shipmentConfirmationId in the v2024-03-20 API, which is how the two APIs are joined during ingest.';
COMMENT ON COLUMN brain.fba_inbound_shipments.destination_region IS
'Planner region: UK, US or EU, where EU is the pooled DE/FR/IT/ES region. Derived from destination_fc by FC_PREFIX_REGION in src/lib/sp-api/inbound.ts. NULL means the fulfilment centre code was not recognised; the ingest logs a warning naming the code, and the committed-supply view excludes those units rather than filing them under a guessed region.';
COMMENT ON COLUMN brain.fba_inbound_shipments.destination_fc IS
'Amazon fulfilment-centre code the shipment is bound for, for example LBA4 or PHX3. Kept so an unrecognised code can be diagnosed and added to the mapping.';
COMMENT ON COLUMN brain.fba_inbound_shipments.sp_api_region IS
'SP-API regional endpoint the shipment was read from: na, eu or fe. Used by the ingest to scope its re-check of shipments that have left the open set, so a run against one region cannot close another region''s shipments.';
COMMENT ON COLUMN brain.fba_inbound_shipments.status IS
'Amazon shipment status, upper case. Open: WORKING, READY_TO_SHIP, SHIPPED, IN_TRANSIT, DELIVERED, CHECKED_IN, RECEIVING. Finished: CLOSED, CANCELLED, DELETED, ERROR. READY_TO_SHIP and RECEIVING count as open because the FBA inventory snapshot counts them in afn_inbound_total, and dropping them would put the committed-supply view permanently below it.';
COMMENT ON COLUMN brain.fba_inbound_shipments.shipment_name IS
'The shipment name as shown in Seller Central. Sellers rename these freely, so it is a label for humans and never parsed for dates.';
COMMENT ON COLUMN brain.fba_inbound_shipments.created_date IS
'Date the inbound plan behind this shipment was created, from the v2024-03-20 API. NULL when the shipment predates that API or its plan could not be read. Never overwritten once set, since the creation date cannot change.';
COMMENT ON COLUMN brain.fba_inbound_shipments.expected_arrival IS
'End of Amazon''s selected delivery window for the shipment, from the v2024-03-20 API, falling back to the ready-to-ship window end and then to v0''s ConfirmedNeedByDate. NULL is common and expected: small-parcel shipments frequently carry no delivery window at all. Treat NULL as "no ETA published", not as "arriving now".';
COMMENT ON COLUMN brain.fba_inbound_shipments.last_updated IS
'When this row was last written by the ingest. The dashboard''s freshness row reads MAX(last_updated) from this table.';
COMMENT ON COLUMN brain.fba_inbound_shipments.ingested_at IS
'Same clock as last_updated, kept for consistency with the other brain tables.';

-- ---------------------------------------------------------------------------
-- Shipment items
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS brain.fba_inbound_shipment_items (
    shipment_id  TEXT        NOT NULL
        REFERENCES brain.fba_inbound_shipments (shipment_id) ON DELETE CASCADE,
    sku          TEXT        NOT NULL,
    fnsku        TEXT,
    qty_shipped  INTEGER     NOT NULL DEFAULT 0,
    qty_received INTEGER     NOT NULL DEFAULT 0,
    ingested_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    PRIMARY KEY (shipment_id, sku)
);

CREATE INDEX IF NOT EXISTS idx_fba_inbound_shipment_items_sku
    ON brain.fba_inbound_shipment_items (sku);

COMMENT ON TABLE brain.fba_inbound_shipment_items IS
'Line items of an FBA inbound shipment, from SP-API v0 getShipmentItems. The only source in either inbound API that reports received quantity alongside shipped quantity, which is what makes "units still owed" computable. Verified against the lake on 2026-08-08: shipment FBA15LXXJP0H showed 56 shipped and 48 received on one SKU, and the FBA inventory snapshot showed exactly 8 units still inbound for it.';

COMMENT ON COLUMN brain.fba_inbound_shipment_items.shipment_id IS
'Owning shipment. Cascades on delete so items can never outlive their shipment.';
COMMENT ON COLUMN brain.fba_inbound_shipment_items.sku IS
'Seller SKU as declared on the shipment. Resolved to an ASIN through analytics.product_cost_crosswalk by analytics.inbound_supply_by_asin.';
COMMENT ON COLUMN brain.fba_inbound_shipment_items.fnsku IS
'Amazon''s fulfilment network SKU for the item. For unlabelled and transparency items this is the ASIN itself, which the committed-supply view uses as a fallback when the seller SKU cannot be resolved.';
COMMENT ON COLUMN brain.fba_inbound_shipment_items.qty_shipped IS
'Units declared on the shipment.';
COMMENT ON COLUMN brain.fba_inbound_shipment_items.qty_received IS
'Units Amazon has checked in so far. Can exceed qty_shipped when a fulfilment centre miscounts in the seller''s favour, which is why the open-units arithmetic is floored at zero.';
COMMENT ON COLUMN brain.fba_inbound_shipment_items.ingested_at IS
'When this line was last written by the ingest.';

-- ---------------------------------------------------------------------------
-- RLS, mirroring the 0026 lockdown pattern for new tables. service_role has
-- BYPASSRLS (ingest and migrations); the analytics view reads via owner
-- privileges. Guarded on the role existing so a fresh setup can still apply.
-- ---------------------------------------------------------------------------

ALTER TABLE brain.fba_inbound_shipments      ENABLE ROW LEVEL SECURITY;
ALTER TABLE brain.fba_inbound_shipment_items ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  t TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'operator_readwrite') THEN
    FOREACH t IN ARRAY ARRAY['fba_inbound_shipments', 'fba_inbound_shipment_items'] LOOP
      EXECUTE format('DROP POLICY IF EXISTS operator_readwrite_all ON brain.%I', t);
      EXECUTE format(
        'CREATE POLICY operator_readwrite_all ON brain.%I '
        'FOR ALL TO operator_readwrite USING (true) WITH CHECK (true)',
        t
      );
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON brain.%I TO operator_readwrite', t);
    END LOOP;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Committed supply per (destination_region, asin)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE VIEW analytics.inbound_supply_by_asin AS
WITH sku_asin AS (
    -- Seller SKU to ASIN. brain.sku_master.seller_sku is NULL on all 293 rows,
    -- so joining on it resolves nothing; the crosswalk carries the real SKU
    -- aliases per (marketplace, ASIN) from the FBA inventory snapshot. Checked
    -- 2026-08-08: 606 distinct seller SKUs, none of them mapping to more than
    -- one ASIN, so the GROUP BY cannot fan a shipment line out.
    SELECT seller_sku,
           MIN(asin) AS asin
      FROM analytics.product_cost_crosswalk
     WHERE seller_sku IS NOT NULL
       AND asin IS NOT NULL
     GROUP BY seller_sku
),
asin_brand AS (
    -- One brand per ASIN. brain.sku_master is not unique on asin (B0G1YTCKK7
    -- has two rows as of 2026-08-08), so joining it raw would duplicate that
    -- ASIN''s shipment lines and double its open units.
    SELECT asin,
           MIN(brand) AS brand
      FROM brain.sku_master
     WHERE asin IS NOT NULL
     GROUP BY asin
),
open_lines AS (
    SELECT s.destination_region,
           s.shipment_id,
           s.expected_arrival,
           i.sku,
           i.fnsku,
           GREATEST(i.qty_shipped - COALESCE(i.qty_received, 0), 0) AS open_units
      FROM brain.fba_inbound_shipment_items i
      JOIN brain.fba_inbound_shipments s USING (shipment_id)
     WHERE s.status IN ('WORKING', 'READY_TO_SHIP', 'SHIPPED', 'IN_TRANSIT',
                        'DELIVERED', 'CHECKED_IN', 'RECEIVING')
       AND s.destination_region IS NOT NULL
),
resolved AS (
    SELECT ol.destination_region,
           COALESCE(
               sa.asin,
               -- Unlabelled and transparency items carry the ASIN as their
               -- fulfilment network SKU, so it is a safe second attempt.
               CASE WHEN ol.fnsku ~ '^B0[A-Z0-9]{8}$' THEN ol.fnsku END
           ) AS asin,
           ol.shipment_id,
           ol.expected_arrival,
           ol.sku,
           ol.open_units
      FROM open_lines ol
      LEFT JOIN sku_asin sa ON sa.seller_sku = ol.sku
     WHERE ol.open_units > 0
)
SELECT r.destination_region,
       r.asin,
       sm.brand,
       SUM(r.open_units)::BIGINT              AS open_inbound_units,
       COUNT(DISTINCT r.shipment_id)::INT     AS shipment_count,
       COUNT(DISTINCT r.sku)::INT             AS sku_count,
       MIN(r.expected_arrival)                AS next_expected_arrival,
       MAX(r.expected_arrival)                AS last_expected_arrival,
       ARRAY_AGG(DISTINCT r.shipment_id ORDER BY r.shipment_id) AS shipment_ids
  FROM resolved r
  LEFT JOIN asin_brand sm ON sm.asin = r.asin
 GROUP BY r.destination_region, r.asin, sm.brand;

COMMENT ON VIEW analytics.inbound_supply_by_asin IS
'Committed inbound supply per (destination_region, asin): units already on a truck, so the restock planner does not propose them a second time. Open units are qty_shipped minus qty_received floored at zero, counted only for shipments whose status is one of WORKING, READY_TO_SHIP, SHIPPED, IN_TRANSIT, DELIVERED, CHECKED_IN, RECEIVING - never CLOSED, CANCELLED, DELETED or ERROR. Seller SKU resolves to ASIN through analytics.product_cost_crosswalk, not through brain.sku_master.seller_sku, which is NULL on every row and would match nothing; the fulfilment network SKU is a fallback for unlabelled items, which carry the ASIN there. brain.sku_master is joined on asin for the brand label only. Rows with a NULL asin are real open units whose SKU could not be resolved: they are kept deliberately so the total still reconciles with afn_inbound_total, and a planner keyed on asin ignores them. Total open units here should sit within 5 percent of SUM(afn_inbound_total) in analytics.inventory_health_by_asin for the same regions.';

COMMENT ON COLUMN analytics.inbound_supply_by_asin.destination_region IS
'UK, US or EU. EU is the pooled DE/FR/IT/ES region, matching analytics.inventory_health_by_asin and src/lib/pillars/inventory.ts in the command-center app.';
COMMENT ON COLUMN analytics.inbound_supply_by_asin.asin IS
'ASIN the inbound units belong to. NULL when the seller SKU on the shipment could not be resolved to one; the units are still counted so the total reconciles.';
COMMENT ON COLUMN analytics.inbound_supply_by_asin.brand IS
'Brand from brain.sku_master, joined on asin. NULL for ASINs not yet in the master.';
COMMENT ON COLUMN analytics.inbound_supply_by_asin.open_inbound_units IS
'Units shipped but not yet received, across every open shipment heading to this region. This is the number the planner subtracts from a proposed reorder.';
COMMENT ON COLUMN analytics.inbound_supply_by_asin.shipment_count IS
'How many distinct open shipments carry this ASIN into this region.';
COMMENT ON COLUMN analytics.inbound_supply_by_asin.sku_count IS
'How many distinct seller SKUs of this ASIN are on those shipments.';
COMMENT ON COLUMN analytics.inbound_supply_by_asin.next_expected_arrival IS
'Earliest published delivery-window end across the open shipments. NULL when none of them publishes a window, which is common for small-parcel shipments.';
COMMENT ON COLUMN analytics.inbound_supply_by_asin.last_expected_arrival IS
'Latest published delivery-window end across the open shipments, so a planner can see the spread rather than only the front of it.';
COMMENT ON COLUMN analytics.inbound_supply_by_asin.shipment_ids IS
'The open shipment identifiers behind the number, so a human can look any of them up in Seller Central.';

-- ---------------------------------------------------------------------------
-- Opt the new ingest object into the freshness dead-man''s switch at 3 days.
-- Body verbatim from 0055 apart from the one added CASE branch; every column
-- is unchanged so analytics.freshness_gate (0052) keeps working.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE VIEW meta.sync_freshness AS
WITH per_object AS (
  SELECT
    object,
    source,
    MAX(finished_at) FILTER (WHERE status = 'success')              AS last_success_at,
    MAX(started_at)                                                  AS last_run_started_at,
    (ARRAY_AGG(status ORDER BY started_at DESC NULLS LAST))[1]      AS last_run_status,
    COUNT(*) FILTER (
      WHERE status = 'failed' AND started_at > NOW() - INTERVAL '24 hours'
    )                                                                AS failures_last_24h,
    COUNT(*) FILTER (
      WHERE status = 'success' AND started_at > NOW() - INTERVAL '7 days'
    )                                                                AS successes_last_7d
  FROM meta.sync_run
  WHERE object IS NOT NULL
  GROUP BY object, source
)
SELECT
  object,
  source,
  last_success_at,
  last_run_started_at,
  last_run_status,
  failures_last_24h,
  successes_last_7d,
  -- Per-object expected cadence in hours. Used by verify-sync-freshness CLI
  -- to decide whether an object is stale enough to fire the alert.
  CASE object
    WHEN 'orders_report'                       THEN 25      -- daily + small safety
    WHEN 'sales_traffic_report'                THEN 25
    WHEN 'financial_events'                    THEN 25
    WHEN 'settlement_report'                   THEN 25
    WHEN 'fba_inventory_snapshot'              THEN 8 * 24  -- weekly
    WHEN 'fba_storage_fees'                    THEN 35 * 24 -- monthly (early/mid month)
    WHEN 'fba_returns'                         THEN 8 * 24  -- weekly
    WHEN 'fba_item_dimensions'                 THEN 35 * 24 -- monthly
    WHEN 'restock_engine'                      THEN 8 * 24  -- weekly
    WHEN 'master_import'                       THEN NULL    -- operator-driven, ignore
    WHEN 'purchase_orders'                     THEN NULL    -- operator-driven, ignore
    WHEN 'search_query_performance_report'     THEN 8 * 24  -- weekly (sqp-sync.yml: WEEK Wed, MONTH 8th)
    WHEN 'fba_inbound_shipments'               THEN 3 * 24  -- 3-day budget (0061)
    ELSE NULL                                               -- unknown = not alerted
  END AS expected_max_hours_since_success,
  ROUND(
    EXTRACT(EPOCH FROM (NOW() - last_success_at)) / 3600.0,
    1
  ) AS hours_since_last_success
FROM per_object
ORDER BY object, source;

COMMENT ON VIEW meta.sync_freshness IS
  'Dead-man''s-switch view: one row per (object, source) showing latest activity + a per-object cadence expectation. The verify-sync-freshness CLI fails CI when any object''s hours_since_last_success exceeds expected_max_hours_since_success. Per-object cadences are intentionally inline in the CASE so a new ingest object explicitly opts in to alerting; silent is better than false-positive. search_query_performance_report opted in at 8d (weekly) in migration 0055 once sqp-sync.yml began pulling on a schedule. fba_inbound_shipments opted in at 3d in migration 0061: a stale inbound table makes the restock planner re-propose units already on a truck.';

INSERT INTO meta.migration_history (filename)
VALUES ('0061_fba_inbound_shipments.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
