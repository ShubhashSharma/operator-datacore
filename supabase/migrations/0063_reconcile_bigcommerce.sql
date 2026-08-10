-- ============================================================================
-- 0063_reconcile_bigcommerce.sql
-- AS-APPLIED RECONSTRUCTION (2026-08-10) of the BigCommerce integration, which
-- exists in production but which no migration creates.
--
-- Found by the migration-integrity CI job: a clean apply of
-- supabase/migrations/ reproduced none of it. This is the third workstream
-- discovered to have built schema directly against the live database (after
-- the AWD / 3PL warehouse tables and the cashflow / procurement model), which
-- is why the job now guards every push.
--
-- Idempotent, so applying to production is a no-op for structure. RLS is
-- enabled with the standard operator_readwrite policy: these tables were
-- created after the 0026 lockdown loop, so they never had it.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS raw.bigcommerce_payload (
    raw_id bigserial,
    connection_id uuid NOT NULL,
    sync_run_id uuid,
    store_hash text NOT NULL,
    endpoint text NOT NULL,
    request_params jsonb,
    payload jsonb NOT NULL,
    payload_rows integer,
    fetched_at timestamp with time zone DEFAULT now() NOT NULL,
    parsed_at timestamp with time zone,
    parse_error text,
    PRIMARY KEY (raw_id)
);
CREATE INDEX IF NOT EXISTS idx_raw_bc_payload_endpoint_fetched ON raw.bigcommerce_payload USING btree (endpoint, fetched_at DESC);
CREATE INDEX IF NOT EXISTS idx_raw_bc_payload_unparsed ON raw.bigcommerce_payload USING btree (endpoint, fetched_at) WHERE (parsed_at IS NULL);
ALTER TABLE raw.bigcommerce_payload ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON raw.bigcommerce_payload;
    CREATE POLICY operator_readwrite_all ON raw.bigcommerce_payload FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;

CREATE TABLE IF NOT EXISTS brain.bigcommerce_orders (
    store_hash text NOT NULL,
    order_id bigint NOT NULL,
    channel_id bigint,
    date_created timestamp with time zone NOT NULL,
    date_modified timestamp with time zone,
    date_shipped timestamp with time zone,
    status_id integer NOT NULL,
    status text,
    subtotal_ex_tax numeric(18,4),
    subtotal_inc_tax numeric(18,4),
    shipping_cost_ex_tax numeric(18,4),
    shipping_cost_inc_tax numeric(18,4),
    handling_cost_ex_tax numeric(18,4),
    wrapping_cost_ex_tax numeric(18,4),
    total_ex_tax numeric(18,4),
    total_inc_tax numeric(18,4),
    total_tax numeric(18,4),
    discount_amount numeric(18,4),
    coupon_discount numeric(18,4),
    gift_certificate_amount numeric(18,4),
    store_credit_amount numeric(18,4),
    refunded_amount numeric(18,4),
    items_total integer,
    items_shipped integer,
    currency_code character NOT NULL,
    default_currency_code character,
    currency_exchange_rate numeric(20,10),
    is_tax_inclusive_pricing boolean,
    payment_method text,
    payment_status text,
    order_source text,
    external_source text,
    geoip_country_iso2 character,
    billing_country_iso2 character,
    billing_city text,
    customer_id bigint,
    is_deleted boolean DEFAULT false NOT NULL,
    raw_id bigint,
    ingested_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (store_hash, order_id)
);
CREATE INDEX IF NOT EXISTS idx_bc_orders_created ON brain.bigcommerce_orders USING btree (date_created DESC);
CREATE INDEX IF NOT EXISTS idx_bc_orders_modified ON brain.bigcommerce_orders USING btree (date_modified DESC);
CREATE INDEX IF NOT EXISTS idx_bc_orders_channel_created ON brain.bigcommerce_orders USING btree (channel_id, date_created DESC);
ALTER TABLE brain.bigcommerce_orders ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.bigcommerce_orders;
    CREATE POLICY operator_readwrite_all ON brain.bigcommerce_orders FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;

CREATE TABLE IF NOT EXISTS brain.bigcommerce_order_products (
    store_hash text NOT NULL,
    order_id bigint NOT NULL,
    order_product_id bigint NOT NULL,
    product_id bigint,
    variant_id bigint,
    sku text,
    upc text,
    name text,
    brand_name text,
    product_type text,
    quantity integer NOT NULL,
    quantity_refunded integer,
    quantity_shipped integer,
    base_price numeric(18,4),
    price_ex_tax numeric(18,4),
    price_inc_tax numeric(18,4),
    total_ex_tax numeric(18,4),
    total_inc_tax numeric(18,4),
    total_tax numeric(18,4),
    cost_price_ex_tax numeric(18,4),
    refund_amount numeric(18,4),
    is_refunded boolean,
    is_bundled_product boolean,
    parent_order_product_id bigint,
    raw_id bigint,
    ingested_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (store_hash, order_id, order_product_id)
);
CREATE INDEX IF NOT EXISTS idx_bc_order_products_sku ON brain.bigcommerce_order_products USING btree (sku) WHERE (sku IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_bc_order_products_order ON brain.bigcommerce_order_products USING btree (store_hash, order_id);
ALTER TABLE brain.bigcommerce_order_products ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.bigcommerce_order_products;
    CREATE POLICY operator_readwrite_all ON brain.bigcommerce_order_products FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;

CREATE TABLE IF NOT EXISTS ops.bigcommerce_channel_brand (
    store_hash text NOT NULL,
    channel_id bigint NOT NULL,
    brand text NOT NULL,
    channel_name text,
    is_storefront boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (store_hash, channel_id)
);
ALTER TABLE ops.bigcommerce_channel_brand ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON ops.bigcommerce_channel_brand;
    CREATE POLICY operator_readwrite_all ON ops.bigcommerce_channel_brand FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;

CREATE TABLE IF NOT EXISTS ops.bigcommerce_daily_by_brand (
    store_hash text NOT NULL,
    metric_date date NOT NULL,
    brand text NOT NULL,
    currency_code character NOT NULL,
    orders integer DEFAULT 0 NOT NULL,
    units integer DEFAULT 0 NOT NULL,
    gross_revenue_ex_tax numeric(18,4) DEFAULT 0 NOT NULL,
    shipping_ex_tax numeric(18,4) DEFAULT 0 NOT NULL,
    discounts numeric(18,4) DEFAULT 0 NOT NULL,
    tax numeric(18,4) DEFAULT 0 NOT NULL,
    order_total_ex_tax numeric(18,4) DEFAULT 0 NOT NULL,
    order_total_inc_tax numeric(18,4) DEFAULT 0 NOT NULL,
    refunded_amount numeric(18,4) DEFAULT 0 NOT NULL,
    refreshed_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (store_hash, metric_date, brand, currency_code)
);
CREATE INDEX IF NOT EXISTS idx_ops_bc_daily_brand_date ON ops.bigcommerce_daily_by_brand USING btree (brand, metric_date DESC);
ALTER TABLE ops.bigcommerce_daily_by_brand ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON ops.bigcommerce_daily_by_brand;
    CREATE POLICY operator_readwrite_all ON ops.bigcommerce_daily_by_brand FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;

CREATE OR REPLACE FUNCTION ops.refresh_bigcommerce_daily(p_store_hash text DEFAULT NULL::text)
 RETURNS integer
 LANGUAGE plpgsql
AS $function$
DECLARE
  rows_written INTEGER;
BEGIN
  DELETE FROM ops.bigcommerce_daily_by_brand
  WHERE p_store_hash IS NULL OR store_hash = p_store_hash;

  WITH counted AS (
    SELECT
      o.store_hash,
      (o.date_created AT TIME ZONE 'Europe/London')::date        AS metric_date,
      COALESCE(cb.brand, 'Unmapped')                             AS brand,
      o.currency_code,
      COUNT(*)                                                   AS orders,
      COALESCE(SUM(o.items_total), 0)                            AS units,
      COALESCE(SUM(o.subtotal_ex_tax), 0)                        AS gross_revenue_ex_tax,
      COALESCE(SUM(o.shipping_cost_ex_tax), 0)                   AS shipping_ex_tax,
      COALESCE(SUM(o.discount_amount + o.coupon_discount), 0)    AS discounts,
      COALESCE(SUM(o.total_tax), 0)                              AS tax,
      COALESCE(SUM(o.total_ex_tax), 0)                           AS order_total_ex_tax,
      COALESCE(SUM(o.total_inc_tax), 0)                          AS order_total_inc_tax,
      COALESCE(SUM(o.refunded_amount), 0)                        AS refunded_amount
    FROM brain.bigcommerce_orders o
    LEFT JOIN ops.bigcommerce_channel_brand cb
      ON cb.store_hash = o.store_hash AND cb.channel_id = o.channel_id
    WHERE NOT o.is_deleted
      AND o.status_id NOT IN (0, 5, 6)                           -- Incomplete / Cancelled / Declined
      AND (p_store_hash IS NULL OR o.store_hash = p_store_hash)
    GROUP BY 1, 2, 3, 4
  )
  INSERT INTO ops.bigcommerce_daily_by_brand (
    store_hash, metric_date, brand, currency_code, orders, units,
    gross_revenue_ex_tax, shipping_ex_tax, discounts, tax,
    order_total_ex_tax, order_total_inc_tax, refunded_amount
  )
  SELECT
    store_hash, metric_date, brand, currency_code, orders, units,
    gross_revenue_ex_tax, shipping_ex_tax, discounts, tax,
    order_total_ex_tax, order_total_inc_tax, refunded_amount
  FROM counted;

  GET DIAGNOSTICS rows_written = ROW_COUNT;
  RETURN rows_written;
END $function$
;


INSERT INTO meta.migration_history (filename)
VALUES ('0063_reconcile_bigcommerce.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
