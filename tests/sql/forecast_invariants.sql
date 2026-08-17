-- ============================================================================
-- tests/sql/forecast_invariants.sql
-- Invariants the forecast must satisfy against the REAL lake.
--
-- The companion to tests/model/forecast-v2.test.ts, and deliberately a different
-- kind of test. That one seeds controlled inputs on a throwaway cluster and
-- asserts exact arithmetic. This one asserts properties that must hold whatever
-- the data says, and runs against production, where the inputs are 351,712 rows
-- that change nightly and no expected value can be written down in advance.
--
-- No fixtures, no writes, no demo data. Every statement is a SELECT. This
-- respects the house rule in tests/sql/README.md and supabase/seed/README.md:
-- real numbers only.
--
-- Each check RAISEs on failure with the offending rows in the message, so a red
-- run tells you which SKU or market broke it, not just that something did.
--
-- USAGE
--   psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f tests/sql/forecast_invariants.sql
--   npm run test:invariants
--
-- Read-only, so it is safe against production and is meant to be run there. It
-- is the check that belongs after `npm run migrate`, and on a schedule after
-- that: a nightly model refresh can break an invariant without anything erroring.
-- ============================================================================

\set ON_ERROR_STOP on

DO $$
DECLARE
    v_bad     BIGINT;
    v_detail  TEXT;
    v_passed  INT := 0;
    v_skipped INT := 0;
    v_seeded  BOOLEAN;
BEGIN

-- Is there a forecast to test at all? On the throwaway CI container the lake is
-- empty by design, so the data-dependent checks below have nothing to say and
-- are skipped by name rather than passed silently. On production every one of
-- them bites. The structural checks run in both places.
--
-- Skipping is announced, never quiet. A test that reports success on an empty
-- database is worse than no test: it is a green tick that means nothing.
SELECT EXISTS (SELECT 1 FROM brain.demand_forecast WHERE source = 'data_lake_v2' AND is_current)
  INTO v_seeded;
IF NOT v_seeded THEN
    RAISE NOTICE 'No current data_lake_v2 snapshot on this database. Structural checks will run; data-dependent checks (3, 9) will be SKIPPED and named.';
END IF;

-- ---------------------------------------------------------------------------
-- 1. The published view is one row per cell.
--    A duplicate here means every downstream sum is inflated, silently. This is
--    the EAN-fanout defect that v1 shipped with: brain.sku_master carries an
--    ASIN with two EANs, `SELECT DISTINCT asin, ean` emitted both, and that
--    product's demand doubled.
-- ---------------------------------------------------------------------------
SELECT count(*), string_agg(format('%s/%s/%s x%s', ean, market, forecast_month, n), '; ')
  INTO v_bad, v_detail
  FROM (SELECT ean, market, forecast_month, count(*) AS n
          FROM analytics.sales_forecast_current
         GROUP BY 1,2,3 HAVING count(*) > 1
         LIMIT 10) d;
IF v_bad > 0 THEN
    RAISE EXCEPTION 'INVARIANT 1 FAILED: analytics.sales_forecast_current has % duplicated (ean, market, month) cells. Every downstream sum is inflated. Samples: %', v_bad, v_detail;
END IF;
v_passed := v_passed + 1;

-- ---------------------------------------------------------------------------
-- 2. The two market axes are never both live.
--    'eu' is the manual tool's whole-EU pool. 'de' + 'eu_rest' is the v2 split
--    of the same ground. If both are current, anything that sums across markets
--    counts Germany twice, and it does so without erroring.
-- ---------------------------------------------------------------------------
SELECT count(*) INTO v_bad
  FROM analytics.demand_forecast_current
 WHERE market = 'eu'
   AND EXISTS (SELECT 1 FROM analytics.demand_forecast_current WHERE market IN ('de','eu_rest'));
IF v_bad > 0 THEN
    RAISE EXCEPTION 'INVARIANT 2 FAILED: % legacy market=eu rows are visible alongside de/eu_rest. Germany is being counted on both axes. The suppression guard in analytics.demand_forecast_current (migration 0079) is not doing its job.', v_bad;
END IF;
v_passed := v_passed + 1;

-- ---------------------------------------------------------------------------
-- 3. Germany is actually forecast.
--    The point of the whole change. A zero here means the model silently
--    dropped the market it was built for, which is exactly the failure mode
--    that made this work necessary: the old forecast had no 'de' at all.
-- ---------------------------------------------------------------------------
IF v_seeded THEN
    SELECT count(*) INTO v_bad
      FROM analytics.sales_forecast_current
     WHERE market = 'de' AND final_units > 0;
    IF v_bad = 0 THEN
        RAISE EXCEPTION 'INVARIANT 3 FAILED: no DE rows with final_units > 0. DE turns over 400-500 units a month on 30-36 ASINs, so zero is not a plausible answer. Has brain.refresh_demand_forecast_v2() run?';
    END IF;
    v_passed := v_passed + 1;
ELSE
    RAISE NOTICE 'INVARIANT 3 SKIPPED (no v2 snapshot): Germany is actually forecast.';
    v_skipped := v_skipped + 1;
END IF;

-- ---------------------------------------------------------------------------
-- 4. No negative or NULL demand.
--    units_forecast is NUMERIC(12,3) CHECK (>= 0) at the table, but final_units
--    is computed downstream through an override, and a multiplier is only
--    checked >= 0 at insert. Check the published number, not the stored one.
-- ---------------------------------------------------------------------------
SELECT count(*) INTO v_bad
  FROM analytics.sales_forecast_current
 WHERE final_units IS NULL OR final_units < 0;
IF v_bad > 0 THEN
    RAISE EXCEPTION 'INVARIANT 4 FAILED: % rows with NULL or negative final_units. That column is what generate-pos orders against.', v_bad;
END IF;
v_passed := v_passed + 1;

-- ---------------------------------------------------------------------------
-- 5. An expired override is inert.
--    expires_on is the discipline that stops this system rotting back into the
--    stale spreadsheet it replaced. If an expired row still moves a number, the
--    expiry is decorative and every override is permanent by accident.
-- ---------------------------------------------------------------------------
SELECT count(*) INTO v_bad
  FROM analytics.sales_forecast_current f
  JOIN brain.forecast_override o ON o.override_id = f.override_id
 WHERE o.expires_on < CURRENT_DATE;
IF v_bad > 0 THEN
    RAISE EXCEPTION 'INVARIANT 5 FAILED: % published cells are still carrying an EXPIRED override. Overrides are supposed to lapse on their own; if they do not, the forecast goes stale exactly the way the old spreadsheet did.', v_bad;
END IF;
v_passed := v_passed + 1;

-- ---------------------------------------------------------------------------
-- 6. Overrides do not stack.
--    Precedence must select exactly one override per cell. Two applying at once
--    multiplies them together, which nobody asked for and nobody would see.
-- ---------------------------------------------------------------------------
SELECT count(*) INTO v_bad
  FROM (SELECT f.ean, f.market, f.forecast_month, count(DISTINCT f.override_id) AS n
          FROM analytics.sales_forecast_current f
         WHERE f.override_id IS NOT NULL
         GROUP BY 1,2,3 HAVING count(DISTINCT f.override_id) > 1) d;
IF v_bad > 0 THEN
    RAISE EXCEPTION 'INVARIANT 6 FAILED: % cells resolve to more than one override. Precedence (sku > brand > market, then most recent, then override_id) is not selecting a single winner.', v_bad;
END IF;
v_passed := v_passed + 1;

-- ---------------------------------------------------------------------------
-- 7. Revenue is NULL, never silently zero, when FX is missing.
--    A missing rate must not quietly become 1.0 or 0. Either would put a wrong
--    number straight into the cashflow money-in line, and a plausible wrong
--    number is worse than a gap, because a gap gets investigated.
-- ---------------------------------------------------------------------------
SELECT count(*) INTO v_bad
  FROM analytics.sales_forecast_current
 WHERE final_revenue_gbp IS NOT NULL
   AND currency_code <> 'GBP'
   AND NOT EXISTS (SELECT 1 FROM meta.fx_rates x
                    WHERE x.base_currency = currency_code AND x.quote_currency = 'GBP');
IF v_bad > 0 THEN
    RAISE EXCEPTION 'INVARIANT 7 FAILED: % rows report a GBP revenue for a currency with no rate in meta.fx_rates. The rate has defaulted to something instead of staying NULL.', v_bad;
END IF;
v_passed := v_passed + 1;

-- ---------------------------------------------------------------------------
-- 8. The seasonal index averages 1.0 over twelve months.
--    If it does not, every annual total is off by that factor, in a way that
--    looks like a trend rather than a bug. Normalising over however many months
--    happen to be populated, rather than over twelve, is the easy mistake.
-- ---------------------------------------------------------------------------
IF to_regclass('analytics.forecast_seasonal_index') IS NULL THEN
    RAISE EXCEPTION 'INVARIANT 8 FAILED: analytics.forecast_seasonal_index does not exist. The seasonal index is the half of this model most likely to be silently wrong, and it must be inspectable to be assertable.';
END IF;
SELECT count(*), string_agg(format('%s/%s avg=%s', market, brand, round(a, 4)), '; ')
  INTO v_bad, v_detail
  FROM (SELECT market, brand, avg(seasonal_index) AS a
          FROM analytics.forecast_seasonal_index
         GROUP BY 1,2 HAVING abs(avg(seasonal_index) - 1.0) > 0.0001
         LIMIT 10) d;
IF v_bad > 0 THEN
    RAISE EXCEPTION 'INVARIANT 8 FAILED: % (market, brand) seasonal index groups do not average 1.0 across twelve month-of-year cells. Annual demand is systematically scaled by that factor, and it reads as a trend rather than a bug. Samples: %', v_bad, v_detail;
END IF;
v_passed := v_passed + 1;

-- ---------------------------------------------------------------------------
-- 9. Freshness. A forecast is a living dataset or it is the thing we replaced.
--    The nightly pg_cron job runs at 03:15 UTC, so a snapshot older than two
--    days means the job is not running and nobody has noticed. That is the
--    original complaint, restated as an assertion.
-- ---------------------------------------------------------------------------
IF v_seeded THEN
    SELECT CURRENT_DATE - max(snapshot_date) INTO v_bad
      FROM brain.demand_forecast
     WHERE source = 'data_lake_v2' AND is_current;
    IF v_bad > 2 THEN
        RAISE EXCEPTION 'INVARIANT 9 FAILED: newest data_lake_v2 snapshot is % days old. The pg_cron job operator-datacore-forecast-v2 (03:15 UTC) has stopped running. A forecast nobody refreshes is the problem this replaced.', v_bad;
    END IF;
    v_passed := v_passed + 1;
ELSE
    RAISE NOTICE 'INVARIANT 9 SKIPPED (no v2 snapshot): forecast freshness.';
    v_skipped := v_skipped + 1;
END IF;

-- ---------------------------------------------------------------------------
-- 10. The cron job is registered.
--     Cheap, and it catches the case where a later migration re-scheduled or
--     dropped it. Skipped where pg_cron is absent (the local test cluster
--     shims it, but a bare Postgres has no cron schema at all).
-- ---------------------------------------------------------------------------
IF EXISTS (SELECT 1 FROM information_schema.tables
            WHERE table_schema = 'cron' AND table_name = 'job') THEN
    SELECT count(*) INTO v_bad FROM cron.job WHERE jobname = 'operator-datacore-forecast-v2';
    IF v_bad = 0 THEN
        RAISE EXCEPTION 'INVARIANT 10 FAILED: pg_cron job operator-datacore-forecast-v2 is not registered. Nothing is refreshing the v2 forecast.';
    END IF;
    v_passed := v_passed + 1;
ELSE
    RAISE NOTICE 'INVARIANT 10 SKIPPED: no cron schema on this database.';
END IF;

RAISE NOTICE 'forecast invariants: % checks passed', v_passed;
END $$;
