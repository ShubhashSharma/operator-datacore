-- ============================================================================
-- 0080_forecast_override_and_sales_forecast_current.sql
-- The sales team's bypass, the one view everything downstream reads, and the
-- record that eventually says whether any of it was right.
--
-- WHY AN OVERRIDE TABLE AT ALL
--   The model cannot know about a listing that goes live next month, a
--   promotion already agreed, or a line being discontinued. Without a
--   sanctioned bypass those facts arrive as an edit to the model, and a model
--   edited to fit one SKU stops being a model. This table is where a human
--   overrules a number and signs their name to it.
--
-- APPEND-ONLY, BY CONVENTION
--   A forecast that quietly changed is unauditable after the fact: the PO was
--   raised against a number nobody can reconstruct. Rows here are inserted and
--   never edited. A correction is a NEW row, and the old one names it in
--   superseded_by. That is a convention, not a trigger, and it is written down
--   here and in the table COMMENT precisely because a convention that is not
--   written down is not a convention.
--
-- expires_on IS NOT NULL BY DESIGN
--   Every override this business has ever needed was about a specific season,
--   launch or clearance. A permanent override is a model bug wearing a
--   disguise, and an override that outlives the person who set it is how a
--   forecast silently stops tracking reality. Six months is a long override.
--
-- WHAT LANDS HERE
--   brain.forecast_override             the bypass, one row per decision
--   analytics.sales_forecast_current    baseline, override, units, revenue
--   ops.forecast_accuracy               frozen forecasts scored when the
--                                       month closes
--   ops.record_forecast_accuracy()      freezes today and scores what closed
--   meta.sync_cadence row for forecast_accuracy
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. The override table.
--
--    The column names and types here are a contract with the importer being
--    written against them. Do not rename, retype or reorder without changing
--    the importer in the same PR.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS brain.forecast_override (
    override_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    scope           TEXT NOT NULL,
    scope_value     TEXT NOT NULL,
    market          TEXT NOT NULL,

    month_from      DATE NOT NULL,
    month_to        DATE NOT NULL,

    mode            TEXT NOT NULL,
    value           NUMERIC(12,3) NOT NULL,

    reason          TEXT NOT NULL,
    created_by      TEXT NOT NULL,
    expires_on      DATE NOT NULL,
    superseded_by   UUID REFERENCES brain.forecast_override(override_id),

    source_ref      TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT forecast_override_scope_check
        CHECK (scope IN ('sku', 'brand', 'market')),
    CONSTRAINT forecast_override_market_check
        CHECK (market IN ('uk', 'usa', 'de', 'eu_rest')),
    CONSTRAINT forecast_override_mode_check
        CHECK (mode IN ('multiplier', 'absolute_units')),
    CONSTRAINT forecast_override_value_check
        CHECK (value >= 0),
    -- absolute_units is meaningful only for one SKU. "This brand will sell 400
    -- units" is not a forecast, it is a number with nowhere to land: the view
    -- would have to invent a split across SKUs, and any split it invented
    -- would be wrong in a way nobody could see. Blocked at the constraint.
    CONSTRAINT forecast_override_absolute_is_sku_only
        CHECK (mode <> 'absolute_units' OR scope = 'sku'),
    CONSTRAINT forecast_override_month_order_check
        CHECK (month_to >= month_from),
    CONSTRAINT forecast_override_month_from_first_check
        CHECK (month_from = date_trunc('month', month_from)::date),
    CONSTRAINT forecast_override_month_to_first_check
        CHECK (month_to = date_trunc('month', month_to)::date)
);

-- The view's read path: live overrides for a market, narrowed by scope.
CREATE INDEX IF NOT EXISTS idx_forecast_override_live
    ON brain.forecast_override (market, scope, scope_value, month_from, month_to)
    WHERE superseded_by IS NULL;
CREATE INDEX IF NOT EXISTS idx_forecast_override_expires
    ON brain.forecast_override (expires_on);

COMMENT ON TABLE brain.forecast_override IS
'Sales-team bypasses of the v2 demand model, applied by analytics.sales_forecast_current. Append-only BY CONVENTION: rows are inserted and never edited, and a correction is a new row that names the old one in superseded_by. Nothing in the database enforces that, so it has to be held to by whatever writes here, because a forecast that silently changed cannot be reconciled to the purchase order it justified. Exactly ONE override applies to a cell, chosen by the precedence in the view: most specific scope first (sku, then brand, then market), then most recent created_at, then override_id descending as a deterministic tiebreak. Overrides never stack, so a brand multiplier and a SKU multiplier cannot quietly compound into 4x. An override whose expires_on has passed is inert and the model shows through again; nothing has to be deleted for that to happen.';

COMMENT ON COLUMN brain.forecast_override.override_id IS
'Surrogate key, and the last tiebreak in the view''s precedence. Two overrides inserted in one transaction share a created_at to the microsecond, so without a total order the winner would depend on the planner.';
COMMENT ON COLUMN brain.forecast_override.scope IS
'sku | brand | market, in increasing breadth and decreasing precedence. A sku override beats a brand override beats a market override, always, whatever their dates or sizes. A market-wide override is a blunt instrument at 35 ASINs and its use is better read as a bug report against the trend damping than as a forecast.';
COMMENT ON COLUMN brain.forecast_override.scope_value IS
'What the scope names: the EAN when scope=sku, the brand string when scope=brand (matching brain.sku_master.brand exactly, it is not fuzzy-matched), and the literal ''*'' when scope=market. EAN and not ASIN: brain.demand_forecast is keyed on EAN and an ASIN differs between marketplaces of the same product. NOT NULL in all three cases, so an importer never has to decide what a missing value means.';
COMMENT ON COLUMN brain.forecast_override.market IS
'Which market this bites in: uk | usa | de | eu_rest, the v2 market strings. Always exactly one. An override that should cover UK and DE is two rows, so that revoking one does not silently revoke the other.';
COMMENT ON COLUMN brain.forecast_override.month_from IS
'First forecast month covered, inclusive, first of the month.';
COMMENT ON COLUMN brain.forecast_override.month_to IS
'Last forecast month covered, INCLUSIVE. A single-month override sets month_to = month_from.';
COMMENT ON COLUMN brain.forecast_override.mode IS
'multiplier scales the model (0.5 halves it, 2.0 doubles it, 0 zeroes it). absolute_units replaces it outright and is restricted by CHECK to scope=sku, because an absolute figure at brand or market level has no non-arbitrary split across SKUs.';
COMMENT ON COLUMN brain.forecast_override.value IS
'The multiplier, or the unit count. Zero is legal and means exactly zero: that is how a discontinuation is expressed, and downstream must not treat it as "no override". There is no upper bound here, so a fat finger reaches the plan; the size of it is visible as override_factor in the published view, which is the place to look when a number surprises.';
COMMENT ON COLUMN brain.forecast_override.reason IS
'Why, in the author''s own words. "adjustment" and "per John" are what this fills up with if nobody minds it, and neither survives the six months until somebody asks.';
COMMENT ON COLUMN brain.forecast_override.created_by IS
'Who is accountable for the number. A person, not a system.';
COMMENT ON COLUMN brain.forecast_override.expires_on IS
'The last day this applies. On expires_on it is still live; the day after it is not. NOT NULL by design. Every override this business has needed was about a season, a launch or a clearance, and a permanent override is a model bug in disguise.';
COMMENT ON COLUMN brain.forecast_override.superseded_by IS
'The override that replaced this one. Belt and braces: precedence already prefers the most recent row, so setting this changes no arithmetic. What it buys is an explicit chain when three people have touched one SKU. It is also the one column the append-only convention allows a later write to fill in.';
COMMENT ON COLUMN brain.forecast_override.source_ref IS
'Where the decision came from: a spreadsheet filename, a meeting note, a ticket. Free text, for audit, never read by the view.';
COMMENT ON COLUMN brain.forecast_override.created_at IS
'When the row was written. Second in the view''s precedence, after scope specificity, so a newer override of the same scope replaces an older one rather than competing with it.';

-- ---------------------------------------------------------------------------
-- RLS, following the 0026 lockdown pattern that 0077 repeats. service_role has
-- BYPASSRLS, which is how the importer and the migrations write; the analytics
-- view reads through owner privileges. Guarded on the role existing so a fresh
-- setup still applies.
-- ---------------------------------------------------------------------------

ALTER TABLE brain.forecast_override ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON brain.forecast_override;
    CREATE POLICY operator_readwrite_all ON brain.forecast_override
      FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
    GRANT SELECT, INSERT, UPDATE, DELETE ON brain.forecast_override TO operator_readwrite;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. analytics.sales_forecast_current
--
-- PRECEDENCE, WHICH IS THE WHOLE DESIGN
--   Candidates for a cell (ean, asin, market, forecast_month) are the
--   overrides that are all four of: same market, forecast_month within
--   [month_from, month_to], expires_on >= CURRENT_DATE, superseded_by IS NULL,
--   and matching on scope (sku -> ean, brand -> the EAN's brand, market ->
--   everything, whatever scope_value holds).
--
--   Exactly ONE wins, ordered:
--     1. most specific scope    sku (1) then brand (2) then market (3)
--     2. most recently created  created_at DESC
--     3. override_id DESC       total order, so the answer never depends on
--                               insertion order or on the planner
--
--   Overrides do NOT compound. A brand-wide 1.5 and a SKU 0.8 give 0.8, not
--   1.2. That is the deliberate call: stacking is impossible to explain to
--   the person setting the second one, and the failure mode of stacking is a
--   silent 3x on a purchase order.
--
-- ASP
--   Realised, not list: sum(ordered_product_sales) / sum(units_ordered) over
--   the trailing 90 days per (asin, market), falling back to 365 days, then
--   to the brand-and-market median. A ratio of sums and not a mean of ratios,
--   so a heavy discount day is weighted by the units it moved rather than
--   counted as one observation. Currency is native and comes from the market,
--   per house rule 7.
--
-- FX
--   ONE rate per currency, the latest in meta.fx_rates, applied to every
--   forecast month. Not a per-month rate: nobody has a EUR/GBP rate for
--   July 2027, and letting a lookup walk backwards to the same latest row
--   would dress one spot rate up as twelve different ones. fx_rate_date is
--   published so the staleness is visible. As of 2026-08-17 meta.fx_rates
--   runs 2026-02-10 to 2026-08-14, five currency pairs against GBP, all from
--   frankfurter.app. There is no GBP to GBP row, which is why one is unioned
--   in at a rate of 1.
--
-- WHAT IS NULL AND WHY IT IS NOT ZERO
--   asp_native and both revenue columns are NULL for a SKU that has never
--   sold in that market on any of the three windows, and NULL again if the
--   currency has no FX row. final_units is still correct in both cases and is
--   the column to plan stock on. Coercing revenue to zero would put a real
--   forecast into a revenue total as nothing.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE VIEW analytics.sales_forecast_current AS
WITH base AS (
    SELECT f.ean, f.asin, f.market, f.forecast_month,
           f.units_forecast AS baseline_units,
           f.method, f.confidence, f.snapshot_date
    FROM brain.demand_forecast f
    WHERE f.is_current AND f.source = 'data_lake_v2'
),
-- One brand per EAN. ean is UNIQUE in sku_master so the DISTINCT ON is
-- belt and braces, but it costs nothing and it matches the shape of the
-- asin-side pick below.
sku AS (
    SELECT DISTINCT ON (ean) ean, brand
    FROM brain.sku_master
    ORDER BY ean, asin NULLS LAST
),
-- The SAME deterministic one-EAN-per-ASIN rule 0079 uses. If these two ever
-- disagree the ASP join lands on a different row from the forecast.
asin_brand AS (
    SELECT DISTINCT ON (asin) asin, ean, brand
    FROM brain.sku_master
    WHERE asin IS NOT NULL
    ORDER BY asin, ean
),
mk AS (
    SELECT * FROM brain._marketplace_market_v2()
),
-- Realised ASP per (asin, market). eu_rest sums FR/IT/ES: they are one
-- currency and one price list, so the pooled ratio is the honest one.
asp_90 AS (
    SELECT mk.market, s.child_asin AS asin,
           SUM(s.ordered_product_sales) / NULLIF(SUM(s.units_ordered), 0) AS asp
    FROM brain.sales_traffic_daily s
    JOIN mk ON mk.marketplace_id = s.marketplace_id
    WHERE s.metric_date >= CURRENT_DATE - 90 AND s.metric_date < CURRENT_DATE
    GROUP BY 1, 2
),
asp_365 AS (
    SELECT mk.market, s.child_asin AS asin,
           SUM(s.ordered_product_sales) / NULLIF(SUM(s.units_ordered), 0) AS asp
    FROM brain.sales_traffic_daily s
    JOIN mk ON mk.marketplace_id = s.marketplace_id
    WHERE s.metric_date >= CURRENT_DATE - 365 AND s.metric_date < CURRENT_DATE
    GROUP BY 1, 2
),
asp_brand AS (
    -- The ::numeric cast is required, not cosmetic. percentile_cont returns
    -- double precision, and a COALESCE mixing it with the two numeric ASPs
    -- resolves the whole chain to double precision, at which point
    -- ROUND(value, 2) below has no matching function and the migration fails.
    SELECT a.market, k.brand,
           (percentile_cont(0.5) WITHIN GROUP (ORDER BY a.asp))::numeric AS asp
    FROM asp_365 a
    JOIN asin_brand k ON k.asin = a.asin
    WHERE a.asp IS NOT NULL
    GROUP BY 1, 2
),
fx AS (
    SELECT 'GBP'::text AS ccy, 1.0::numeric AS rate, CURRENT_DATE AS rate_date
    UNION ALL
    SELECT base_currency::text, rate, rate_date
    FROM (
        SELECT DISTINCT ON (base_currency) base_currency, rate, rate_date
        FROM meta.fx_rates
        WHERE quote_currency = 'GBP' AND rate_date <= CURRENT_DATE
        ORDER BY base_currency, rate_date DESC
    ) l
    WHERE base_currency <> 'GBP'
),
ov AS (
    SELECT DISTINCT ON (b.ean, b.market, b.forecast_month)
           b.ean, b.market, b.forecast_month,
           o.mode, o.value, o.scope, o.override_id, o.reason, o.created_by
    FROM base b
    JOIN sku k ON k.ean = b.ean
    JOIN brain.forecast_override o
      ON o.market = b.market
     AND b.forecast_month BETWEEN o.month_from AND o.month_to
     AND o.superseded_by IS NULL
     AND o.expires_on >= CURRENT_DATE
     AND (   (o.scope = 'sku'   AND o.scope_value = b.ean)
          OR (o.scope = 'brand' AND o.scope_value = k.brand)
          OR (o.scope = 'market'))
    ORDER BY b.ean, b.market, b.forecast_month,
             CASE o.scope WHEN 'sku' THEN 1 WHEN 'brand' THEN 2 ELSE 3 END,
             o.created_at DESC,
             o.override_id DESC
),
priced AS (
    SELECT b.ean, b.asin, b.market, b.forecast_month, b.baseline_units,
           b.snapshot_date, b.confidence, b.method,
           ov.mode, ov.value, ov.scope, ov.override_id, ov.reason, ov.created_by,
           CASE ov.mode
               WHEN 'multiplier'     THEN b.baseline_units * ov.value
               WHEN 'absolute_units' THEN ov.value
               ELSE b.baseline_units
           END AS final_units,
           m.currency_code,
           COALESCE(a90.asp, a365.asp, ab.asp) AS asp_native,
           CASE WHEN a90.asp  IS NOT NULL THEN 'realised_90d'
                WHEN a365.asp IS NOT NULL THEN 'realised_365d'
                WHEN ab.asp   IS NOT NULL THEN 'brand_median_365d'
                ELSE 'none' END AS asp_source
    FROM base b
    JOIN sku k ON k.ean = b.ean
    JOIN (SELECT DISTINCT market, currency_code FROM mk) m ON m.market = b.market
    LEFT JOIN ov   ON ov.ean = b.ean AND ov.market = b.market
                  AND ov.forecast_month = b.forecast_month
    LEFT JOIN asp_90    a90  ON a90.market  = b.market AND a90.asin  = b.asin
    LEFT JOIN asp_365   a365 ON a365.market = b.market AND a365.asin = b.asin
    LEFT JOIN asp_brand ab   ON ab.market   = b.market AND ab.brand  = k.brand
)
SELECT
    p.ean,
    p.asin,
    p.market,
    p.forecast_month,
    ROUND(p.baseline_units, 3)                       AS baseline_units,
    -- Reported, never used to compute final_units. NULL when nothing
    -- overrode, and NULL (not infinity) when an absolute override sits on a
    -- zero baseline, which is the launch case and the commonest one.
    CASE WHEN p.mode = 'multiplier'     THEN p.value
         WHEN p.mode = 'absolute_units' THEN ROUND(p.value / NULLIF(p.baseline_units, 0), 4)
    END                                              AS override_factor,
    ROUND(p.final_units, 3)                          AS final_units,
    ROUND(p.asp_native, 2)                           AS asp_native,
    p.currency_code,
    ROUND(p.final_units * p.asp_native, 2)           AS final_revenue_native,
    ROUND(p.final_units * p.asp_native * fx.rate, 2) AS final_revenue_gbp,
    CASE WHEN p.override_id IS NULL THEN p.method
         ELSE p.method || '+override_' || p.scope || '_' || p.mode END AS method,
    CASE WHEN p.override_id IS NOT NULL THEN 'override' ELSE p.confidence END AS confidence,
    p.asp_source,
    fx.rate_date                                     AS fx_rate_date,
    p.override_id,
    p.reason      AS override_reason,
    p.created_by  AS override_created_by,
    p.snapshot_date
FROM priced p
LEFT JOIN fx ON fx.ccy = p.currency_code;

COMMENT ON VIEW analytics.sales_forecast_current IS
'The published forward forecast: one row per (ean, asin, market, forecast_month) for the current data_lake_v2 snapshot, with any sales-team override applied and both the before and the after visible. baseline_units is the model, final_units is what to plan on, override_factor is reporting only and is never the thing that computed final_units. Exactly ONE override applies per cell, most specific scope first (sku, brand, market), then most recent created_at, then override_id descending; overrides do not stack, and an expired one is inert. asp_native is realised ordered_product_sales over units_ordered per (asin, market) on a 90-day window, with 365-day and brand-median fallbacks named in asp_source. Revenue is native and GBP; the GBP figure uses ONE rate per currency, the latest in meta.fx_rates, on every forecast month, and fx_rate_date says how old it is, because nobody holds a EUR/GBP rate for a month that has not happened. asp_native and both revenue columns are NULL for a SKU that has never sold in that market, and NULL again where the currency has no FX row; final_units is still correct there and is the column to plan stock on. An override cannot conjure a cell the model did not produce: the join starts from the forecast, so a pre-launch SKU with no baseline row anywhere gets no row here however it is overridden.';

COMMENT ON COLUMN analytics.sales_forecast_current.baseline_units IS
'The model before any human touched it. Kept alongside final_units so the size of an override is always visible: an override of 12x is a fact about the model, not about the SKU.';
COMMENT ON COLUMN analytics.sales_forecast_current.override_factor IS
'What the override did to the baseline, expressed as a ratio. Direct for mode=multiplier; derived as value over baseline for mode=absolute_units, and NULL there when the baseline is zero, which is exactly the launch case an absolute override exists for. Never an input to final_units.';
COMMENT ON COLUMN analytics.sales_forecast_current.final_units IS
'What to plan on. The only column downstream should read for quantity. Zero is a real answer and means zero, not "no forecast".';
COMMENT ON COLUMN analytics.sales_forecast_current.asp_native IS
'Realised average selling price, sum(ordered_product_sales) over sum(units_ordered) per (asin, market), which is a ratio of sums and not a mean of daily ratios, so a heavy discount day is weighted by the units it moved. NULL for a SKU with no units in the market on any of the three windows; read asp_source before trusting it.';
COMMENT ON COLUMN analytics.sales_forecast_current.currency_code IS
'Native currency of the market, from brain._marketplace_market_v2(). GBP for uk, USD for usa, EUR for de and eu_rest.';
COMMENT ON COLUMN analytics.sales_forecast_current.final_revenue_native IS
'final_units x asp_native, in the market''s own currency. No FX, per house rule 7.';
COMMENT ON COLUMN analytics.sales_forecast_current.final_revenue_gbp IS
'final_revenue_native at ONE rate per currency, the most recent in meta.fx_rates, on every forecast month. Check fx_rate_date: the feed is a homework Edge Function and as of 2026-08-17 the newest rate is 2026-08-14, so it can go quietly stale. NULL rather than 1.0 when a currency has no rate at all.';
COMMENT ON COLUMN analytics.sales_forecast_current.method IS
'The model''s method string, with the override appended when there was one, e.g. v2_brand_seasonal_level91+override_sku_multiplier. Reading it tells you both which model produced the baseline and which kind of human decision moved it.';
COMMENT ON COLUMN analytics.sales_forecast_current.confidence IS
'The model''s confidence, or the literal ''override'' when a human set the number: a human''s figure has no model confidence, and inheriting the model''s would be a false statement about a number the model did not produce.';
COMMENT ON COLUMN analytics.sales_forecast_current.asp_source IS
'Which price window answered: realised_90d, realised_365d, brand_median_365d, or none. A brand_median row is a guess at the SKU''s price and its revenue should be read as an order of magnitude.';
COMMENT ON COLUMN analytics.sales_forecast_current.fx_rate_date IS
'The date of the single FX rate applied to every forecast month in this row. If it is more than a week old the GBP revenue is drifting and the FX feed is the thing to check, not this view.';
COMMENT ON COLUMN analytics.sales_forecast_current.snapshot_date IS
'The data_lake_v2 snapshot the baseline came from. Everything in a row shares one snapshot, so a plan can be reproduced later from the same date.';

-- ---------------------------------------------------------------------------
-- 3. ops.forecast_accuracy
--
-- WHY
--   phi = 0.80 is a chosen constant with a stated reason, not a fitted one.
--   The 480-unit brand gate, the 24-month coverage rule and the 0.5 buy-box
--   threshold are the same kind of number. Nothing in 0079 can tell you
--   whether any of them was right, and no amount of further modelling
--   substitutes for measuring. This is the measurement: freeze what the
--   forecast said, wait for the month to close, and write down the error.
--
-- WHAT A ROW IS
--   One (snapshot_date, ean, market, forecast_month) cell, frozen on the day
--   the snapshot was taken, carrying both the model's baseline and the
--   published final number. horizon_months says how far ahead it was looking,
--   which is the axis the damping has to be judged on: a 3% error at h=1 and
--   a 3% error at h=12 are different achievements.
--
-- SCORED, NOT RESCORED
--   units_actual is filled once, only for months that have closed, and only
--   where it is still NULL. A frozen forecast that got quietly refreshed
--   would score itself perfect.
--
-- COVERAGE GATE
--   A month is only scored if the market's marketplaces captured at least 27
--   distinct days of it. Otherwise a missed ingest reads as a demand collapse
--   and the model gets blamed for a sync failure.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ops.forecast_accuracy (
    snapshot_date   DATE    NOT NULL,
    ean             TEXT    NOT NULL,
    asin            TEXT,
    market          TEXT    NOT NULL,
    forecast_month  DATE    NOT NULL,
    horizon_months  INTEGER NOT NULL,

    units_forecast  NUMERIC(14,3) NOT NULL,
    units_baseline  NUMERIC(14,3),
    units_actual    NUMERIC(14,3),

    abs_pct_error   NUMERIC(14,4) GENERATED ALWAYS AS (
        CASE WHEN units_actual IS NULL OR units_actual = 0 THEN NULL
             ELSE ROUND(ABS(units_forecast - units_actual) / units_actual * 100, 4)
        END
    ) STORED,
    bias_pct        NUMERIC(14,4) GENERATED ALWAYS AS (
        CASE WHEN units_actual IS NULL OR units_actual = 0 THEN NULL
             ELSE ROUND((units_forecast - units_actual) / units_actual * 100, 4)
        END
    ) STORED,

    method          TEXT,
    confidence      TEXT,
    scored_at       TIMESTAMPTZ,
    recorded_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    PRIMARY KEY (snapshot_date, ean, market, forecast_month),
    CONSTRAINT forecast_accuracy_month_first_check
        CHECK (forecast_month = date_trunc('month', forecast_month)::date),
    CONSTRAINT forecast_accuracy_horizon_check
        CHECK (horizon_months >= 0)
);

CREATE INDEX IF NOT EXISTS idx_forecast_accuracy_month
    ON ops.forecast_accuracy (forecast_month, market);
CREATE INDEX IF NOT EXISTS idx_forecast_accuracy_horizon
    ON ops.forecast_accuracy (horizon_months) WHERE units_actual IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_forecast_accuracy_unscored
    ON ops.forecast_accuracy (forecast_month) WHERE units_actual IS NULL;

COMMENT ON TABLE ops.forecast_accuracy IS
'What the forecast said, frozen on the day it said it, joined to what actually happened once the month closed. The only thing that can tell you whether the constants chosen in 0079 were right: the 0.8 damping, the 480-unit brand gate, the 24-month coverage rule, the 0.5 buy-box threshold. Filled by ops.record_forecast_accuracy(), which freezes the current snapshot and scores whatever has since closed. Rows are frozen, never refreshed: a forecast quietly updated to match the outcome would score itself perfect. units_actual is written once and only for a month where the market captured at least 27 distinct days, so a missed ingest is left unscored rather than blamed on the model. A cell with zero realised units is left with NULL abs_pct_error and NULL bias_pct rather than an infinite one; count those separately, they are the stockouts and the discontinuations.';

COMMENT ON COLUMN ops.forecast_accuracy.snapshot_date IS
'The day the forecast was made, matching brain.demand_forecast.snapshot_date. Part of the key, so the same month can be scored from many vantage points and the error curve against horizon is readable.';
COMMENT ON COLUMN ops.forecast_accuracy.horizon_months IS
'Whole months from the snapshot''s month to the forecast month. The axis the damping is judged on: a 3% error at h=1 and a 3% error at h=12 are different achievements, and averaging across horizons hides which one the model is good at.';
COMMENT ON COLUMN ops.forecast_accuracy.units_forecast IS
'The published number, final_units from analytics.sales_forecast_current, override included. This is what the business planned on, so it is what the business should be scored on.';
COMMENT ON COLUMN ops.forecast_accuracy.units_baseline IS
'The model before any override. Score this against units_actual to judge the model; score units_forecast to judge the plan. They are the same number on the great majority of rows, and where they differ the difference is the human.';
COMMENT ON COLUMN ops.forecast_accuracy.units_actual IS
'Realised units_ordered for the (ean, market, month), summed across the market''s marketplaces from brain.sales_traffic_daily. NULL means not yet scored: either the month has not closed, or it closed with fewer than 27 captured days and was deliberately left alone.';
COMMENT ON COLUMN ops.forecast_accuracy.abs_pct_error IS
'Absolute percentage error against units_actual, generated from the two unit columns so it can never disagree with them. NULL when units_actual is NULL or zero: a percentage of zero is not a large error, it is an undefined one, and letting it be infinite would swamp any average.';
COMMENT ON COLUMN ops.forecast_accuracy.bias_pct IS
'Signed percentage error, positive when the forecast was too high. Bias is the number that matters for stock: a model that is 20% out at random costs less than one that is 20% high every month, because the second one is a warehouse full of units. Averaged across a market this is the figure that says whether the damping is pulling the right way.';
COMMENT ON COLUMN ops.forecast_accuracy.method IS
'The method string as published, so an error can be attributed to the tier that produced it. A flat-index cell missing badly is expected; a brand-index cell missing badly is news.';
COMMENT ON COLUMN ops.forecast_accuracy.confidence IS
'The confidence as published, or the literal ''override''. If the high-confidence rows are not measurably more accurate than the medium ones, the confidence rule in 0079 is decorative and should be changed.';
COMMENT ON COLUMN ops.forecast_accuracy.scored_at IS
'When units_actual was written. NULL until the row is scored.';
COMMENT ON COLUMN ops.forecast_accuracy.recorded_at IS
'When the forecast was frozen into this table.';

ALTER TABLE ops.forecast_accuracy ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'operator_readwrite') THEN
    DROP POLICY IF EXISTS operator_readwrite_all ON ops.forecast_accuracy;
    CREATE POLICY operator_readwrite_all ON ops.forecast_accuracy
      FOR ALL TO operator_readwrite USING (true) WITH CHECK (true);
    GRANT SELECT, INSERT, UPDATE, DELETE ON ops.forecast_accuracy TO operator_readwrite;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. ops.record_forecast_accuracy()
--
--    Two jobs, in this order:
--      FREEZE  copy today's published forecast in, ON CONFLICT DO NOTHING so
--              a second run in the same day changes nothing and a row already
--              frozen is never rewritten.
--      SCORE   fill units_actual for months that have closed and that the
--              lake covers, only where it is still NULL.
--
--    Safe to run at any frequency. Running it daily gives an error curve at
--    every horizon; running it monthly gives one point per month.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ops.record_forecast_accuracy()
RETURNS TABLE (
    rows_frozen    INTEGER,
    rows_scored    INTEGER,
    months_scored  INTEGER
)
LANGUAGE plpgsql
SET statement_timeout = '600s'
AS $fn$
#variable_conflict use_column
DECLARE
    v_this_month DATE := date_trunc('month', CURRENT_DATE)::date;
    v_frozen  INTEGER := 0;
    v_scored  INTEGER := 0;
    v_months  INTEGER := 0;
BEGIN
    INSERT INTO ops.forecast_accuracy (
        snapshot_date, ean, asin, market, forecast_month, horizon_months,
        units_forecast, units_baseline, method, confidence
    )
    SELECT s.snapshot_date,
           s.ean,
           s.asin,
           s.market,
           s.forecast_month,
           ((EXTRACT(YEAR  FROM s.forecast_month)
             - EXTRACT(YEAR  FROM date_trunc('month', s.snapshot_date))) * 12
          + (EXTRACT(MONTH FROM s.forecast_month)
             - EXTRACT(MONTH FROM date_trunc('month', s.snapshot_date))))::int,
           s.final_units,
           s.baseline_units,
           s.method,
           s.confidence
    FROM analytics.sales_forecast_current s
    WHERE s.forecast_month >= v_this_month
    ON CONFLICT (snapshot_date, ean, market, forecast_month) DO NOTHING;

    GET DIAGNOSTICS v_frozen = ROW_COUNT;

    -- Months the lake genuinely covers for a market: at least 27 distinct
    -- captured days on at least one of the market's marketplaces. Anything
    -- thinner is a sync gap and scoring it would blame the model for it.
    --
    -- The LEFT JOIN from pending to actual is what makes a SKU that sold
    -- nothing in a covered month score zero rather than stay unscored. A
    -- straight join would quietly leave every stockout NULL, which is the
    -- half of the distribution the model most needs to be judged on.
    WITH mk AS (
        SELECT * FROM brain._marketplace_market_v2()
    ),
    -- The SAME one-EAN-per-ASIN rule brain.refresh_demand_forecast_v2 uses.
    -- If these two ever disagree, realised units land against a different EAN
    -- from the forecast and every affected SKU scores as a total miss.
    sm AS (
        SELECT DISTINCT ON (asin) asin, ean
        FROM brain.sku_master
        WHERE asin IS NOT NULL
        ORDER BY asin, ean
    ),
    covered AS (
        SELECT mk.market,
               date_trunc('month', s.metric_date)::date AS month
        FROM brain.sales_traffic_daily s
        JOIN mk ON mk.marketplace_id = s.marketplace_id
        WHERE s.metric_date < v_this_month
        GROUP BY mk.market, mk.marketplace_id, date_trunc('month', s.metric_date)
        HAVING COUNT(DISTINCT s.metric_date) >= 27
    ),
    pending AS (
        SELECT DISTINCT fa.market, fa.ean, fa.forecast_month AS month
        FROM ops.forecast_accuracy fa
        JOIN covered c ON c.market = fa.market AND c.month = fa.forecast_month
        WHERE fa.units_actual IS NULL
          AND fa.forecast_month < v_this_month
    ),
    actual AS (
        SELECT mk.market,
               sm.ean,
               date_trunc('month', s.metric_date)::date AS month,
               SUM(s.units_ordered)::numeric            AS units
        FROM brain.sales_traffic_daily s
        JOIN mk ON mk.marketplace_id = s.marketplace_id
        JOIN sm ON sm.asin = s.child_asin
        WHERE s.metric_date < v_this_month
          -- Bounded by the oldest month still waiting to be scored, so this
          -- does not re-aggregate the whole lake on every run.
          AND s.metric_date >= (SELECT MIN(month) FROM pending)
        GROUP BY 1, 2, 3
    ),
    scored AS (
        SELECT p.market, p.ean, p.month, COALESCE(a.units, 0) AS units
        FROM pending p
        LEFT JOIN actual a
               ON a.market = p.market AND a.ean = p.ean AND a.month = p.month
    )
    UPDATE ops.forecast_accuracy fa
       SET units_actual = sc.units,
           scored_at    = NOW()
      FROM scored sc
     WHERE fa.units_actual IS NULL
       AND fa.market         = sc.market
       AND fa.ean            = sc.ean
       AND fa.forecast_month = sc.month;

    GET DIAGNOSTICS v_scored = ROW_COUNT;

    SELECT COUNT(DISTINCT forecast_month)
      INTO v_months
      FROM ops.forecast_accuracy
     WHERE units_actual IS NOT NULL;

    RETURN QUERY SELECT v_frozen, v_scored, v_months;
END;
$fn$;

COMMENT ON FUNCTION ops.record_forecast_accuracy() IS
'Freeze the current published forecast into ops.forecast_accuracy, then fill units_actual for every forecast month that has since closed. The freeze is ON CONFLICT DO NOTHING, so a row already frozen is never rewritten and running twice in a day is a no-op. Scoring writes units_actual once and only where it is still NULL, and only for a month the market captured at least 27 distinct days of, so a missed ingest is left unscored rather than recorded as a demand collapse. Realised units come from brain.sales_traffic_daily via the same one-EAN-per-ASIN rule brain.refresh_demand_forecast_v2 uses; a cell with no sales rows in a covered month scores zero, which is a real answer. Returns (rows_frozen, rows_scored, months_scored). Not scheduled: run it from whatever reviews the forecast, daily for an error curve at every horizon or monthly for one point a month.';

INSERT INTO meta.sync_cadence (object, expected_max_hours, note) VALUES
    ('forecast_accuracy', NULL,
     'NULL on purpose, per the rule 0074 sets out: ops.record_forecast_accuracy() is not in any workflow yet, and an object nobody schedules would be permanently red. Give it a budget when it is scheduled and not before. Once scheduled, daily is the useful cadence (it freezes one snapshot per day and scores whatever month has closed), and 30 hours would match demand_forecast_v2, which it reads through analytics.sales_forecast_current.')
ON CONFLICT (object) DO UPDATE
    SET expected_max_hours = EXCLUDED.expected_max_hours,
        note               = EXCLUDED.note,
        updated_at         = now();

-- ---------------------------------------------------------------------------
-- 5. Verify the intent was actually achieved. Raising here rolls the whole
--    migration back. The column contract in particular is checked by name and
--    type because an importer is being written against it in parallel, and a
--    contract that drifts silently is worse than one that never existed.
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  want  TEXT[];
  got   TEXT[];
  miss  TEXT[];
  v_n   INT;
BEGIN
  -- brain.forecast_override: exact column contract.
  want := ARRAY[
    'override_id:uuid',
    'scope:text',
    'scope_value:text',
    'market:text',
    'month_from:date',
    'month_to:date',
    'mode:text',
    'value:numeric',
    'reason:text',
    'created_by:text',
    'expires_on:date',
    'superseded_by:uuid',
    'source_ref:text',
    'created_at:timestamp with time zone'
  ];
  SELECT array_agg(column_name || ':' || data_type ORDER BY column_name)
    INTO got
    FROM information_schema.columns
   WHERE table_schema = 'brain' AND table_name = 'forecast_override';

  SELECT array_agg(w) INTO miss
    FROM unnest(want) w
   WHERE NOT (w = ANY (COALESCE(got, ARRAY[]::TEXT[])));
  IF miss IS NOT NULL THEN
    RAISE EXCEPTION '0080: brain.forecast_override is missing or has retyped: %', array_to_string(miss, ', ');
  END IF;

  -- The NOT NULLs the importer relies on.
  SELECT COUNT(*) INTO v_n
    FROM information_schema.columns
   WHERE table_schema = 'brain' AND table_name = 'forecast_override'
     AND is_nullable = 'NO'
     AND column_name IN ('scope', 'scope_value', 'market', 'month_from', 'month_to',
                         'mode', 'value', 'reason', 'created_by', 'expires_on');
  IF v_n <> 10 THEN
    RAISE EXCEPTION '0080: brain.forecast_override has % of the 10 required NOT NULL columns', v_n;
  END IF;

  -- The CHECKs the contract names.
  SELECT COUNT(*) INTO v_n
    FROM pg_constraint
   WHERE conrelid = 'brain.forecast_override'::regclass
     AND contype = 'c'
     AND conname IN ('forecast_override_scope_check',
                     'forecast_override_market_check',
                     'forecast_override_mode_check',
                     'forecast_override_value_check',
                     'forecast_override_absolute_is_sku_only',
                     'forecast_override_month_order_check',
                     'forecast_override_month_from_first_check',
                     'forecast_override_month_to_first_check');
  IF v_n <> 8 THEN
    RAISE EXCEPTION '0080: brain.forecast_override carries % of its 8 named CHECK constraints', v_n;
  END IF;

  -- analytics.sales_forecast_current: the published column list.
  want := ARRAY['ean', 'asin', 'market', 'forecast_month', 'baseline_units',
                'override_factor', 'final_units', 'asp_native', 'currency_code',
                'final_revenue_native', 'final_revenue_gbp', 'method', 'confidence',
                'asp_source', 'fx_rate_date', 'override_id', 'override_reason',
                'override_created_by', 'snapshot_date'];
  SELECT array_agg(column_name ORDER BY column_name)
    INTO got
    FROM information_schema.columns
   WHERE table_schema = 'analytics' AND table_name = 'sales_forecast_current';

  SELECT array_agg(w) INTO miss
    FROM unnest(want) w
   WHERE NOT (w = ANY (COALESCE(got, ARRAY[]::TEXT[])));
  IF miss IS NOT NULL THEN
    RAISE EXCEPTION '0080: analytics.sales_forecast_current is missing: %', array_to_string(miss, ', ');
  END IF;

  -- ops.forecast_accuracy: the columns the brief names, plus RLS.
  want := ARRAY['snapshot_date', 'ean', 'asin', 'market', 'forecast_month',
                'horizon_months', 'units_forecast', 'units_actual',
                'abs_pct_error', 'bias_pct', 'recorded_at'];
  SELECT array_agg(column_name ORDER BY column_name)
    INTO got
    FROM information_schema.columns
   WHERE table_schema = 'ops' AND table_name = 'forecast_accuracy';

  SELECT array_agg(w) INTO miss
    FROM unnest(want) w
   WHERE NOT (w = ANY (COALESCE(got, ARRAY[]::TEXT[])));
  IF miss IS NOT NULL THEN
    RAISE EXCEPTION '0080: ops.forecast_accuracy is missing: %', array_to_string(miss, ', ');
  END IF;

  -- RLS on both new tables, which is what check:migrations enforces anyway.
  SELECT COUNT(*) INTO v_n
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE ((n.nspname = 'brain' AND c.relname = 'forecast_override')
       OR (n.nspname = 'ops'   AND c.relname = 'forecast_accuracy'))
     AND c.relrowsecurity;
  IF v_n <> 2 THEN
    RAISE EXCEPTION '0080: RLS is enabled on only % of the 2 new tables', v_n;
  END IF;

  IF to_regprocedure('ops.record_forecast_accuracy()') IS NULL THEN
    RAISE EXCEPTION '0080: ops.record_forecast_accuracy() was not created';
  END IF;

  SELECT COUNT(*) INTO v_n FROM meta.sync_cadence WHERE object = 'forecast_accuracy';
  IF v_n <> 1 THEN
    RAISE EXCEPTION '0080: meta.sync_cadence has no forecast_accuracy row';
  END IF;
END $$;

INSERT INTO meta.migration_history (filename)
VALUES ('0080_forecast_override_and_sales_forecast_current.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
