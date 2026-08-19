# Demand forecast

Two models run nightly and write into the same `brain.demand_forecast` table
under different `source` values. **`data_lake_v2` (migration 0079) is the current
one.** `data_lake_v1` is kept running alongside it, unchanged, until the accuracy
loop has enough closed months to show which is more accurate per market.
`analytics.demand_forecast_current` prefers v2, then v1, then the manual
spreadsheet.

## `data_lake_v2` (migration 0079) — current

Markets: `uk`, `usa`, **`de`**, `eu_rest` (FR + IT + ES pooled). Refreshed by
pg_cron job `operator-datacore-forecast-v2` at **03:15 UTC**, or on demand:

```sql
SELECT * FROM brain.refresh_demand_forecast_v2();
```

The model is three signals multiplied, kept apart so each can be wrong on its own
and be seen to be wrong:

```
units(sku, market, month M, horizon h)
  =  level(sku, market)                                   -- deseasonalised 13-week velocity
   *  days_in_month(M) * idx(market, brand, month_of(M))  -- seasonality, mean 1.0 over 12 months
   *  g(market) ^ ((1 - 0.8^h) / (12 * (1 - 0.8)))        -- damped year-on-year trend
```

Why each piece, in one line each:

- **Seasonality at market x brand, not per SKU.** DE moves 400-500 units a month
  across 30-36 ASINs, so a per-SKU December cell would rest on two observations of
  a number like 4. At brand level the shape is real.
- **The level is deseasonalised first**, so a level measured in December is not
  then multiplied by December again.
- **The trend is damped.** This is the fix for the failure that motivated v2: UK
  ran at -55% year on year and v1 held that factor flat for twelve months, forecasting
  the full decline to continue for another year. Damped, the twelve-month
  multiplier is 0.764, not 0.45. Because `g` is clamped to [0.5, 2.0] and the
  exponent tops out at 0.388, the trend multiplier is bounded to [0.764, 1.309].
- **Availability correction** stops a stocked-out month teaching the model that
  demand was low. It reads `buy_box_percentage >= 0.5`, not
  `analytics.sku_instock_rate_monthly`: that view is the right shape but returns
  zero rows, because `brain.fba_ledger_summary_daily` has no writer.

Two coverage rules that matter when reading the output:

- A marketplace joins the seasonality index only with **24 or more complete
  months** (a complete month has at least 27 captured days). Today that admits UK,
  US, DE and FR, and excludes IT and ES: those two have rows only from mid-2025,
  and pooling them lifts the `eu_rest` July index from 0.65 to 1.14, which is the
  sync switch-on date wearing a seasonality costume. The rule dissolves itself in
  mid-2028 with no edit.
- **`eu_rest` is for revenue completeness, not for purchase orders.** IT and ES
  moved 212 units between them across 27 months. `generate-pos` maps it, but treat
  a per-SKU `eu_rest` number as weak.

### Markets, and the one way to get this wrong

`eu` is the manual spreadsheet's whole-EU pool. `de` + `eu_rest` is v2's split of
that same territory. **They are two axes over the same ground, and summing across
both counts Germany twice.** `analytics.demand_forecast_current` suppresses `eu`
as soon as a v2 snapshot exists, so consumers reading the view are safe; anything
reading `brain.demand_forecast` directly is not. Read the view.

`ukw` (UK website / MFN) is a separate fulfilment stream and is never part of an
FBA restock. v2 does not produce it, and the legacy rows still pass through.

## Testing the forecast

Four layers, because a forecast can fail in four different ways and only one of
them raises an error.

| Command | What it proves | Where it runs |
|---|---|---|
| `npm test` | The pure functions: market mapping, override CSV parsing and precedence | Anywhere, no database |
| `npm run test:model` | **The arithmetic.** Seeds controlled inputs, runs the model, asserts exact values | A throwaway Postgres |
| `npm run test:invariants` | **The structure.** Properties that must hold whatever the data says | Production, read-only |
| `npm run test:backtest` | **Whether to believe it.** Scores the model against a quarter we know the answer to | A throwaway copy of the lake |

Set up a local database for the middle two:

```bash
export LC_ALL=C   # macOS: without this the postmaster refuses to start
initdb -D /tmp/pgt/data -U postgres --auth=trust
pg_ctl -D /tmp/pgt/data -o "-p 5464 -k /tmp/pgt" -l /tmp/pgt/log start
createdb -h localhost -p 5464 -U postgres lake
npm run test:db:bootstrap -- postgresql://postgres@localhost:5464/lake
```

`tests/bootstrap-test-db.mjs` applies every migration from 0001, shimming pg_cron
and pg_net (Supabase ships them, stock Postgres does not). The shim reproduces
pg_cron's duplicate-jobname error deliberately, so a non-re-runnable migration
still fails here rather than passing locally and failing on the real image.

### The backtest is the one to run before a big buy

`npm run test:backtest -- --source <url>` hides the last year of the lake, shifts
what remains forward so the truncated data ends today, re-runs the model, and
compares its Q4 forecast to what actually happened. The holdout is in whole years
so month-of-year alignment survives, which the seasonality depends on.

Run it before sizing a seasonal order. It answers the only question that matters
about a forecast, which is not "does it compute" but "how wrong has this been on
data we can check".

The first run, on 2026-08-17, found that a 12-month holdout leaves too little
history to clear the 24-complete-month gate, so every seasonal cell fell to the
`flat` tier. A flat tier is an index of 1.0, which is to say no seasonality at
all, and Q4 came out 30% to 48% light. Production is not in that state today
(26 months), but a newly launched brand or market is, and it would under-buy its
first Christmas without anything erroring. **Check the tier before trusting a
seasonal number**: `analytics.forecast_seasonal_index.tier`, or `confidence` on
the published view.

## `data_lake_v1` (Phase 11) — superseded, still running

The first data-lake-driven demand forecast. Replaces (over time) the interim
manual spreadsheet (`source='operator_tool'`) with a baseline forecast computed
directly from `brain.sales_traffic_daily`. Lands rows into the **same**
`brain.demand_forecast` table — the `source` column was scaffolded in 0017 for
exactly this — under `source='data_lake_v1'`.

`/restock-memo` and `generate-pos` don't change: they read
`analytics.demand_forecast_current`, a view that now prefers the model when it
exists per `(ean, market, forecast_month)` and falls back to `operator_tool`
otherwise.

## The 30-second version

```powershell
npm run forecast                            # default 12 months
npm run forecast -- --horizon 6             # 6 months out
npm run forecast -- --dry-run               # diff vs current, rollback
```

Nightly cron runs `brain.refresh_demand_forecast_modeled()` at **02:30 UTC**
(after the daily-sync at 15:00 UTC + the rollup at 14:30 UTC have landed the
day's data). The CLI is for on-demand refreshes (after a big backfill lands,
or to test changes).

## Method (v1)

```
forecast(asin, market, forecast_month) =
  CASE
    WHEN last_year_same_month IS NOT NULL THEN
        last_year_same_month × trend_factor
    WHEN recent_28d_velocity > 0 THEN
        recent_28d_velocity × (days_in_month / 28)        -- flat-velocity fallback
    ELSE NULL                                              -- skip
  END

trend_factor = recent_28d_units / same_28d_a_year_ago_units
               (clamped to [0.25, 4.0]; NULL → 1.0)
```

- **Transparent**: the CASE explains itself; `source_ref` per row records the
  last-year + factor + recent-28d numbers used.
- **Anchored to a real Christmas** when we have one (W1+W2 landed Q4 2024).
- **Trend overlay** catches a SKU growing or fading vs last year.
- **Clamp** prevents a single anomalous week from x10-ing the next 12 months.
- **Flat-velocity fallback** keeps new SKUs in the system until they have a
  same-month-last-year anchor.

## Scope of v1

- Markets: **`uk` + `usa`** only. The manual tool's `eu` is a whole-EU pool
  that needs DE/FR/IT/ES/NL/SE/PL/TR daily-sync data; that's separate work.
  `ukw` (UK website / MFN) is outside the SP-API surface entirely.
- Horizon: default 12 months out (configurable 1-24).
- No proper seasonality decomposition (needs ≥2 Christmases — gets there
  once W3-W6 lands 2024-Q1 through 2025-full-year).
- No promo-aware adjustments.
- No inventory-availability adjustment ("could the SKU even have sold last
  year?") — a Q4 2024 OOS week underweights this year's forecast for that
  month. Worth a future overlay using inventory snapshots.

## Verification queries

```sql
-- What did the model land for the next 6 months?
SELECT market, forecast_month, COUNT(*) AS skus, SUM(units_forecast) AS units
FROM brain.demand_forecast
WHERE source = 'data_lake_v1' AND is_current
  AND forecast_month <= CURRENT_DATE + INTERVAL '6 months'
GROUP BY market, forecast_month
ORDER BY market, forecast_month;

-- Where does analytics.demand_forecast_current actually source each row?
SELECT source, COUNT(*) AS rows, COUNT(DISTINCT ean) AS skus
FROM analytics.demand_forecast_current
GROUP BY source
ORDER BY rows DESC;

-- For a specific SKU, what does the model say for the next 12 months?
SELECT forecast_month, market, units_forecast, source_ref
FROM brain.demand_forecast
WHERE source = 'data_lake_v1' AND is_current
  AND asin = 'B0CX9FCC59'                    -- change this
ORDER BY market, forecast_month;

-- Sanity vs the manual tool for the overlap (same SKU × market × month):
SELECT
    f1.ean, f1.market, f1.forecast_month,
    f1.units_forecast AS modeled,
    f2.units_forecast AS manual,
    ROUND(f1.units_forecast - f2.units_forecast, 2) AS delta
FROM brain.demand_forecast f1
JOIN brain.demand_forecast f2
  ON f1.ean = f2.ean AND f1.market = f2.market AND f1.forecast_month = f2.forecast_month
WHERE f1.source = 'data_lake_v1' AND f1.is_current
  AND f2.source = 'operator_tool' AND f2.is_current
ORDER BY ABS(f1.units_forecast - f2.units_forecast) DESC
LIMIT 20;
```

## Gotchas

- **Thin history right now.** Until W3-W6 land, the only "last year" data is
  Q4 2024 (W1+W2). The model uses flat-velocity fallback for any month that
  doesn't have a Q4-2024 anchor — which is most months. Once 2024-Q1-Q3 and
  the full 2025 land, the forecast quality jumps.
- **Snapshot semantics.** Re-running the same calendar day replaces today's
  `data_lake_v1` snapshot in-place (it's a `WHERE is_current` demote + insert).
  A different day creates a new snapshot.
- **Consumer override.** If you want to force the manual tool back into a
  specific SKU's forecast, delete or demote the `data_lake_v1` row for that
  `(ean, market, forecast_month)`. The view falls back to `operator_tool`
  automatically.
- **`/restock-memo` will report which source it used** — the `forecast_basis`
  field already reads `analytics.demand_forecast_current` and surfaces the
  `source` column it returns.

## When v2

Once W3-W6 lands and we have ≥2 Christmases of data, the natural upgrades are:
- Proper seasonality decomposition (STL or similar)
- Inventory-availability adjustment (don't anchor to an OOS month)
- Promo flags (when a promo week last year was an outlier, weight it down)
- Confidence intervals (Bayesian / Holt-Winters with prediction interval)

Those are a v2 conversation, not a hot-fix to v1.
