#!/usr/bin/env node
// ============================================================================
// tests/backtest-forecast.mjs
// Score the demand forecast against a quarter we already know the answer to.
//
// WHY THIS EXISTS
//   The model tests prove the arithmetic. The invariants prove the structure.
//   Neither answers the only question an operator actually has, which is
//   "should I believe this number enough to spend money on it?"
//
//   ops.forecast_accuracy answers that eventually, by freezing each forecast and
//   scoring it when the month closes. Eventually is the problem: the first
//   meaningful read is three months away, and the Q4 buy is now.
//
//   A backtest gets the answer today. Hide the last N months of the lake, run
//   the model on what is left, and compare its forecast to what actually
//   happened. It is the same measurement ops.forecast_accuracy will make, taken
//   early against history instead of late against the future.
//
// WHAT IT FOUND THE FIRST TIME IT RAN (2026-08-17, 12-month holdout)
//   Every seasonal cell fell to the `flat` tier, because 15 months of history
//   does not clear the 24-complete-month gate. A flat tier is an index of 1.0,
//   which is to say no seasonality at all, and the model under-forecast Q4:
//     uk   31,358 against 44,739 actual   -30%
//     usa  19,284 against 33,919 actual   -43%
//     de    1,400 against  2,696 actual   -48%
//   The lake now carries 26 months so production does not sit in that state,
//   but a newly launched market or brand does, and it would under-buy its first
//   Christmas by roughly a third without anything erroring. That is the finding
//   this script exists to keep catching.
//
// HOW IT WORKS, AND THE ONE TRICK IN IT
//   brain.refresh_demand_forecast_v2() reads CURRENT_DATE and there is no
//   as-of parameter, so the holdout cannot simply be deleted: the model would
//   look for a trailing window that no longer has data in it. Instead the
//   surviving rows are shifted FORWARD by the holdout, so the truncated lake
//   ends "today". A whole number of years keeps month-of-year alignment intact,
//   which the seasonality depends on, so the holdout is expressed in years.
//
//   Everything happens on a throwaway copy. The source database is never
//   written to, and the script refuses to run against anything non-local.
//
// USAGE
//   node tests/bootstrap-test-db.mjs postgresql://postgres@localhost:5464/postgres
//   ...load a copy of the real lake into it, then:
//   node tests/backtest-forecast.mjs --source postgresql://postgres@localhost:5464/verify_chain
//   node tests/backtest-forecast.mjs --source <url> --years 1 --from 09 --to 12
// ============================================================================

import { parseArgs } from 'node:util';
import pg from 'pg';

const MARKETS = {
  uk: ["'A1F83G8C2ARO7P'"],
  usa: ["'ATVPDKIKX0DER'"],
  de: ["'A1PA6795UKMFR9'"],
  eu_rest: ["'A13V1IB3VIYZZH'", "'APJ6JRA9NG5V4'", "'A1RKKUPIHCS9HS'"],
};

function marketCase(alias = 's') {
  const whens = Object.entries(MARKETS)
    .map(([m, ids]) => `WHEN ${alias}.marketplace_id IN (${ids.join(',')}) THEN '${m}'`)
    .join(' ');
  return `CASE ${whens} END`;
}

async function main() {
  const { values } = parseArgs({
    options: {
      source: { type: 'string' },
      years: { type: 'string', default: '1' },
      from: { type: 'string', default: '09' },
      to: { type: 'string', default: '12' },
      keep: { type: 'boolean', default: false },
    },
  });

  const source = values.source ?? process.env.FORECAST_TEST_DB_URL;
  if (!source) {
    console.error('Usage: node tests/backtest-forecast.mjs --source <postgres-url> [--years 1]');
    console.error('Point --source at a THROWAWAY database holding a copy of the lake.');
    process.exit(1);
  }
  if (!/localhost|127\.0\.0\.1/.test(source)) {
    console.error(`Refusing to backtest against a non-local database: ${source}`);
    console.error('This script copies and mutates the database it is given.');
    process.exit(1);
  }
  const years = parseInt(values.years, 10);
  if (!Number.isInteger(years) || years < 1) {
    console.error('--years must be a whole number of years. A partial year would break '
      + 'month-of-year alignment, which is exactly what the seasonality depends on.');
    process.exit(1);
  }

  const adminUrl = source.replace(/\/[^/]*$/, '/postgres');
  const btName = `backtest_${years}y`;
  const btUrl = source.replace(/\/[^/]*$/, `/${btName}`);

  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();

  // Establish the cut BEFORE copying, so the report can state it.
  const src = new pg.Client({ connectionString: source });
  await src.connect();
  const { rows: [span] } = await src.query(
    'SELECT max(metric_date)::text AS mx, count(*)::int AS n FROM brain.sales_traffic_daily',
  );
  const cut = new Date(span.mx);
  cut.setUTCFullYear(cut.getUTCFullYear() - years);
  const cutIso = cut.toISOString().slice(0, 10);
  await src.end();

  console.log(`Source lake: ${span.n} rows to ${span.mx}`);
  console.log(`Holdout:     ${years} year(s). Model will see data up to ${cutIso} only.`);
  console.log(`Building ${btName} ...`);

  await admin.query(`DROP DATABASE IF EXISTS ${btName}`);
  await admin.query(`CREATE DATABASE ${btName} TEMPLATE ${source.split('/').pop()}`);
  await admin.end();

  const bt = new pg.Client({ connectionString: btUrl });
  await bt.connect();

  // Keep the truth aside before the shift destroys the alignment, so the
  // comparison is against real observed units and not against anything derived.
  await bt.query(`
    CREATE TABLE _truth AS
    SELECT ${marketCase()} AS market,
           to_char(s.metric_date + make_interval(years => ${years}), 'YYYY-MM') AS mo,
           sum(s.units_ordered)::bigint AS actual_units
    FROM brain.sales_traffic_daily s
    WHERE s.metric_date > DATE '${cutIso}'
      AND ${marketCase()} IS NOT NULL
    GROUP BY 1, 2`);

  await bt.query(`DELETE FROM brain.sales_traffic_daily WHERE metric_date > DATE '${cutIso}'`);
  await bt.query("DELETE FROM brain.demand_forecast WHERE source = 'data_lake_v2'");

  // Shift forward so the truncated lake ends today. The primary key has to come
  // off for the duration: shifting every row by the same amount is collision
  // free in the final state but not row by row on the way there.
  await bt.query('ALTER TABLE brain.sales_traffic_daily DROP CONSTRAINT sales_traffic_daily_pkey');
  await bt.query(`UPDATE brain.sales_traffic_daily
                     SET metric_date = metric_date + make_interval(years => ${years})`);
  await bt.query(`ALTER TABLE brain.sales_traffic_daily
                  ADD PRIMARY KEY (marketplace_id, metric_date, child_asin)`);

  const t0 = Date.now();
  const { rows: [r] } = await bt.query('SELECT * FROM brain.refresh_demand_forecast_v2()');
  console.log(`Refreshed:   ${r.rows_inserted} rows, ${r.distinct_skus} SKUs, ${Date.now() - t0}ms\n`);

  const { rows: tiers } = await bt.query(
    'SELECT tier, count(*)::int AS cells FROM analytics.forecast_seasonal_index GROUP BY 1 ORDER BY 1',
  );
  console.log('Seasonal index tier mix under holdout:');
  for (const t of tiers) console.log(`  ${t.tier.padEnd(8)} ${t.cells} cells`);
  if (tiers.some((t) => t.tier === 'flat')) {
    console.log('  NOTE: a flat tier is an index of 1.0, meaning NO seasonality. A Q4 sized');
    console.log('        off a flat tier will under-buy. This is the finding to watch for.');
  }
  console.log('');

  const year = new Date(span.mx).getUTCFullYear();
  const { rows } = await bt.query(`
    WITH f AS (
      SELECT market, to_char(forecast_month, 'YYYY-MM') AS mo,
             round(sum(units_forecast))::bigint AS fc
      FROM brain.demand_forecast
      WHERE source = 'data_lake_v2' AND is_current
        AND to_char(forecast_month, 'MM') BETWEEN '${values.from}' AND '${values.to}'
        AND extract(year FROM forecast_month) = ${year}
      GROUP BY 1, 2)
    SELECT f.market,
           sum(t.actual_units)::bigint AS actual,
           sum(f.fc)::bigint           AS forecast,
           round(100.0 * (sum(f.fc) - sum(t.actual_units)) / nullif(sum(t.actual_units), 0))::int AS err_pct
    FROM f JOIN _truth t ON t.market = f.market AND t.mo = f.mo
    GROUP BY 1 ORDER BY 2 DESC`);

  console.log(`Backtest, months ${values.from} to ${values.to}, units:`);
  console.log('  market    actual   forecast   error');
  let worst = 0;
  for (const x of rows) {
    console.log(`  ${x.market.padEnd(8)} ${String(x.actual).padStart(7)}   ${String(x.forecast).padStart(8)}   ${String(x.err_pct).padStart(4)}%`);
    worst = Math.max(worst, Math.abs(x.err_pct));
  }
  console.log(`\nWorst absolute error: ${worst}%`);
  console.log('A forecast is not required to be right. It is required to be wrong in a way');
  console.log('you can see and size, which is what this number is for.');

  await bt.end();
  if (!values.keep) {
    const a2 = new pg.Client({ connectionString: adminUrl });
    await a2.connect();
    await a2.query(`DROP DATABASE IF EXISTS ${btName}`);
    await a2.end();
  } else {
    console.log(`\nKept ${btName} for inspection (--keep).`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
