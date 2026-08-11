-- ============================================================================
-- 0062_reconcile_cashflow_and_drifted_views.sql
-- AS-APPLIED RECONSTRUCTION (2026-08-10). Brings the last of production under
-- source control, closing the prod-vs-repo gap found by the new
-- migration-integrity CI job (.github/workflows/migration-integrity.yml).
--
-- WHAT THIS COVERS
--   1. Ten brain.* tables and two analytics.* views that exist in production
--      but that NO migration creates. They are the cashflow / procurement
--      model, built directly against the live database by a parallel
--      workstream. A clean apply of supabase/migrations/ reproduced none of
--      them, so the cashflow forecast could not be rebuilt from source.
--   2. brain.cashflow_forecast, which gained a currency_code column and a
--      currency-aware unique index in production after its original migration.
--   3. Five views whose live definition had drifted from what the committed
--      chain produces.
--
-- Everything is idempotent (CREATE ... IF NOT EXISTS / ADD COLUMN IF NOT
-- EXISTS / DROP+CREATE for views), so applying it to production is a no-op and
-- a clean build lands on production's real shape. RLS is enabled on every
-- reconstructed table with the standard operator_readwrite policy: several of
-- these were created after the 0026 lockdown loop ran and so never had it.
--
-- PROCESS RULE (agreed 2026-08-10): schema changes go through a committed
-- migration. Direct DDL against production is what produced this file, and
-- the CI job now fails the moment it happens again.
-- ============================================================================

BEGIN;


-- ---------------------------------------------------------------------------
-- 1. Tables that exist in production but no migration creates
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS brain.bank_openings (
    currency_code text NOT NULL,
    balance numeric NOT NULL,
    as_of_date date NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (currency_code)
);
ALTER TABLE brain.bank_openings ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.bank_openings;
    CREATE POLICY operator_readwrite_all ON brain.bank_openings FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;


CREATE TABLE IF NOT EXISTS brain.cashflow_expense_groups (
    nominal_code text NOT NULL,
    group_label text NOT NULL,
    note text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (nominal_code)
);
ALTER TABLE brain.cashflow_expense_groups ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.cashflow_expense_groups;
    CREATE POLICY operator_readwrite_all ON brain.cashflow_expense_groups FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;


CREATE TABLE IF NOT EXISTS brain.cashflow_money_in (
    week_start date NOT NULL,
    currency_code text NOT NULL,
    gross_forecast numeric,
    cash_in_forecast numeric,
    calib_k numeric,
    method text DEFAULT 'demand_forecast_calibrated_v1'::text NOT NULL,
    built_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (week_start, currency_code, method)
);
ALTER TABLE brain.cashflow_money_in ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.cashflow_money_in;
    CREATE POLICY operator_readwrite_all ON brain.cashflow_money_in FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;


CREATE TABLE IF NOT EXISTS brain.cashflow_money_out (
    week_start date NOT NULL,
    currency_code text NOT NULL,
    category text NOT NULL,
    amount numeric NOT NULL,
    built_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (week_start, currency_code, category)
);
ALTER TABLE brain.cashflow_money_out ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.cashflow_money_out;
    CREATE POLICY operator_readwrite_all ON brain.cashflow_money_out FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;


CREATE TABLE IF NOT EXISTS brain.cashflow_vendor_groups (
    payee_pattern text NOT NULL,
    group_label text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (payee_pattern)
);
ALTER TABLE brain.cashflow_vendor_groups ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.cashflow_vendor_groups;
    CREATE POLICY operator_readwrite_all ON brain.cashflow_vendor_groups FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;


CREATE TABLE IF NOT EXISTS brain.fba_ledger_summary_daily (
    snapshot_date date NOT NULL,
    country text,
    marketplace_id text NOT NULL,
    msku text DEFAULT ''::text NOT NULL,
    fnsku text,
    asin text,
    title text,
    disposition text DEFAULT ''::text NOT NULL,
    starting_warehouse_balance integer,
    receipts integer,
    customer_shipments integer,
    customer_returns integer,
    warehouse_transfer_in_out integer,
    found integer,
    lost integer,
    damaged integer,
    disposed integer,
    other_events integer,
    ending_warehouse_balance integer,
    location text,
    ingested_at timestamp with time zone DEFAULT now(),
    PRIMARY KEY (snapshot_date, marketplace_id, msku, disposition)
);
ALTER TABLE brain.fba_ledger_summary_daily ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.fba_ledger_summary_daily;
    CREATE POLICY operator_readwrite_all ON brain.fba_ledger_summary_daily FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;


CREATE TABLE IF NOT EXISTS brain.po_payment_schedule (
    period_month date NOT NULL,
    currency_code text NOT NULL,
    amount numeric NOT NULL,
    source text DEFAULT 'po_schedule_monthly_block'::text NOT NULL,
    source_ref text,
    ingested_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (period_month, currency_code, source)
);
ALTER TABLE brain.po_payment_schedule ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.po_payment_schedule;
    CREATE POLICY operator_readwrite_all ON brain.po_payment_schedule FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;


CREATE TABLE IF NOT EXISTS brain.procurement_cashout (
    week_start date NOT NULL,
    currency_code text DEFAULT 'GBP'::text NOT NULL,
    amount numeric NOT NULL,
    phase text NOT NULL,
    source_ref text DEFAULT 'buy_plan_v5.2 ORDER lines'::text NOT NULL,
    ingested_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (week_start, currency_code, phase, source_ref)
);
ALTER TABLE brain.procurement_cashout ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.procurement_cashout;
    CREATE POLICY operator_readwrite_all ON brain.procurement_cashout FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;


CREATE TABLE IF NOT EXISTS brain.revenue_forecast (
    forecast_month date NOT NULL,
    market text NOT NULL,
    currency_code text NOT NULL,
    fx_to_gbp numeric NOT NULL,
    revenue_gbp numeric NOT NULL,
    source_rev text DEFAULT 'rev3'::text NOT NULL,
    ingested_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (forecast_month, market, source_rev)
);
ALTER TABLE brain.revenue_forecast ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.revenue_forecast;
    CREATE POLICY operator_readwrite_all ON brain.revenue_forecast FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;


CREATE TABLE IF NOT EXISTS brain.xero_payments (
    xero_payment_id text NOT NULL,
    date date,
    amount numeric,
    payment_type text,
    status text,
    account_id text,
    account_code text,
    invoice_id text,
    invoice_number text,
    invoice_type text,
    contact_name text,
    currency_code text,
    is_reconciled boolean,
    reference text,
    synced_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (xero_payment_id)
);
CREATE INDEX IF NOT EXISTS xero_payments_date_idx ON brain.xero_payments USING btree (date);
CREATE INDEX IF NOT EXISTS xero_payments_dir_idx ON brain.xero_payments USING btree (invoice_type, status);
ALTER TABLE brain.xero_payments ENABLE ROW LEVEL SECURITY;
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.xero_payments;
    CREATE POLICY operator_readwrite_all ON brain.xero_payments FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
  END IF;
END $rls$;



-- ---------------------------------------------------------------------------
-- 2. brain.cashflow_forecast: currency_code + currency-aware unique index
-- ---------------------------------------------------------------------------
ALTER TABLE brain.cashflow_forecast
  ADD COLUMN IF NOT EXISTS currency_code text NOT NULL DEFAULT 'GBP'::text;

-- The original single-currency uniqueness is superseded by the currency-aware
-- one; production no longer has it. It was declared as a UNIQUE table
-- constraint, so a clean build has a CONSTRAINT (which owns its index and
-- cannot be dropped with DROP INDEX). Drop the constraint first, then the
-- bare-index form, so both shapes are handled idempotently.
ALTER TABLE brain.cashflow_forecast
  DROP CONSTRAINT IF EXISTS cashflow_forecast_week_unique;
DROP INDEX IF EXISTS brain.cashflow_forecast_week_unique;
CREATE UNIQUE INDEX IF NOT EXISTS cashflow_forecast_week_ccy_unique
  ON brain.cashflow_forecast USING btree (week_start, forecast_type, currency_code);
CREATE INDEX IF NOT EXISTS cashflow_forecast_ccy
  ON brain.cashflow_forecast USING btree (currency_code, week_start);


-- ---------------------------------------------------------------------------
-- 3. Views that exist in production but no migration creates
-- ---------------------------------------------------------------------------

-- sku_oos_daily first: sku_instock_rate_monthly reads it.
CREATE OR REPLACE VIEW analytics.sku_oos_daily AS
 SELECT snapshot_date,
    marketplace_id,
    asin,
    COALESCE(sum(ending_warehouse_balance) FILTER (WHERE upper(disposition) = 'SELLABLE'::text), 0::bigint) AS sellable_units,
    COALESCE(sum(ending_warehouse_balance) FILTER (WHERE upper(disposition) = 'SELLABLE'::text), 0::bigint) > 0 AS in_stock
   FROM brain.fba_ledger_summary_daily
  WHERE asin IS NOT NULL
  GROUP BY snapshot_date, marketplace_id, asin;


CREATE OR REPLACE VIEW analytics.sku_instock_rate_monthly AS
 SELECT marketplace_id,
    asin,
    date_trunc('month'::text, snapshot_date::timestamp with time zone)::date AS month,
    count(*) AS days_captured,
    count(*) FILTER (WHERE in_stock) AS days_in_stock,
    round(count(*) FILTER (WHERE in_stock)::numeric / NULLIF(count(*), 0)::numeric, 4) AS in_stock_rate,
        CASE
            WHEN (count(*) FILTER (WHERE in_stock)::numeric / NULLIF(count(*), 0)::numeric) >= 0.5 THEN LEAST(1.0 / (count(*) FILTER (WHERE in_stock)::numeric / NULLIF(count(*), 0)::numeric), 1.4)
            ELSE 1.0
        END AS unconstrained_multiplier
   FROM analytics.sku_oos_daily
  GROUP BY marketplace_id, asin, (date_trunc('month'::text, snapshot_date::timestamp with time zone)::date);

-- ---------------------------------------------------------------------------
-- 4. Views whose live definition drifted from the committed chain.
--    CREATE OR REPLACE cannot reorder or rename columns, so each is dropped
--    and rebuilt. meta.sync_freshness has a dependent chain, so the chain is
--    torn down in reverse order and rebuilt in order.
-- ---------------------------------------------------------------------------

DROP VIEW IF EXISTS analytics.amazon_top_asins;
CREATE VIEW analytics.amazon_top_asins AS
 WITH cfg AS (
         SELECT config.reporting_currency
           FROM meta.config
          WHERE config.id = 1
        ), last30 AS (
         SELECT amazon_daily_by_asin.marketplace_id,
            amazon_daily_by_asin.metric_date,
            amazon_daily_by_asin.parent_asin,
            amazon_daily_by_asin.child_asin,
            amazon_daily_by_asin.currency_code,
            amazon_daily_by_asin.ordered_product_sales,
            amazon_daily_by_asin.units_ordered,
            amazon_daily_by_asin.sessions,
            amazon_daily_by_asin.page_views,
            amazon_daily_by_asin.unit_session_percentage,
            amazon_daily_by_asin.buy_box_percentage,
            amazon_daily_by_asin.computed_at,
            amazon_daily_by_asin.brand
           FROM ops.amazon_daily_by_asin
          WHERE amazon_daily_by_asin.metric_date >= (CURRENT_DATE - '30 days'::interval) AND amazon_daily_by_asin.metric_date < CURRENT_DATE
        )
 SELECT a.marketplace_id,
    a.parent_asin,
    a.child_asin,
    sum(a.ordered_product_sales) AS revenue_native_30d,
    sum(a.ordered_product_sales * analytics.fx_lookup(a.metric_date, a.currency_code, cfg.reporting_currency)) AS revenue_reporting_30d,
    sum(a.units_ordered) AS units_30d,
    sum(a.sessions) AS sessions_30d,
    sum(a.page_views) AS page_views_30d,
    avg(a.unit_session_percentage) AS avg_conversion_30d,
    avg(a.buy_box_percentage) AS avg_buy_box_30d,
    cfg.reporting_currency
   FROM last30 a
     CROSS JOIN cfg
  GROUP BY a.marketplace_id, a.parent_asin, a.child_asin, cfg.reporting_currency;

DROP VIEW IF EXISTS analytics.cash_position_current;
CREATE VIEW analytics.cash_position_current AS
 WITH upcoming AS (
         SELECT settlements.marketplace_id,
            settlements.currency_code,
            sum(settlements.total_amount) AS arriving_14d,
            count(*) AS arriving_count,
            min(settlements.deposit_date)::date AS next_settlement_date
           FROM brain.settlements
          WHERE settlements.deposit_date >= CURRENT_DATE AND settlements.deposit_date < (CURRENT_DATE + '14 days'::interval)
          GROUP BY settlements.marketplace_id, settlements.currency_code
        ), last_paid AS (
         SELECT DISTINCT ON (settlements.marketplace_id, settlements.currency_code) settlements.marketplace_id,
            settlements.currency_code,
            settlements.deposit_date::date AS last_settlement_date,
            settlements.total_amount AS last_settlement_amount,
            settlements.settlement_end_date AS last_settlement_window_end
           FROM brain.settlements
          WHERE settlements.deposit_date < CURRENT_DATE
          ORDER BY settlements.marketplace_id, settlements.currency_code, settlements.deposit_date DESC
        ), unsettled_events AS (
         SELECT fe.marketplace_id,
            fe.currency_code,
            fe.event_type,
            fe.direction,
            fe.amount,
            fe.posted_date,
                CASE
                    WHEN fe.event_type = ANY (ARRAY['ServiceFeeEvent'::text, 'ProductAdsPaymentEvent'::text]) THEN 'fees'::text
                    ELSE 'sales'::text
                END AS bucket
           FROM brain.financial_events fe
             LEFT JOIN last_paid ls ON ls.marketplace_id = fe.marketplace_id AND ls.currency_code = fe.currency_code
          WHERE fe.posted_date > COALESCE(ls.last_settlement_window_end, '2000-01-01 00:00:00+00'::timestamp with time zone)
        ), earned_unsettled AS (
         SELECT unsettled_events.marketplace_id,
            unsettled_events.currency_code,
            sum(
                CASE
                    WHEN unsettled_events.direction = 'credit'::text THEN unsettled_events.amount
                    ELSE - unsettled_events.amount
                END) AS earned_unsettled,
            sum(
                CASE
                    WHEN unsettled_events.bucket = 'sales'::text AND unsettled_events.direction = 'credit'::text THEN unsettled_events.amount
                    WHEN unsettled_events.bucket = 'sales'::text AND unsettled_events.direction = 'debit'::text THEN - unsettled_events.amount
                    ELSE 0::numeric
                END) AS earned_unsettled_from_sales,
            sum(
                CASE
                    WHEN unsettled_events.bucket = 'fees'::text AND unsettled_events.direction = 'credit'::text THEN unsettled_events.amount
                    WHEN unsettled_events.bucket = 'fees'::text AND unsettled_events.direction = 'debit'::text THEN - unsettled_events.amount
                    ELSE 0::numeric
                END) AS earned_unsettled_from_fees,
            count(*) AS unsettled_event_count,
            min(unsettled_events.posted_date)::date AS oldest_unsettled_date
           FROM unsettled_events
          GROUP BY unsettled_events.marketplace_id, unsettled_events.currency_code
        )
 SELECT COALESCE(up.marketplace_id, lp.marketplace_id, eu.marketplace_id) AS marketplace_id,
    COALESCE(up.currency_code, lp.currency_code, eu.currency_code) AS currency_code,
    COALESCE(up.arriving_14d, 0::numeric) AS arriving_14d,
    COALESCE(up.arriving_count, 0::bigint) AS arriving_count,
    up.next_settlement_date,
    lp.last_settlement_date,
    lp.last_settlement_amount,
        CASE
            WHEN lp.last_settlement_date IS NOT NULL THEN CURRENT_DATE - lp.last_settlement_date
            ELSE NULL::integer
        END AS days_since_last_settlement,
    COALESCE(eu.earned_unsettled, 0::numeric) AS earned_unsettled,
    COALESCE(eu.unsettled_event_count, 0::bigint) AS unsettled_event_count,
    eu.oldest_unsettled_date,
    GREATEST(( SELECT max(settlements.ingested_at) AS max
           FROM brain.settlements), ( SELECT max(financial_events.ingested_at) AS max
           FROM brain.financial_events)) AS as_of,
    EXTRACT(epoch FROM now() - GREATEST(( SELECT max(settlements.ingested_at) AS max
           FROM brain.settlements), ( SELECT max(financial_events.ingested_at) AS max
           FROM brain.financial_events))) / 3600.0 AS lake_age_hours,
    COALESCE(eu.earned_unsettled_from_sales, 0::numeric) AS earned_unsettled_from_sales,
    COALESCE(eu.earned_unsettled_from_fees, 0::numeric) AS earned_unsettled_from_fees
   FROM upcoming up
     FULL JOIN last_paid lp USING (marketplace_id, currency_code)
     FULL JOIN earned_unsettled eu USING (marketplace_id, currency_code);

DROP VIEW IF EXISTS analytics.system_health;
DROP VIEW IF EXISTS analytics.freshness_gate;
DROP VIEW IF EXISTS meta.sync_freshness;

CREATE VIEW meta.sync_freshness AS
 WITH per_object AS (
         SELECT sync_run.object,
            sync_run.source,
            max(sync_run.finished_at) FILTER (WHERE sync_run.status = 'success'::text) AS last_success_at,
            max(sync_run.started_at) AS last_run_started_at,
            (array_agg(sync_run.status ORDER BY sync_run.started_at DESC NULLS LAST))[1] AS last_run_status,
            count(*) FILTER (WHERE sync_run.status = 'failed'::text AND sync_run.started_at > (now() - '24:00:00'::interval)) AS failures_last_24h,
            count(*) FILTER (WHERE sync_run.status = 'success'::text AND sync_run.started_at > (now() - '7 days'::interval)) AS successes_last_7d
           FROM meta.sync_run
          WHERE sync_run.object IS NOT NULL
          GROUP BY sync_run.object, sync_run.source
        )
 SELECT object,
    source,
    last_success_at,
    last_run_started_at,
    last_run_status,
    failures_last_24h,
    successes_last_7d,
        CASE object
            WHEN 'orders_report'::text THEN 25
            WHEN 'sales_traffic_report'::text THEN 25
            WHEN 'financial_events'::text THEN 25
            WHEN 'settlement_report'::text THEN 25
            WHEN 'fba_inventory_snapshot'::text THEN 8 * 24
            WHEN 'fba_storage_fees'::text THEN 35 * 24
            WHEN 'fba_returns'::text THEN 8 * 24
            WHEN 'fba_item_dimensions'::text THEN 35 * 24
            WHEN 'restock_engine'::text THEN 8 * 24
            WHEN 'master_import'::text THEN NULL::integer
            WHEN 'purchase_orders'::text THEN NULL::integer
            WHEN 'search_query_performance_report'::text THEN 8 * 24
            WHEN 'fba_inbound_shipments'::text THEN 3 * 24
            WHEN 'bigcommerce_orders'::text THEN 25
            ELSE NULL::integer
        END AS expected_max_hours_since_success,
    round(EXTRACT(epoch FROM now() - last_success_at) / 3600.0, 1) AS hours_since_last_success
   FROM per_object
  ORDER BY object, source;

CREATE VIEW analytics.freshness_gate AS
 SELECT object,
    source,
    last_success_at,
    hours_since_last_success,
    expected_max_hours_since_success AS threshold_hours,
        CASE
            WHEN expected_max_hours_since_success IS NULL THEN NULL::boolean
            WHEN last_success_at IS NULL THEN false
            WHEN hours_since_last_success <= expected_max_hours_since_success::numeric THEN true
            ELSE false
        END AS is_fresh
   FROM meta.sync_freshness;

CREATE VIEW analytics.system_health AS
 SELECT 'freshness'::text AS signal,
    fg.object AS detail,
        CASE
            WHEN fg.is_fresh IS NULL THEN 'n/a'::text
            WHEN fg.is_fresh THEN 'ok'::text
            ELSE 'STALE'::text
        END AS status,
    fg.hours_since_last_success AS value,
    fg.threshold_hours::numeric AS threshold
   FROM analytics.freshness_gate fg
  WHERE fg.threshold_hours IS NOT NULL
UNION ALL
 SELECT 'decisions_awaiting_outcome'::text AS signal,
    'shipped >21d, outcome still pending'::text AS detail,
        CASE
            WHEN count(*) = 0 THEN 'ok'::text
            ELSE 'REVIEW'::text
        END AS status,
    count(*)::numeric AS value,
    0::numeric AS threshold
   FROM ops.decision_log
  WHERE decision_log.outcome_status = 'pending'::text AND decision_log.shipped_at IS NOT NULL AND decision_log.shipped_at <= (now() - '21 days'::interval);


INSERT INTO meta.migration_history (filename)
VALUES ('0062_reconcile_cashflow_and_drifted_views.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
