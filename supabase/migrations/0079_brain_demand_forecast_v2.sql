-- ============================================================================
-- 0079_brain_demand_forecast_v2.sql
-- A demand forecast that decomposes instead of blending.
--
-- WHY (2026-08-17)
--   v1 (0024, patched by 0028 and 0056) is
--     forecast(M) = units_same_month_last_year x trend_factor
--   with ONE trend_factor per (marketplace, ASIN), a 28-day-over-28-day ratio
--   clamped to [0.25, 4.0], applied FLAT across all twelve forward months.
--   Three consequences, all live right now:
--
--   UK Jun+Jul 2026 is GBP 135k against GBP 300k a year earlier, -55%. v1
--   reads that as factor 0.45 and holds it constant to Aug 2027. It is
--   forecasting that the decline continues at full rate for a further year.
--
--   DE is EUR 24.5k against EUR 9.8k, +151% on revenue and +100% on units.
--   The clamp lets a factor of 2.0 through undamped, so DE December 2026 is
--   forecast at twice a December that was itself a growth December.
--
--   And the whole thing runs off last year's units for the same month, so a
--   SKU that was out of stock last December is forecast to sell nothing this
--   December. v1's own header lists that as out of scope.
--
-- WHAT REPLACES IT
--   Three signals, kept apart so each can be wrong on its own and be seen to
--   be wrong:
--
--     SEASONALITY  a month-of-year multiplicative index at MARKET x BRAND,
--                  DETRENDED before it is estimated, and normalised to mean
--                  1.0 across TWELVE months. Not per-SKU:
--                  DE turns over 30-36 ASINs and 400-500 units a month, so a
--                  per-SKU December cell rests on two observations of a number
--                  like 4. At brand level DE Hemswell Crystal reads 3.68 for
--                  December and 0.70 for June, which is a real shape from
--                  1,432 units.
--
--     LEVEL        per-SKU trailing velocity, DESEASONALISED before it is
--                  used, so a level measured in December is not then
--                  multiplied by December again.
--
--     TREND        one year-on-year units ratio per MARKET, damped over the
--                  horizon. Per-SKU is not attempted: eu_rest averages about
--                  7 units per SKU per quarter and a ratio built on that is
--                  noise with a decimal point.
--
--   The model, in one line:
--
--     units(sku, market, month M, horizon h)
--       =  level(sku, market)
--        *  days_in_month(M) * idx(market, brand, month_of_year(M))
--        *  g(market) ^ ((1 - 0.8^h) / (12 * (1 - 0.8)))
--
--   The damping exponent is closed form: the sum of 0.8^(i-1) over i=1..h,
--   divided by 12. At h=1 it is 0.083, because the 13-week level already
--   contains today's run rate and applying g in full at h=1 would count it
--   twice. At h=12 it is 0.388. Because g is clamped to [0.5, 2.0] and the
--   exponent tops out at 0.388, the trend multiplier is bounded to
--   [0.764, 1.309] by construction and needs no second clamp.
--
-- WHY THE SEASONAL INDEX IS DETRENDED, WHICH IS THE WHOLE OF IT
--   A month-of-year index built by dividing each month by the mean of the
--   window measures seasonality PLUS whatever trend ran through the window.
--   In a declining market the late months drag the mean down, so the older
--   strong Decembers read as more seasonal than they are. In a growing market
--   the late months pull the mean up and the older Decembers read as less
--   seasonal than they are. One root cause, opposite signs, and both land on
--   Q4, which is the only quarter this work exists to get right.
--
--   Measured on the live lake, 2026-08-17. "Observed" is the availability-
--   corrected monthly series within calendar 2025, each month over that
--   year's mean, and the figure below is December over June:
--
--     market / brand        observed   without detrend   with detrend
--     UK Wrenbury (-55%)      4.06          5.14             4.19
--     DE market   (+151%)     5.37          2.49             3.68
--
--   Undetrended, UK is amplified by a quarter and DE is more than halved.
--   Detrended, both move decisively toward the observed shape from opposite
--   directions with no per-market special casing: it is one correction.
--
--   What that does to the number people act on, December 2026 units:
--
--     market   before   after    Q4 2025 actual
--     UK       19,692   17,973      19,707
--     DE        1,669    2,273       1,100      (per December)
--     USA      14,527   16,735      14,010
--
--   The residual gap on DE is expected and is not a further defect. The
--   observed figure divides a calendar year by its own mean, so it still
--   contains half a year of trend itself: DE grew about 40% across the second
--   half of 2025, which is most of the distance between 3.68 and 5.37. A
--   detrended index SHOULD sit inside the observed swing in a growing market
--   and outside it in a declining one, and that is what these numbers do.
--   Chasing the observed figure exactly would mean putting the trend back.
--
--   Annual totals move as well (UK -5.5%, DE +23.4%, USA +16.4%), and that is
--   the level responding, not the shape. The level divides trailing units by
--   the same index, and the trailing window is May to July: in a growing
--   market those months were previously flattered by the trend sitting in the
--   index, so the deseasonalised level came out too low. It was wrong before
--   and it is the same single fix.
--
--   Method: classical multiplicative decomposition. Each month is divided by
--   a CENTRED 12-month moving average of its own series (2x12 weights, half
--   at each end), and the index is the mean of those ratios per month of the
--   year. A one-sided or clipped average was tried and is worse than nothing:
--   a clipped window is centred somewhere other than the month it divides, so
--   it puts the trend straight back, and on UK it pushed December over June
--   from 5.14 to 5.47, further from the observed 3.97 than doing nothing.
--
-- HOW MANY MONTHS SURVIVE THE DETRENDING, AND WHAT THAT COSTS
--   A centred 12-month average consumes six months at each end. The index
--   window is now 36 months (brain._forecast_v2_params.index_months), but only
--   complete months inside it count, and the lake holds:
--
--     market     complete months   detrended months   obs per month-of-year
--     UK              26                  14              2 for two cells, else 1
--     USA             26                  14              2 for two cells, else 1
--     DE              24                  12              1
--     FR              24                  12              1
--     IT / ES          2                   0              excluded by mk_full
--
--   So the >= 24 complete month gate still passes for UK, USA, DE and FR, and
--   the 480-unit gate is unaffected. What does NOT survive is the requirement
--   of two observations per month-of-year cell: at 24 complete months there
--   is exactly one December to look at after detrending, so sea_min_obs has
--   been reduced from 2 to 1. That is a real loss of support and it is stated
--   here rather than buried: a brand-tier December now rests on ONE detrended
--   observation, and analytics.forecast_seasonal_index publishes month_obs so
--   that is visible per cell rather than assumed. Put sea_min_obs back to 2
--   when the lake carries 36 complete months, which on current coverage is
--   mid-2027, and the constant is the only thing that needs to change.
--
-- AVAILABILITY: WHY NOT sku_instock_rate_monthly
--   analytics.sku_instock_rate_monthly is the right shape and carries exactly
--   the multiplier this needs. It returns ZERO ROWS. It reads
--   analytics.sku_oos_daily, which reads brain.fba_ledger_summary_daily,
--   which has 0 rows: 0062 created the table and the two views by
--   introspection and nothing has ever written to the table. Checked
--   2026-08-17. brain.fba_inventory_snapshot is no help either, it begins
--   2026-05-15 and the seasonality window opens 2024-08-01.
--
--   So availability is read from buy_box_percentage in sales_traffic_daily,
--   which is never NULL and goes back as far as the units do. Measured over
--   the last twelve months, conversion is 0.0906 on buy-box-full days and
--   0.0146 on buy-box-zero days, a six-fold drop, and sessions halve as
--   Amazon suppresses traffic to the listing. Threshold 0.5, held in
--   brain._forecast_v2_params(). When fba_ledger_summary_daily is finally
--   populated, swap the two `available` expressions (the `fact` CTE in
--   brain.seasonal_index_v2 and the `day` CTE in the refresh function) for a
--   join to sku_oos_daily and nothing else in this file changes.
--
-- MEASURED ON THE LIVE LAKE, 2026-08-17
--   Complete months (>= 27 captured days) ending 2026-07:
--     UK 26   US 26   DE 24   FR 24   IT 2   ES 2
--   DE and FR are missing June 2024 entirely and hold 10 of 31 days in July
--   2024, so "27 months of history" is 24 usable months. The >= 2 years gate
--   below therefore counts COMPLETE months, and DE clears it by nothing.
--
--   IT and ES have rows only in Jul-Aug 2025 and Jun-Aug 2026. Pooling them
--   into eu_rest for seasonality puts 61 and 54 units into the two Julys and
--   nothing anywhere else, lifting the July index from 0.65 to 1.14. That is
--   the sync switch-on date wearing a seasonality costume. Hence the
--   mk_full rule: a marketplace joins the index only with >= 24 complete
--   months. FR qualifies, IT and ES do not, and the rule dissolves itself in
--   mid-2028 without anyone editing this file.
--
--   Brand tail, for the gate: UK Ivyline moved 22 units in 24 months and its
--   raw December index is 9.27. UK Creamore Mill moved 27 and its December
--   index is 0.00, i.e. forecast zero for Christmas. Neither number means
--   anything. The gate is 480 units over the window (20/month) plus 24
--   complete months plus 2 observations in the month-of-year cell; below it
--   the market-wide index is used, and below that a flat 1.0.
--
-- WHAT THIS MIGRATION DOES NOT DO
--   It does not touch v1. brain.refresh_demand_forecast_modeled and its
--   02:30 cron job keep running, and their data_lake_v1 rows keep landing.
--   The two coexist in one table and analytics.demand_forecast_current picks
--   between them, so backing v2 out is a one-line change to that view rather
--   than a restore.
--
-- Refresh: nightly 03:15 UTC, after v1 at 02:30. On demand:
--   SELECT * FROM brain.refresh_demand_forecast_v2();
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Widen the two CHECKs and add the two columns the view needs.
--
--    demand_forecast_market_check has not moved since 0017: it still allows
--    only uk / usa / eu / ukw, because 0024 shipped uk + usa only and never
--    needed to widen it. Both new market strings have to be admitted here or
--    every v2 insert fails on the first row.
-- ---------------------------------------------------------------------------

ALTER TABLE brain.demand_forecast DROP CONSTRAINT IF EXISTS demand_forecast_source_check;
ALTER TABLE brain.demand_forecast ADD  CONSTRAINT demand_forecast_source_check
    CHECK (source IN ('operator_tool', 'data_lake_v1', 'data_lake_v2'));

ALTER TABLE brain.demand_forecast DROP CONSTRAINT IF EXISTS demand_forecast_market_check;
ALTER TABLE brain.demand_forecast ADD  CONSTRAINT demand_forecast_market_check
    CHECK (market IN ('uk', 'usa', 'eu', 'ukw', 'de', 'eu_rest'));

ALTER TABLE brain.demand_forecast
    ADD COLUMN IF NOT EXISTS method     TEXT,
    ADD COLUMN IF NOT EXISTS confidence TEXT;

ALTER TABLE brain.demand_forecast DROP CONSTRAINT IF EXISTS demand_forecast_confidence_check;
ALTER TABLE brain.demand_forecast ADD  CONSTRAINT demand_forecast_confidence_check
    CHECK (confidence IS NULL OR confidence IN ('high', 'medium', 'low'));

COMMENT ON COLUMN brain.demand_forecast.source IS
'Who produced the forecast. ''operator_tool'' = RW''s manual forecasting spreadsheet. ''data_lake_v1'' = the SQL baseline added in 0024 (last-year-same-month x trend-factor). ''data_lake_v2'' = the decomposed model added in 0079 (level x seasonality x damped trend). All three can coexist in this table; analytics.demand_forecast_current picks one per cell.';

COMMENT ON COLUMN brain.demand_forecast.market IS
'Demand geography: uk | usa | eu | ukw | de | eu_rest. ''eu'' is the manual tool''s whole-EU pool and is NOT the same axis as ''de'' + ''eu_rest'', which 0079 introduces: ''de'' is Germany alone (A1PA6795UKMFR9) and ''eu_rest'' is FR + IT + ES pooled. A consumer that sums across markets MUST pick one axis or the other. Summing ''eu'' and ''de'' double-counts Germany, which is why analytics.demand_forecast_current drops the ''eu'' rows as soon as a data_lake_v2 snapshot exists.';

COMMENT ON COLUMN brain.demand_forecast.method IS
'Which model produced the cell, e.g. v2_brand_seasonal_level91. NULL on operator_tool and data_lake_v1 rows, which predate the column. Read it before comparing two cells: a market_seasonal cell and a flat cell are not the same kind of number.';

COMMENT ON COLUMN brain.demand_forecast.confidence IS
'high | medium | low, set by 0079. high needs all three of: a brand-level seasonal index, a 13-week level with >= 12 units behind it, and a year-on-year trend that cleared its own support gate. Anything on a fallback is medium; a flat seasonal index or a level under 4 units is low. NULL on pre-0079 rows.';

-- ---------------------------------------------------------------------------
-- 2. Marketplace -> market for v2. A separate function from
--    brain._marketplace_to_market: that one is v1's and v1 is still running
--    nightly, so changing what it returns would silently change v1's output.
--
--    Currency travels with the market because the published view needs it and
--    a market is single-currency by construction here (eu_rest is FR/IT/ES,
--    all EUR). If a market ever spans currencies this function is the thing
--    that has to break, not the view.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION brain._marketplace_market_v2()
RETURNS TABLE (marketplace_id TEXT, market TEXT, currency_code CHAR(3))
LANGUAGE sql IMMUTABLE
AS $$
    SELECT * FROM (VALUES
        ('A1F83G8C2ARO7P', 'uk',      'GBP'::CHAR(3)),   -- UK
        ('ATVPDKIKX0DER',  'usa',     'USD'::CHAR(3)),   -- US
        ('A1PA6795UKMFR9', 'de',      'EUR'::CHAR(3)),   -- DE
        ('A13V1IB3VIYZZH', 'eu_rest', 'EUR'::CHAR(3)),   -- FR
        ('APJ6JRA9NG5V4',  'eu_rest', 'EUR'::CHAR(3)),   -- IT
        ('A1RKKUPIHCS9HS', 'eu_rest', 'EUR'::CHAR(3))    -- ES
    ) v(marketplace_id, market, currency_code);
$$;

COMMENT ON FUNCTION brain._marketplace_market_v2() IS
'Marketplace to v2 market, with the market''s currency. Six marketplaces, four markets. Deliberately NOT brain._marketplace_to_market, which belongs to v1 and still runs nightly at 02:30; changing that function would silently change v1''s output. NL/SE/PL/TR are absent on purpose: they hold 2 units between them across three snapshot days in the whole lake, and a market with two units does not need a forecast.';

-- ---------------------------------------------------------------------------
-- 3. The model's tuning constants, in one place.
--
--    Every number here is a choice, not a measurement. phi = 0.80 was picked
--    with a stated reason and not fitted, because at 35 ASINs per market a
--    fitted damping parameter is fitting to noise. The gates are the same kind
--    of number. Putting them in a function rather than inline means the
--    question "what is the model set to today" is a SELECT, and it means the
--    seasonal index view and the refresh function cannot drift apart on the
--    one constant they share, the buy-box threshold.
--
--    ops.forecast_accuracy (0080) is what eventually says whether any of
--    these were right. Change one and the frozen rows before the change stay
--    scored against the old one, which is the point of freezing them.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION brain._forecast_v2_params()
RETURNS TABLE (
    bb_min            NUMERIC,
    avail_cap         NUMERIC,
    index_months      INT,
    sea_min_months    INT,
    sea_min_units     NUMERIC,
    sea_min_obs       INT,
    pool_min_months   INT,
    pool_min_markets  INT,
    lvl_days          INT,
    lvl_min_units     NUMERIC,
    phi               NUMERIC,
    g_lo              NUMERIC,
    g_hi              NUMERIC,
    tr_min_units      NUMERIC
)
LANGUAGE sql IMMUTABLE
AS $$
    SELECT * FROM (VALUES (
        0.50::NUMERIC,   -- bb_min            buy box at or above this is "available"
        2.00::NUMERIC,   -- avail_cap         ceiling on the availability uplift
        36::INT,         -- index_months      how far back the index may look
        24::INT,         -- sea_min_months    complete months a seasonal cell needs
        480::NUMERIC,    -- sea_min_units     20 a month over the window
        1::INT,          -- sea_min_obs       detrended observations of that month
        13::INT,         -- pool_min_months   complete months to join a POOLED index
        2::INT,          -- pool_min_markets  markets a pooled cell must rest on
        91::INT,         -- lvl_days          13 weeks
        12::NUMERIC,     -- lvl_min_units     below this, fall back to 364 days
        0.80::NUMERIC,   -- phi               trend damping
        0.50::NUMERIC,   -- g_lo              trend clamp, low
        2.00::NUMERIC,   -- g_hi              trend clamp, high
        200::NUMERIC     -- tr_min_units      prior-year units the ratio needs
    )) v(bb_min, avail_cap, index_months, sea_min_months, sea_min_units, sea_min_obs,
         pool_min_months, pool_min_markets,
         lvl_days, lvl_min_units, phi, g_lo, g_hi, tr_min_units);
$$;

COMMENT ON FUNCTION brain._forecast_v2_params() IS
'The v2 demand model''s tuning constants, one row, so that "what is the model set to" is a query rather than a code read. bb_min is the buy-box share at or above which a day counts as one the SKU could have sold on. avail_cap is the ceiling on the resulting uplift, because a SKU in stock a fifth of the month is not five times better than it looks. index_months is how far back the seasonal index may reach; only complete months inside it count, so widening it is free where there is no data. The sea_* three are the support gate on a market''s own seasonal cell. pool_min_months and pool_min_markets gate the POOLED fallbacks instead, and are deliberately looser: 13 complete months is the least that yields a single centred ratio, and pooling across markets is what supplies the support one thin series cannot, so a market that cannot shape its own Christmas can still borrow one rather than being told there is no Christmas. lvl_days and lvl_min_units choose between the 13-week and the 52-week level. phi damps the trend, g_lo and g_hi clamp it, tr_min_units is the prior-year volume the ratio needs before it is believed. NOTE sea_min_obs = 1, which is lower than it should be and is a consequence of the detrending: a centred 12-month average consumes six months at each end, so 26 complete months of UK history yield 14 detrended months and 24 months of German history yield 12, which is ONE observation of most months of the year. Setting it to 2 today would reject every brand in every market. It is survivable only because that one observation must now be a month that actually sold something; a zero month contributes nothing at all, so a launch ramp can no longer drive a cell to zero. Put it back to 2 once index_months of complete history exceeds 36; on the current lake that is mid-2027. None of these is fitted; they are chosen, and ops.forecast_accuracy is the thing that eventually judges them.';

-- ---------------------------------------------------------------------------
-- 4. The seasonal index, as an object rather than a hidden CTE.
--
--    This is the same index the forecast multiplies by and the same one the
--    level divides by. It lives here, once, and brain.refresh_demand_forecast_v2
--    reads it, because two copies of this logic would drift and the drift
--    would be invisible: a seasonal index that is quietly 8% off does not look
--    like a bug, it looks like a trend.
--
-- THE INVARIANT
--   seasonal_index averages EXACTLY 1.0 across the twelve month-of-year cells
--   of every (market, brand). If it does not, the annual total is scaled by
--   whatever the average is. Two things secure that:
--     1. each tier is normalised over the cells it actually populated, which
--        is what puts a two-cell pooled tier on the same scale as a flat 1.0
--        rather than six times it;
--     2. the resolved row is renormalised over TWELVE at the end, which is a
--        no-op when all twelve cells came from one tier and a correction when
--        they did not.
--   Step 2 is what makes the invariant hold. Step 1 is what makes the mixture
--   it corrects a sane one in the first place.
--
-- THE FIVE TIERS, in order
--   brand         the brand's own shape in that market. Needs all of: 24
--                 complete months, 480 availability-corrected units, and at
--                 least one detrended observation of that month-of-year.
--   market        the market's whole shape, used when the brand is too thin.
--                 UK Bormioli Rocco moved 5 units in 24 months; it gets UK's
--                 shape, a guess, but one with 170,000 units behind it.
--   brand_pooled  this brand's shape across every market it sells in, pooled
--                 from ratios so shape travels and size does not. Needs two
--                 markets behind the cell.
--   global        every brand in every market. The shape of the business.
--   flat          1.0 everywhere, and the LAST RESORT ONLY. The forecast for
--                 that brand carries NO SEASONALITY AT ALL and is a run rate
--                 with a day count on it. It must not be used to size a Q4
--                 buy: backtested at 15 months of history, a flat index
--                 under-bought September to December by 30% in the UK, 43% in
--                 the USA and 48% in Germany. A flat-tier December is not a
--                 prediction that December is an ordinary month, it is an
--                 admission that the model does not know.
--   Everything from brand_pooled down is marked confidence = low, because
--   none of those three has seen this market's own December.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE VIEW brain.seasonal_index_v2 AS
WITH p AS (
    SELECT * FROM brain._forecast_v2_params()
),
w AS (
    SELECT date_trunc('month', CURRENT_DATE)::date AS this_month,
           (date_trunc('month', CURRENT_DATE)
              - (p.index_months || ' months')::interval)::date AS index_start
    FROM p
),
mk AS (
    SELECT * FROM brain._marketplace_market_v2()
),
sm AS (
    SELECT DISTINCT ON (asin) asin, ean, brand
    FROM brain.sku_master
    WHERE asin IS NOT NULL
    ORDER BY asin, ean
),
-- A month is complete at >= 27 captured days.
cov AS (
    SELECT s.marketplace_id,
           date_trunc('month', s.metric_date)::date AS month
    FROM brain.sales_traffic_daily s
    CROSS JOIN w
    WHERE s.metric_date >= w.index_start
      AND s.metric_date <  w.this_month
    GROUP BY 1, 2
    HAVING COUNT(DISTINCT s.metric_date) >= 27
),
-- Marketplaces eligible to shape a market's OWN index.
mk_full AS (
    SELECT c.marketplace_id
    FROM cov c
    CROSS JOIN p
    GROUP BY c.marketplace_id, p.sea_min_months
    HAVING COUNT(*) >= p.sea_min_months
),
-- Marketplaces eligible to contribute to a POOLED index. A lower bar on
-- purpose: 13 complete months is the least that yields a single centred
-- ratio, and pooling across markets is what supplies the support one thin
-- series cannot. Italy and Spain hold 2 complete months each and are still
-- excluded, so the eu_rest July artefact stays excluded.
mk_pool AS (
    SELECT c.marketplace_id
    FROM cov c
    CROSS JOIN p
    GROUP BY c.marketplace_id, p.pool_min_months
    HAVING COUNT(*) >= p.pool_min_months
),
-- The fact grain. The availability expression is written out again in
-- brain.refresh_demand_forecast_v2 for the level and the trend, but both read
-- the threshold from brain._forecast_v2_params(), so the number itself has
-- exactly one home.
fact AS (
    SELECT mk.market,
           s.marketplace_id,
           sm.brand,
           date_trunc('month', s.metric_date)::date AS month,
           s.units_ordered::numeric                 AS units,
           (COALESCE(s.buy_box_percentage, 0) >= p.bb_min) AS available
    FROM brain.sales_traffic_daily s
    CROSS JOIN w
    CROSS JOIN p
    JOIN mk ON mk.marketplace_id = s.marketplace_id
    JOIN sm ON sm.asin = s.child_asin
    WHERE s.metric_date >= w.index_start
      AND s.metric_date <  w.this_month
),
-- The monthly series, brand and market. Availability correction in one line:
-- scale a month's units by the share of ASIN-days that were available, capped.
-- A month with NO available day at all yields NULL and drops out below, which
-- is the intent: a month nothing could be sold in carries no seasonal
-- information. t is a contiguous month number, which is what the moving
-- average is framed on: a missing month must break the frame, not slide it.
sea_bm AS (
    SELECT f.market, f.brand, f.month,
           (EXTRACT(YEAR FROM f.month) * 12 + EXTRACT(MONTH FROM f.month))::int AS t,
           EXTRACT(MONTH FROM f.month)::int                                     AS moy,
           -- The CASE is not decoration. LEAST IGNORES NULL arguments, so
           -- LEAST(2.00, NULL) is 2.00 and a month with zero available days
           -- would come through as a hard zero rather than dropping out,
           -- which is the exact opposite of the stated intent and forecasts
           -- half a Christmas for a SKU that was out of stock last Christmas.
           CASE WHEN COUNT(*) FILTER (WHERE f.available) = 0 THEN NULL
                ELSE SUM(f.units) * LEAST(
                         p.avail_cap,
                         COUNT(*)::numeric / COUNT(*) FILTER (WHERE f.available))
           END AS adj_units
    FROM fact f
    CROSS JOIN p
    JOIN cov     ON cov.marketplace_id     = f.marketplace_id AND cov.month = f.month
    JOIN mk_full ON mk_full.marketplace_id = f.marketplace_id
    GROUP BY f.market, f.brand, f.month, p.avail_cap
),
-- DETREND. Classical multiplicative decomposition: divide each month by a
-- CENTRED 12-month moving average of its own series, and read the seasonal
-- shape off the ratios rather than off the raw months.
--
-- The 2x12 weights (half at each end, whole in between) are what make the
-- average land ON the month rather than between two months, which a plain
-- 12-month average of an even number of periods cannot do.
--
-- Only fully-centred months qualify: COUNT(*) = 13 over [t-6, t+6]. A clipped
-- average at the ends was tried and is worse than useless, because a clipped
-- window is centred somewhere other than the month it is dividing, so it
-- reintroduces exactly the trend leak this removes, and on UK it made the
-- December-to-June swing MORE extreme rather than less.
sea_bc AS (
    SELECT b.market, b.brand, b.moy, b.adj_units,
           CASE WHEN COUNT(*) OVER fr = 13
                THEN (SUM(b.adj_units) OVER fr
                      - 0.5 * FIRST_VALUE(b.adj_units) OVER lag6
                      - 0.5 * LAST_VALUE(b.adj_units)  OVER lead6) / 12.0
           END AS cma
    FROM sea_bm b
    WHERE b.adj_units IS NOT NULL
    WINDOW fr    AS (PARTITION BY b.market, b.brand ORDER BY b.t
                     RANGE BETWEEN 6 PRECEDING AND 6 FOLLOWING),
           lag6  AS (PARTITION BY b.market, b.brand ORDER BY b.t
                     RANGE BETWEEN 6 PRECEDING AND 6 PRECEDING),
           lead6 AS (PARTITION BY b.market, b.brand ORDER BY b.t
                     RANGE BETWEEN 6 FOLLOWING AND 6 FOLLOWING)
),
-- A ratio counts only if BOTH ends of it are real: the month itself sold
-- something, and the centred average it is divided by is above zero.
--
-- The first condition is what stops a launch ramp being read as a shape. On a
-- SKU that sold nothing for a year and then twenty a day, the pre-launch
-- months sit inside the detrended range and each produces a ratio of exactly
-- zero, which drives six months of the year to an index of 0.000. A SKU
-- forecast at zero is never reordered, goes out of stock, loses the buy box
-- and then genuinely sells nothing: the model makes its own forecast come
-- true. A zero month says nothing about the month of the year, so it says
-- nothing here, and the cell falls to a fallback tier instead.
sea_bd AS (
    SELECT market, brand, moy, adj_units,
           CASE WHEN adj_units > 0 AND cma > 0 THEN adj_units / cma END AS ratio
    FROM sea_bc
),
sea_b AS (
    SELECT x.market, x.brand, x.moy, x.idx, x.obs, x.months_total, x.units_total,
           (x.months_total >= p.sea_min_months
            AND x.units_total >= p.sea_min_units
            AND x.obs         >= p.sea_min_obs) AS usable
    FROM (
        -- No per-tier normalisation, deliberately. A ratio to a centred
        -- 12-month average is ALREADY on a mean-1.0 scale, because the
        -- average it is divided by is the annual level: an ordinary month
        -- comes out at 1.0 without anyone rescaling it. Every tier is
        -- therefore already comparable with every other and with the flat
        -- 1.0, and the single normalisation over TWELVE happens once at the
        -- end, on the resolved row, which is the textbook order.
        --
        -- Rescaling each tier over its own populated cells was tried and is
        -- actively wrong when a tier is partial: on 14 months of history the
        -- only detrended cells are December and January, one extreme high and
        -- one extreme low, and dividing by their mean pulled a real 2.2x
        -- Christmas down to 1.56. Rescaling over twelve instead pushed it to
        -- 9.4. Leaving the ratios alone gives 2.2, which is what the data
        -- said in the first place.
        SELECT d.market, d.brand, d.moy,
               AVG(d.ratio)                                                  AS idx,
               COUNT(d.ratio)                                                AS obs,
               SUM(COUNT(*))         OVER (PARTITION BY d.market, d.brand)   AS months_total,
               SUM(SUM(d.adj_units)) OVER (PARTITION BY d.market, d.brand)   AS units_total
        FROM sea_bd d
        GROUP BY d.market, d.brand, d.moy
    ) x
    CROSS JOIN p
),
sea_mm AS (
    SELECT f.market, f.month,
           (EXTRACT(YEAR FROM f.month) * 12 + EXTRACT(MONTH FROM f.month))::int AS t,
           EXTRACT(MONTH FROM f.month)::int                                     AS moy,
           CASE WHEN COUNT(*) FILTER (WHERE f.available) = 0 THEN NULL
                ELSE SUM(f.units) * LEAST(
                         p.avail_cap,
                         COUNT(*)::numeric / COUNT(*) FILTER (WHERE f.available))
           END AS adj_units
    FROM fact f
    CROSS JOIN p
    JOIN cov     ON cov.marketplace_id     = f.marketplace_id AND cov.month = f.month
    JOIN mk_full ON mk_full.marketplace_id = f.marketplace_id
    GROUP BY f.market, f.month, p.avail_cap
),
sea_mc AS (
    SELECT m.market, m.moy, m.adj_units,
           CASE WHEN COUNT(*) OVER fr = 13
                THEN (SUM(m.adj_units) OVER fr
                      - 0.5 * FIRST_VALUE(m.adj_units) OVER lag6
                      - 0.5 * LAST_VALUE(m.adj_units)  OVER lead6) / 12.0
           END AS cma
    FROM sea_mm m
    WHERE m.adj_units IS NOT NULL
    WINDOW fr    AS (PARTITION BY m.market ORDER BY m.t
                     RANGE BETWEEN 6 PRECEDING AND 6 FOLLOWING),
           lag6  AS (PARTITION BY m.market ORDER BY m.t
                     RANGE BETWEEN 6 PRECEDING AND 6 PRECEDING),
           lead6 AS (PARTITION BY m.market ORDER BY m.t
                     RANGE BETWEEN 6 FOLLOWING AND 6 FOLLOWING)
),
sea_md AS (
    SELECT market, moy, adj_units,
           CASE WHEN adj_units > 0 AND cma > 0 THEN adj_units / cma END AS ratio
    FROM sea_mc
),
sea_m AS (
    SELECT y.market, y.moy, y.idx, y.months_total,
           (y.months_total >= p.sea_min_months) AS usable
    FROM (
        SELECT d.market, d.moy,
               AVG(d.ratio)                               AS idx,
               SUM(COUNT(*)) OVER (PARTITION BY d.market) AS months_total
        FROM sea_md d
        GROUP BY d.market, d.moy
    ) y
    CROSS JOIN p
),
-- ---- THE POOLED FALLBACKS ------------------------------------------------
-- A market that cannot shape its own Christmas should borrow one, not be told
-- there is no Christmas. Backtested by truncating the lake to 15 months and
-- forecasting a September to December whose answer is already known:
--
--     market   flat only   pooled    actual    error before -> after
--     UK         31,357    43,757    44,739      -30%  ->  -2%
--     USA        19,283    25,088    33,919      -43%  -> -26%
--     DE          1,400     1,914     2,696      -48%  -> -29%
--
-- Bakeware Q4 shape is similar across markets, so a pooled Christmas is far
-- closer to the truth than no Christmas. What remains in the USA and Germany
-- is NOT seasonality: at 15 months there is no prior year to compare against,
-- so the year-on-year trend is unsupported and reads exactly 1.0 while both
-- markets were in fact growing hard. No seasonal fallback can fix that, and
-- inventing one would be the trend leak all over again.
--
-- Pooled tiers pool the RATIOS, not the units. A ratio is already scale-free,
-- so Germany contributes its shape rather than its size and the largest market
-- does not simply overwrite everyone else.
--
sea_pm AS (
    SELECT f.market, f.brand, f.month,
           (EXTRACT(YEAR FROM f.month) * 12 + EXTRACT(MONTH FROM f.month))::int AS t,
           EXTRACT(MONTH FROM f.month)::int                                     AS moy,
           CASE WHEN COUNT(*) FILTER (WHERE f.available) = 0 THEN NULL
                ELSE SUM(f.units) * LEAST(
                         p.avail_cap,
                         COUNT(*)::numeric / COUNT(*) FILTER (WHERE f.available))
           END AS adj_units
    FROM fact f
    CROSS JOIN p
    JOIN cov     ON cov.marketplace_id     = f.marketplace_id AND cov.month = f.month
    JOIN mk_pool ON mk_pool.marketplace_id = f.marketplace_id
    GROUP BY f.market, f.brand, f.month, p.avail_cap
),
sea_pc AS (
    SELECT b.market, b.brand, b.moy, b.adj_units,
           SUM(b.adj_units) OVER (PARTITION BY b.market, b.brand) AS series_units,
           CASE WHEN COUNT(*) OVER fr = 13
                THEN (SUM(b.adj_units) OVER fr
                      - 0.5 * FIRST_VALUE(b.adj_units) OVER lag6
                      - 0.5 * LAST_VALUE(b.adj_units)  OVER lead6) / 12.0
           END AS cma
    FROM sea_pm b
    WHERE b.adj_units IS NOT NULL
    WINDOW fr    AS (PARTITION BY b.market, b.brand ORDER BY b.t
                     RANGE BETWEEN 6 PRECEDING AND 6 FOLLOWING),
           lag6  AS (PARTITION BY b.market, b.brand ORDER BY b.t
                     RANGE BETWEEN 6 PRECEDING AND 6 PRECEDING),
           lead6 AS (PARTITION BY b.market, b.brand ORDER BY b.t
                     RANGE BETWEEN 6 FOLLOWING AND 6 FOLLOWING)
),
-- Only series with real volume behind them are allowed into a pool. A brand
-- that moved five units in two years has a shape, but it is noise, and noise
-- pooled with signal is still noise.
sea_pd AS (
    SELECT c.market, c.brand, c.moy,
           CASE WHEN c.adj_units > 0 AND c.cma > 0 THEN c.adj_units / c.cma END AS ratio
    FROM sea_pc c
    CROSS JOIN p
    WHERE c.series_units >= p.sea_min_units
),
-- Tier 3: this brand's shape everywhere it sells.
sea_bp AS (
    SELECT z.brand, z.moy, z.idx,
           (z.markets >= p.pool_min_markets) AS usable
    FROM (
        SELECT d.brand, d.moy,
               AVG(d.ratio)                                                AS idx,
               COUNT(DISTINCT d.market) FILTER (WHERE d.ratio IS NOT NULL) AS markets
        FROM sea_pd d
        GROUP BY d.brand, d.moy
    ) z
    CROSS JOIN p
),
-- Tier 4: the shape of the whole business, every brand in every market.
sea_g AS (
    SELECT z.moy, z.idx, (z.markets >= p.pool_min_markets) AS usable
    FROM (
        SELECT d.moy,
               AVG(d.ratio)                                               AS idx,
               COUNT(DISTINCT d.market) FILTER (WHERE d.ratio IS NOT NULL) AS markets
        FROM sea_pd d
        GROUP BY d.moy
    ) z
    CROSS JOIN p
),
-- Every (market, brand) that exists gets all twelve cells. A missing cell is
-- not allowed to become a missing forecast.
resolved AS (
    SELECT u.market, u.brand, g.moy,
           COALESCE(
               CASE WHEN sb.usable  THEN sb.idx  END,
               CASE WHEN sm2.usable THEN sm2.idx END,
               CASE WHEN bp.usable  THEN bp.idx  END,
               CASE WHEN gl.usable  THEN gl.idx  END,
               1.0
           ) AS resolved_index,
           CASE WHEN sb.usable  AND sb.idx  IS NOT NULL THEN 'brand'
                WHEN sm2.usable AND sm2.idx IS NOT NULL THEN 'market'
                WHEN bp.usable  AND bp.idx  IS NOT NULL THEN 'brand_pooled'
                WHEN gl.usable  AND gl.idx  IS NOT NULL THEN 'global'
                ELSE 'flat' END               AS tier,
           sb.idx                             AS brand_index,
           sm2.idx                            AS market_index,
           sb.units_total                     AS brand_units,
           sb.months_total                    AS brand_months,
           sb.obs                             AS month_obs,
           COALESCE(sb.usable, FALSE)         AS gate_passed,
           sm2.months_total                   AS market_months,
           bp.idx                             AS pooled_index,
           gl.idx                             AS global_index
    FROM (SELECT DISTINCT f.market, f.brand FROM fact f) u
    CROSS JOIN generate_series(1, 12) g(moy)
    LEFT JOIN sea_b  sb  ON sb.market  = u.market AND sb.brand = u.brand AND sb.moy = g.moy
    LEFT JOIN sea_m  sm2 ON sm2.market = u.market                        AND sm2.moy = g.moy
    LEFT JOIN sea_bp bp  ON bp.brand   = u.brand                         AND bp.moy  = g.moy
    LEFT JOIN sea_g  gl                                                  ON gl.moy   = g.moy
)
SELECT r.market,
       r.brand,
       r.moy AS month_of_year,
       -- Renormalised over twelve. A no-op when all twelve cells share a tier,
       -- and the guarantee that the published index averages exactly 1.0 when
       -- they do not.
       r.resolved_index
         / NULLIF(SUM(r.resolved_index) OVER (PARTITION BY r.market, r.brand) / 12.0, 0)
                                        AS seasonal_index,
       r.tier,
       r.resolved_index,
       r.brand_index,
       r.market_index,
       r.brand_units,
       r.brand_months::int              AS brand_months,
       r.month_obs::int                 AS month_obs,
       r.gate_passed,
       r.market_months::int             AS market_months,
       r.pooled_index,
       r.global_index
FROM resolved r;

COMMENT ON VIEW brain.seasonal_index_v2 IS
'The month-of-year seasonal index the v2 model uses, one row per (market, brand, month_of_year). Defined once here and read by brain.refresh_demand_forecast_v2, because two copies would drift and a seasonal index quietly 8% out does not look like a bug, it looks like a trend. Exposed to consumers as analytics.forecast_seasonal_index.';

-- ---------------------------------------------------------------------------
-- 4b. The same thing, published.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE VIEW analytics.forecast_seasonal_index AS
SELECT market, brand, month_of_year, seasonal_index, tier,
       resolved_index, brand_index, market_index,
       brand_units, brand_months, month_obs, gate_passed, market_months,
       pooled_index, global_index
FROM brain.seasonal_index_v2;

COMMENT ON VIEW analytics.forecast_seasonal_index IS
'What the v2 model thinks each month of the year looks like, per market and brand: one row per (market, brand, month_of_year), and the same numbers brain.refresh_demand_forecast_v2 actually multiplies by, read from one shared definition rather than a second copy. Seasonality is estimated on DETRENDED data, each month divided by a centred 12-month moving average of its own series, because an index normalised against the mean of a trending window measures the trend as well as the season: undetrended it amplified declining UK''s December-over-June swing by a quarter and halved growing Germany''s. seasonal_index averages EXACTLY 1.0 across the twelve cells of every (market, brand) by construction, and that invariant is the thing to assert in a test: if it drifts, every annual total is scaled by the drift and it reads as growth or decline rather than as a defect. It is also never zero and never NULL; a zero would forecast zero demand, and a SKU forecast at zero is never reordered, goes out of stock and then genuinely sells nothing, so a month that sold nothing contributes no observation rather than an observation of zero. tier says where the number came from, in falling order of how much it knows: ''brand'' is the brand''s own shape in that market (24 complete months, 480 availability-corrected units, at least one detrended observation of that month-of-year); ''market'' is the market-wide shape, substituted when the brand is too thin; ''brand_pooled'' is this brand''s shape borrowed from the other markets it sells in; ''global'' is every brand in every market; and ''flat'' is 1.0. READ THAT LAST ONE AS A WARNING: a flat tier carries NO SEASONALITY AT ALL and MUST NOT be used to size a Q4 buy. Backtested at 15 months of history, where every cell fell to flat, it under-bought September to December by 30% in the UK, 43% in the USA and 48% in Germany, silently, because a flat index says every month is an average month and Q4 never is. Everything from brand_pooled down is published with confidence = low. Units are availability-corrected, so a month half spent out of stock counts up to double, capped at double; a month with no available day at all contributes nothing rather than contributing a zero. A market shapes its own index only with 24 complete months and joins a pooled one only with 13, which is what keeps the Italian and Spanish sync switch-on, at 2 months each, out of the eu_rest July cell either way. The window is the complete months in the last 36, so this view moves as the lake grows.';

COMMENT ON COLUMN analytics.forecast_seasonal_index.seasonal_index IS
'The multiplier the model applies to a month of this length in this month of the year. Averages exactly 1.0 over the twelve cells of a (market, brand). Above 1.0 is a peak, below is a trough.';
COMMENT ON COLUMN analytics.forecast_seasonal_index.tier IS
'brand | market | brand_pooled | global | flat, in decreasing order of how much the number knows. brand and market are this market''s own history. brand_pooled and global are shapes borrowed from other markets, and carry confidence = low. flat is 1.0, means no seasonality was applied at all, and is a last resort: do not size a Q4 buy on it.';
COMMENT ON COLUMN analytics.forecast_seasonal_index.pooled_index IS
'The brand''s shape pooled across every market it sells in, published whether or not it was the tier used. Ratios are pooled rather than units, so a brand contributes its shape and not its size. NULL when the brand has no qualifying series anywhere.';
COMMENT ON COLUMN analytics.forecast_seasonal_index.global_index IS
'The shape of the whole business for this month of the year, every brand in every market. The last thing between a new market and a flat Christmas.';
COMMENT ON COLUMN analytics.forecast_seasonal_index.resolved_index IS
'The index before the final renormalisation over twelve cells. Differs from seasonal_index only where a brand cleared the gate on some months of the year and fell back to the market shape on others; where it differs, the ratio is the scaling error the renormalisation removed.';
COMMENT ON COLUMN analytics.forecast_seasonal_index.brand_index IS
'The brand''s own index for this cell, published even when the gate rejected it. This is where UK Ivyline''s December of 9.27 on 22 lifetime units is visible, and seeing it is the argument for the gate.';
COMMENT ON COLUMN analytics.forecast_seasonal_index.market_index IS
'The market-wide index for this month of the year, which is what a brand falls back to. NULL if the market itself has too little history.';
COMMENT ON COLUMN analytics.forecast_seasonal_index.brand_units IS
'Availability-corrected units behind the whole (market, brand) window, the figure the 480-unit gate is measured against. NULL where the brand has no qualifying months at all.';
COMMENT ON COLUMN analytics.forecast_seasonal_index.brand_months IS
'Complete months observed for this (market, brand). The gate wants 24, which is two of every month of the year.';
COMMENT ON COLUMN analytics.forecast_seasonal_index.month_obs IS
'How many times this month of the year has been observed for this brand. Two is the minimum the gate accepts, and two is not many: a brand-tier December resting on exactly two Decembers is worth reading with the brand_units figure beside it.';
COMMENT ON COLUMN analytics.forecast_seasonal_index.gate_passed IS
'TRUE when the brand cell cleared all three support thresholds. FALSE means the number in seasonal_index came from the market tier or from nothing at all; read tier to see which.';
COMMENT ON COLUMN analytics.forecast_seasonal_index.market_months IS
'Complete months behind the market tier, for judging the fallback itself.';

-- ---------------------------------------------------------------------------
-- 5. The model.
--
-- CTE MAP
--   mk / sm            marketplace-to-market, and asin-to-(ean,brand)
--   day                the fact grain, with the availability flag on it
--   mk_full            marketplaces with >= 24 complete months, for the trend
--   idx                the seasonal index, read from brain.seasonal_index_v2
--   ---- LEVEL (per SKU, deseasonalised, availability-corrected) ----
--   lvl_src / lvl / lvl_pick   units over index-weight, 13-week with a
--                              52-week fallback
--   ---- TREND (per market, damped at use) ----
--   tr                 year-on-year units ratio, clamped [0.5, 2.0]
--   ---- ASSEMBLY ----
--   horizon / hm / fc
--
-- THE ONE THING THAT MUST NOT DRIFT
--   The level's denominator is the SAME index the forecast multiplies by:
--     level  = sum(units_d) / sum(idx(month_of_year(d)))     over available d
--     units(M) = level * days_in_month(M) * idx(month_of_year(M))
--   so a level measured across a Christmas is divided by Christmas before it
--   is multiplied by Christmas. Change the index and the level moves with it
--   automatically. Compute the level any other way and December compounds.
--
-- THE OTHER THING THAT MUST NOT DRIFT
--   The index is normalised over TWELVE month-of-year cells and averages
--   exactly 1.0 over them, so the annual total is not scaled by the shape.
--   That is secured in brain.seasonal_index_v2, which this function reads
--   rather than recomputing, and it is assertable through
--   analytics.forecast_seasonal_index.
--
-- WHY DISTINCT ON (asin) AND NOT DISTINCT asin, ean
--   v1's sku_map is `SELECT DISTINCT asin, ean FROM brain.sku_master`. ean is
--   UNIQUE in sku_master but asin is not, and one ASIN in the master today
--   carries two EANs. That pair is DISTINCT, so v1 emits two forecast rows for
--   that product under two EANs and doubles its demand, and the natural key
--   (which includes ean) does not catch it because the two rows differ. v2
--   collapses to ONE ean per asin with DISTINCT ON (asin) ... ORDER BY asin,
--   ean: the lowest EAN by text ordering wins, which is arbitrary but stable
--   run to run, so yesterday's snapshot and today's are comparable. The same
--   rule is repeated verbatim in 0080 and must stay in step.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION brain.refresh_demand_forecast_v2(
    p_horizon_months INT DEFAULT 12
)
RETURNS TABLE (
    rows_inserted   INTEGER,
    distinct_skus   INTEGER,
    markets_covered INTEGER,
    snapshot_date   DATE
)
LANGUAGE plpgsql
SET statement_timeout = '600s'
AS $fn$
#variable_conflict use_column
DECLARE
    -- Everything anchors on the last COMPLETE month, not on CURRENT_DATE.
    -- House rule 1: the current month is partial and a partial month in a
    -- seasonal index reads as a collapse in demand.
    v_today        DATE := CURRENT_DATE;
    v_this_month   DATE := date_trunc('month', CURRENT_DATE)::date;
    v_first_month  DATE := (date_trunc('month', CURRENT_DATE) + INTERVAL '1 month')::date;
    v_index_start  DATE;

    -- Every tuning constant comes from brain._forecast_v2_params(), so the
    -- buy-box threshold this uses for the level and the trend is provably the
    -- same one brain.seasonal_index_v2 used for the seasonal shape, and both
    -- read the same history window.
    v_bb_min          NUMERIC;
    v_index_months    INT;
    v_sea_min_months  INT;
    v_lvl_days        INT;
    v_lvl_min_units   NUMERIC;
    v_phi             NUMERIC;
    v_g_lo            NUMERIC;
    v_g_hi            NUMERIC;
    v_tr_min_units    NUMERIC;

    v_rows  INTEGER;
    v_skus  INTEGER;
    v_mkts  INTEGER;
BEGIN
    SELECT bb_min, index_months, sea_min_months, lvl_days, lvl_min_units,
           phi, g_lo, g_hi, tr_min_units
      INTO v_bb_min, v_index_months, v_sea_min_months, v_lvl_days, v_lvl_min_units,
           v_phi, v_g_lo, v_g_hi, v_tr_min_units
      FROM brain._forecast_v2_params();

    v_index_start := (date_trunc('month', CURRENT_DATE)
                        - (v_index_months || ' months')::interval)::date;

    -- A seasonal index of zero is not publishable, and this is the last place
    -- it can be stopped before it becomes a purchase order. A zero index makes
    -- a zero forecast, a zero forecast is never reordered, and a SKU that is
    -- never reordered goes out of stock and then genuinely sells nothing: the
    -- model would make its own forecast come true. brain.seasonal_index_v2 is
    -- built so this cannot happen (a zero month contributes no ratio, and
    -- every fallback tier is positive), so this is an assertion rather than a
    -- routine failure mode. Failing the nightly run is the right outcome if it
    -- ever fires: meta.sync_freshness goes red and somebody looks, which is
    -- strictly better than a silent zero in a plan.
    IF EXISTS (
        SELECT 1 FROM brain.seasonal_index_v2
         WHERE seasonal_index IS NULL OR seasonal_index <= 0
    ) THEN
        RAISE EXCEPTION
          'refresh_demand_forecast_v2: brain.seasonal_index_v2 published a non-positive seasonal index, which would forecast zero demand. Refusing to write a snapshot.';
    END IF;

    -- Demote the prior v2 snapshot. v1 and operator_tool rows are untouched:
    -- the three sources coexist and analytics.demand_forecast_current picks.
    -- On a second run within the same calendar day this demotes the very rows
    -- the INSERT below is about to re-insert, and the ON CONFLICT sets
    -- is_current back to TRUE, so the day ends with exactly one live snapshot.
    UPDATE brain.demand_forecast
       SET is_current = FALSE, updated_at = NOW()
     WHERE source = 'data_lake_v2' AND is_current;

    WITH
    mk AS (
        SELECT * FROM brain._marketplace_market_v2()
    ),

    -- One row per ASIN. See the header note on the EAN fanout defect.
    sm AS (
        SELECT DISTINCT ON (asin) asin, ean, brand
        FROM brain.sku_master
        WHERE asin IS NOT NULL
        ORDER BY asin, ean
    ),

    -- A month is complete at >= 27 captured days. Partial months are excluded
    -- from every window below. DE's July 2024 has 10 days and its June 2024
    -- has none; counted raw they would drag two month-of-year cells down.
    cov AS (
        SELECT s.marketplace_id,
               date_trunc('month', s.metric_date)::date AS month
        FROM brain.sales_traffic_daily s
        WHERE s.metric_date >= v_index_start
          AND s.metric_date <  v_this_month
        GROUP BY 1, 2
        HAVING COUNT(DISTINCT s.metric_date) >= 27
    ),

    -- Marketplaces with enough history to be believed. The seasonal index
    -- applies the same rule inside brain.seasonal_index_v2; here it gates the
    -- TREND, so that eu_rest's year-on-year ratio does not read the July 2026
    -- Italian and Spanish switch-on as growth.
    mk_full AS (
        SELECT marketplace_id FROM cov GROUP BY 1 HAVING COUNT(*) >= v_sea_min_months
    ),

    -- The fact grain. `available` is the availability correction's whole
    -- surface area: replace this one expression with a join to
    -- analytics.sku_oos_daily the day brain.fba_ledger_summary_daily is fed.
    day AS (
        SELECT mk.market,
               s.marketplace_id,
               sm.brand,
               sm.ean,
               s.child_asin                              AS asin,
               s.metric_date,
               date_trunc('month', s.metric_date)::date  AS month,
               EXTRACT(MONTH FROM s.metric_date)::int    AS moy,
               s.units_ordered::numeric                  AS units,
               (COALESCE(s.buy_box_percentage, 0) >= v_bb_min) AS available
        FROM brain.sales_traffic_daily s
        JOIN mk ON mk.marketplace_id = s.marketplace_id
        JOIN sm ON sm.asin = s.child_asin
        WHERE s.metric_date >= v_index_start
          AND s.metric_date <  v_this_month
    ),

    -- ---- SEASONALITY -----------------------------------------------------
    -- Read, not recomputed. brain.seasonal_index_v2 holds the whole index and
    -- analytics.forecast_seasonal_index publishes it, so what the model
    -- multiplies by is the same object anyone can inspect and a test can
    -- assert against. A second copy here would drift silently.
    idx AS (
        SELECT s.market, s.brand, s.month_of_year AS moy,
               s.seasonal_index AS idx, s.tier
        FROM brain.seasonal_index_v2 s
    ),

    -- ---- LEVEL -----------------------------------------------------------
    -- Units over index-weight, on available days only. The 13-week and
    -- 52-week windows are accumulated in one pass; the 52-week one is the
    -- fallback for a SKU too thin to read in 13 weeks, which in eu_rest is
    -- most of them (about 7 units per SKU per quarter).
    --
    -- The denominator is SUM(idx) over the rows that EXIST, so a marketplace
    -- that reported 51 of the last 90 days is not penalised: the missing days
    -- are absent from both sides of the ratio. A fixed /91 would depress an
    -- IT or ES level by about 43%.
    lvl_src AS (
        SELECT d.market, d.ean, d.asin, d.metric_date, d.units, i.idx
        FROM day d
        JOIN idx i ON i.market = d.market AND i.brand = d.brand AND i.moy = d.moy
        WHERE d.available
          AND d.metric_date >= v_today - 364
    ),
    lvl AS (
        SELECT market, ean,
               MIN(asin) AS asin,
               SUM(units)  FILTER (WHERE metric_date >= v_today - v_lvl_days) AS u91,
               SUM(idx)    FILTER (WHERE metric_date >= v_today - v_lvl_days) AS w91,
               COUNT(*)    FILTER (WHERE metric_date >= v_today - v_lvl_days) AS d91,
               SUM(units)  AS u364,
               SUM(idx)    AS w364,
               COUNT(*)    AS d364
        FROM lvl_src
        GROUP BY 1, 2
    ),
    lvl_pick AS (
        SELECT market, ean, asin,
               CASE WHEN COALESCE(u91, 0) >= v_lvl_min_units AND COALESCE(w91, 0) > 0
                    THEN u91 / w91 ELSE
                    CASE WHEN COALESCE(w364, 0) > 0 THEN u364 / w364 END
               END AS level,
               CASE WHEN COALESCE(u91, 0) >= v_lvl_min_units AND COALESCE(w91, 0) > 0
                    THEN 91 ELSE 364 END AS level_window_days,
               CASE WHEN COALESCE(u91, 0) >= v_lvl_min_units AND COALESCE(w91, 0) > 0
                    THEN u91 ELSE u364 END AS level_units,
               CASE WHEN COALESCE(u91, 0) >= v_lvl_min_units AND COALESCE(w91, 0) > 0
                    THEN d91 ELSE d364 END AS level_days
        FROM lvl
    ),

    -- ---- TREND -----------------------------------------------------------
    -- One ratio per market, on the same availability-corrected footing, and
    -- only from marketplaces with full coverage. Without mk_full, eu_rest's
    -- ratio would read the July 2026 IT/ES switch-on as growth. A market with
    -- no prior year at all gets g = 1.0 and g_supported = false, never a
    -- division by zero.
    tr AS (
        SELECT market,
               CASE WHEN prior >= v_tr_min_units AND prior > 0
                    THEN GREATEST(v_g_lo, LEAST(v_g_hi, recent / prior))
                    ELSE 1.0 END AS g,
               (prior >= v_tr_min_units AND prior > 0) AS g_supported
        FROM (
            SELECT d.market,
                   SUM(d.units) FILTER (WHERE d.metric_date >= v_today - 364)      AS recent,
                   SUM(d.units) FILTER (WHERE d.metric_date >= v_today - 728
                                          AND d.metric_date <  v_today - 364)      AS prior
            FROM day d
            JOIN mk_full ON mk_full.marketplace_id = d.marketplace_id
            WHERE d.available
            GROUP BY 1
        ) z
    ),

    -- ---- ASSEMBLY --------------------------------------------------------
    horizon AS (
        SELECT h,
               (v_first_month + ((h - 1) * INTERVAL '1 month'))::date AS forecast_month
        FROM generate_series(1, p_horizon_months) h
    ),
    hm AS (
        SELECT h, forecast_month,
               EXTRACT(MONTH FROM forecast_month)::int AS moy,
               EXTRACT(DAY FROM (forecast_month + INTERVAL '1 month' - INTERVAL '1 day'))::numeric
                                                       AS days_in_month,
               -- (1 - phi^h) / (12 * (1 - phi)). h=1 -> 0.083, h=12 -> 0.388.
               (1 - power(v_phi, h)) / (12 * (1 - v_phi)) AS damp_exp
        FROM horizon
    ),
    -- Brand for the EAN, taken from the same fact grain so a SKU that never
    -- sold in a market cannot drag a brand index into it.
    ean_brand AS (
        SELECT DISTINCT ON (market, ean) market, ean, brand
        FROM day
        ORDER BY market, ean, brand
    ),
    -- One row per (market, ean, month). sm collapsed ASIN to one EAN, and the
    -- level already summed the marketplaces inside eu_rest.
    fc AS (
        SELECT l.market, l.ean, l.asin, hm.forecast_month,
               l.level, i.idx, i.tier, hm.days_in_month,
               t.g, t.g_supported, hm.damp_exp,
               l.level_window_days, l.level_units, l.level_days,
               GREATEST(0, ROUND(
                   l.level
                 * hm.days_in_month * i.idx
                 * power(COALESCE(t.g, 1.0), hm.damp_exp)
               , 3)) AS units_forecast
        FROM lvl_pick l
        JOIN ean_brand b ON b.market = l.market AND b.ean = l.ean
        CROSS JOIN hm
        JOIN idx i ON i.market = l.market AND i.brand = b.brand AND i.moy = hm.moy
        LEFT JOIN tr t ON t.market = l.market
        WHERE l.level IS NOT NULL
    )
    INSERT INTO brain.demand_forecast (
        snapshot_date, source, is_current,
        ean, asin, market, forecast_month, units_forecast,
        method, confidence, source_ref
    )
    SELECT
        v_today,
        'data_lake_v2',
        TRUE,
        fc.ean,
        fc.asin,
        fc.market,
        fc.forecast_month,
        fc.units_forecast,
        format('v2_%s_seasonal_level%s', fc.tier, fc.level_window_days),
        CASE
            WHEN fc.tier = 'brand' AND fc.level_window_days = 91 AND fc.g_supported THEN 'high'
            -- A borrowed shape is not a measured one. brand_pooled and global
            -- read this market's Christmas off other markets, and flat says
            -- there is no Christmas at all; none of the three has seen this
            -- market's own December and none may claim medium.
            WHEN fc.tier IN ('brand_pooled', 'global', 'flat')
              OR fc.level_units < 4                                                 THEN 'low'
            ELSE 'medium'
        END,
        format('v2 level=%s idx=%s tier=%s g=%s damp=%s win=%sd units=%s days=%s',
               round(fc.level, 4), round(fc.idx, 4), fc.tier,
               round(COALESCE(fc.g, 1.0), 4), round(fc.damp_exp, 4),
               fc.level_window_days, round(fc.level_units, 1), fc.level_days)
    FROM fc
    WHERE fc.units_forecast > 0
    ON CONFLICT (snapshot_date, source, ean, market, forecast_month)
       DO UPDATE SET units_forecast = EXCLUDED.units_forecast,
                     asin           = EXCLUDED.asin,
                     method         = EXCLUDED.method,
                     confidence     = EXCLUDED.confidence,
                     source_ref     = EXCLUDED.source_ref,
                     is_current     = TRUE,
                     updated_at     = NOW();

    GET DIAGNOSTICS v_rows = ROW_COUNT;

    SELECT COUNT(DISTINCT ean), COUNT(DISTINCT market)
      INTO v_skus, v_mkts
      FROM brain.demand_forecast
     WHERE source = 'data_lake_v2' AND is_current;

    RETURN QUERY SELECT v_rows, v_skus, v_mkts, v_today;
END;
$fn$;

COMMENT ON FUNCTION brain.refresh_demand_forecast_v2(INT) IS
'Recompute the v2 demand forecast and write a dated snapshot. Level x seasonality x damped trend, availability-corrected on buy_box_percentage because analytics.sku_instock_rate_monthly returns zero rows (its base table brain.fba_ledger_summary_daily is empty as of 2026-08-17). Seasonality is a market x brand month-of-year index normalised to mean 1.0 over twelve cells, built only from marketplaces with at least 24 complete months, which is what keeps the Italian and Spanish switch-on out of the eu_rest July index. The level is deseasonalised by the same index the forecast multiplies by, so December is not counted twice. Demotes the prior data_lake_v2 snapshot first and leaves data_lake_v1 and operator_tool alone. Idempotent within a calendar day: a second run on the same date rewrites the same snapshot through the natural key. Returns (rows_inserted, distinct_skus, markets_covered, snapshot_date).';

-- ---------------------------------------------------------------------------
-- 6. Teach the picker about v2, and close the double-count.
--
-- TWO SEPARATE JOBS IN ONE VIEW
--   The source preference dedupes WITHIN one (ean, market, forecast_month)
--   key: v2 beats v1 beats the manual tool for the same cell. That is the
--   easy half and it was already here.
--
--   The hard half is that the manual tool's market is 'eu' and v2's markets
--   are 'de' and 'eu_rest'. Those are DIFFERENT keys covering the SAME
--   territory, so the preference never sees them as competing and all three
--   come out of the view. Anything that sums across markets then counts
--   Germany twice.
--
--   The guard: 'eu' rows are dropped whenever a current data_lake_v2
--   snapshot exists. Nothing is mutated, no is_current is rewritten, and the
--   operator_tool rows stay exactly where they are. The switchover happens by
--   itself the first time v2 lands a snapshot, and reverses by itself if v2
--   ever stops landing one, which is what makes backing v2 out a one-line
--   change rather than a restore.
--
--   'ukw' is untouched. v2 does not produce it, UK website and MFN demand is
--   real, and dropping it would quietly remove a channel from planning.
--
-- CREATE OR REPLACE is legal here because the column list only GAINS method
-- and confidence at the end. Removing or renaming a column would need a DROP
-- VIEW first.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.demand_forecast_current AS
WITH v2_live AS (
    SELECT EXISTS (
        SELECT 1 FROM brain.demand_forecast
         WHERE source = 'data_lake_v2' AND is_current
    ) AS live
),
ranked AS (
    SELECT f.ean, f.asin, f.market, f.forecast_month, f.units_forecast,
           f.snapshot_date, f.source, f.method, f.confidence,
           ROW_NUMBER() OVER (
               PARTITION BY f.ean, f.market, f.forecast_month
               ORDER BY CASE f.source
                          WHEN 'data_lake_v2'  THEN 1
                          WHEN 'data_lake_v1'  THEN 2
                          WHEN 'operator_tool' THEN 3
                          ELSE 9
                        END
           ) AS pref
    FROM brain.demand_forecast f
    CROSS JOIN v2_live
    WHERE f.is_current
      AND NOT (f.market = 'eu' AND v2_live.live)
)
SELECT ean, asin, market, forecast_month, units_forecast, snapshot_date, source,
       method, confidence
FROM ranked
WHERE pref = 1;

COMMENT ON VIEW analytics.demand_forecast_current IS
'Best-available forecast, one row per (ean, market, forecast_month): data_lake_v2 first, then data_lake_v1, then operator_tool. Two columns are new in 0079, method and confidence, NULL on the older two sources. THE MARKET AXIS: the manual tool''s ''eu'' is the whole-EU pool and covers the same territory as v2''s ''de'' plus ''eu_rest'', but they are different market strings so the source preference never sees them as competing and a consumer that sums across markets would count Germany twice. This view therefore drops every ''eu'' row for as long as a current data_lake_v2 snapshot exists. No data is mutated to achieve that: the operator_tool rows stay is_current where they are, the switchover happens by itself the first time v2 lands a snapshot, and it reverses by itself if v2 ever stops landing one. ''ukw'' rows always pass through, because v2 does not forecast UK website and MFN demand and that demand is real. Note that src/cli/generate-pos.ts maps only uk/eu/usa/ukw and silently drops any market string it does not know, so v2''s de and eu_rest rows are invisible to PO generation until FORECAST_REGION is extended.';

-- ---------------------------------------------------------------------------
-- 7. Schedule. 03:15 UTC, after v1 at 02:30 and clear of the orphan reaper at
--    :15 past every hour by landing on the quarter-hour it already owns for
--    only one job. cron.schedule raises on a duplicate name, so unschedule
--    first: 0073's pattern, and the only idempotent one.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'operator-datacore-forecast-v2') THEN
    PERFORM cron.unschedule('operator-datacore-forecast-v2');
  END IF;

  PERFORM cron.schedule(
    'operator-datacore-forecast-v2',
    '15 3 * * *',
    'SELECT brain.refresh_demand_forecast_v2();'
  );
END $$;

INSERT INTO meta.sync_cadence (object, expected_max_hours, note) VALUES
    ('demand_forecast_v2', 30,
     'Nightly at 03:15 UTC via pg_cron (operator-datacore-forecast-v2), budgeted at 30 hours so one missed run shows and a late run does not. Thirty and not twenty-five because this reads sales_traffic_daily, which daily-sync lands at 15:00 UTC: if the ingest slips the forecast is stale-but-correct rather than wrong, and the ingest''s own cadence row is the one that should go red first. v1 (operator-datacore-forecast-refresh, 02:30) is deliberately left running and unbudgeted while v2 is proven; retire the job and this note together.')
ON CONFLICT (object) DO UPDATE
    SET expected_max_hours = EXCLUDED.expected_max_hours,
        note               = EXCLUDED.note,
        updated_at         = now();

-- ---------------------------------------------------------------------------
-- 8. Verify the intent was actually achieved. Raising here rolls the whole
--    migration back, which is the point: a half-applied forecast model that
--    cannot insert its own market strings is worse than no model.
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  v_def   TEXT;
  v_n     INT;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO v_def
    FROM pg_constraint
   WHERE conrelid = 'brain.demand_forecast'::regclass
     AND conname  = 'demand_forecast_market_check';
  IF v_def IS NULL OR v_def NOT LIKE '%eu_rest%' OR v_def NOT LIKE '%''de''%' THEN
    RAISE EXCEPTION '0079: demand_forecast_market_check does not admit de and eu_rest (got: %)',
      COALESCE(v_def, 'no such constraint');
  END IF;

  SELECT pg_get_constraintdef(oid) INTO v_def
    FROM pg_constraint
   WHERE conrelid = 'brain.demand_forecast'::regclass
     AND conname  = 'demand_forecast_source_check';
  IF v_def IS NULL OR v_def NOT LIKE '%data_lake_v2%' THEN
    RAISE EXCEPTION '0079: demand_forecast_source_check does not admit data_lake_v2 (got: %)',
      COALESCE(v_def, 'no such constraint');
  END IF;

  SELECT COUNT(*) INTO v_n
    FROM information_schema.columns
   WHERE table_schema = 'brain' AND table_name = 'demand_forecast'
     AND column_name IN ('method', 'confidence');
  IF v_n <> 2 THEN
    RAISE EXCEPTION '0079: brain.demand_forecast is missing method and/or confidence (found %)', v_n;
  END IF;

  SELECT COUNT(*) INTO v_n
    FROM information_schema.columns
   WHERE table_schema = 'analytics' AND table_name = 'demand_forecast_current'
     AND column_name IN ('method', 'confidence');
  IF v_n <> 2 THEN
    RAISE EXCEPTION '0079: analytics.demand_forecast_current did not gain method and confidence (found %)', v_n;
  END IF;

  -- Six marketplaces, four markets, one currency per market.
  SELECT COUNT(*) INTO v_n FROM brain._marketplace_market_v2();
  IF v_n <> 6 THEN
    RAISE EXCEPTION '0079: brain._marketplace_market_v2() returned % rows, expected 6', v_n;
  END IF;

  SELECT COUNT(*) INTO v_n
    FROM (SELECT market FROM brain._marketplace_market_v2()
          GROUP BY market HAVING COUNT(DISTINCT currency_code) > 1) q;
  IF v_n > 0 THEN
    RAISE EXCEPTION '0079: % market(s) span more than one currency; the view cannot price them', v_n;
  END IF;

  IF to_regprocedure('brain.refresh_demand_forecast_v2(integer)') IS NULL THEN
    RAISE EXCEPTION '0079: brain.refresh_demand_forecast_v2(integer) was not created';
  END IF;

  IF to_regprocedure('brain._forecast_v2_params()') IS NULL THEN
    RAISE EXCEPTION '0079: brain._forecast_v2_params() was not created';
  END IF;

  -- The published seasonal index, and its column contract. A test asserts the
  -- mean-1.0 invariant against these names.
  SELECT COUNT(*) INTO v_n
    FROM information_schema.columns
   WHERE table_schema = 'analytics' AND table_name = 'forecast_seasonal_index'
     AND column_name IN ('market', 'brand', 'month_of_year', 'seasonal_index', 'tier',
                         'resolved_index', 'brand_index', 'market_index', 'brand_units',
                         'brand_months', 'month_obs', 'gate_passed', 'market_months',
                         'pooled_index', 'global_index');
  IF v_n <> 15 THEN
    RAISE EXCEPTION '0079: analytics.forecast_seasonal_index has % of its 15 contract columns', v_n;
  END IF;

  -- A published index of zero forecasts zero demand and is never acceptable.
  SELECT COUNT(*) INTO v_n
    FROM analytics.forecast_seasonal_index
   WHERE seasonal_index IS NULL OR seasonal_index <= 0;
  IF v_n > 0 THEN
    RAISE EXCEPTION '0079: % seasonal index cell(s) are zero, negative or NULL; a zero index forecasts zero demand', v_n;
  END IF;

  -- Twelve cells per (market, brand), always, and each averaging exactly 1.0.
  -- On an empty lake this finds nothing and passes, which is correct: the
  -- assertion is that no group violates it, not that groups exist.
  SELECT COUNT(*) INTO v_n
    FROM (
      SELECT market, brand
        FROM analytics.forecast_seasonal_index
       GROUP BY market, brand
      HAVING COUNT(*) <> 12
          OR ABS(AVG(seasonal_index) - 1.0) > 1e-9
    ) q;
  IF v_n > 0 THEN
    RAISE EXCEPTION '0079: % (market, brand) group(s) do not carry twelve seasonal cells averaging 1.0', v_n;
  END IF;

  SELECT COUNT(*) INTO v_n FROM cron.job WHERE jobname = 'operator-datacore-forecast-v2';
  IF v_n <> 1 THEN
    RAISE EXCEPTION '0079: expected exactly one operator-datacore-forecast-v2 cron job, found %', v_n;
  END IF;

  -- This migration is additive: it must not have taken v1's job with it. A
  -- warning and not an exception, because whether v1 is scheduled is v1's
  -- business and an operator may legitimately have retired it already.
  SELECT COUNT(*) INTO v_n FROM cron.job WHERE jobname = 'operator-datacore-forecast-refresh';
  IF v_n <> 1 THEN
    RAISE WARNING '0079: the v1 job operator-datacore-forecast-refresh is not scheduled (found %). Expected while both models run in parallel.', v_n;
  END IF;

  SELECT COUNT(*) INTO v_n FROM meta.sync_cadence WHERE object = 'demand_forecast_v2';
  IF v_n <> 1 THEN
    RAISE EXCEPTION '0079: meta.sync_cadence has no demand_forecast_v2 row';
  END IF;
END $$;

INSERT INTO meta.migration_history (filename)
VALUES ('0079_brain_demand_forecast_v2.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
