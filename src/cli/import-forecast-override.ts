#!/usr/bin/env tsx
// ============================================================================
// import-forecast-override.ts
// Imports human forecast overrides from a CSV into brain.forecast_override
// (schema added in migration 0080).
//
// An override is a person overruling the model for a named market and a range
// of months: "multiply Wrenbury's German forecast by 1.4 for the Christmas
// quarter", or "this SKU is 400 units in March, we have the contract".
//
// Usage:
//   npm run import-forecast-override -- --csv /path/to/overrides.csv --dry-run
//   npm run import-forecast-override -- --csv /path/to/overrides.csv
//   npm run import-forecast-override -- --csv overrides.csv --created-by "Jo"
//
// The table is APPEND-ONLY. This CLI only ever INSERTs. Nothing is updated,
// nothing is deleted: an override that was wrong is retired by writing a new
// row and pointing superseded_by at the old one, so the record of what was
// believed and when survives. That history is the only way to tell later
// whether an override helped.
//
// All parsing and every rule live in src/lib/forecast/override-csv.ts, which
// is pure and unit-tested. Validation completes before the database is
// touched, and a single error refuses the whole import. Nothing partial lands.
// ============================================================================

import { parseArgs } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { getPgClient } from '../lib/supabase.js';
import { withSyncRun } from '../lib/sync-run.js';
import {
  parseOverrideCsv,
  detectOverlaps,
  OverrideCsvHeaderError,
  type OverrideRow,
} from '../lib/forecast/override-csv.js';

interface Warning { message: string; payload: Record<string, unknown>; }

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'csv': { type: 'string' },
      'created-by': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
  });

  const csvPath = values['csv'];
  const dryRun = !!values['dry-run'];
  const createdByFlag = values['created-by']?.trim();

  if (!csvPath) {
    console.error('Error: pass --csv /path/to/overrides.csv');
    process.exit(1);
  }
  if (!existsSync(csvPath)) {
    console.error(`Error: override CSV not found at ${csvPath}`);
    process.exit(1);
  }

  const sourceRef = path.basename(csvPath);
  const today = todayIso();

  console.log('operator-datacore: import forecast overrides');
  console.log('---------------------------------------------');
  console.log(`  CSV:        ${csvPath}`);
  console.log(`  Created by: ${createdByFlag ?? '(from the CSV)'}`);
  console.log(`  Today:      ${today}`);
  console.log(`  Dry-run:    ${dryRun}`);
  console.log('');

  // ---- Parse and validate, entirely before any database contact. -----------
  let parsed: { rows: OverrideRow[]; errors: string[] };
  try {
    parsed = parseOverrideCsv(readFileSync(csvPath, 'utf8'), today);
  } catch (err) {
    if (err instanceof OverrideCsvHeaderError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }

  const { errors } = parsed;
  if (errors.length > 0) {
    console.error(`Refusing to import. ${errors.length} structural error(s), nothing was written:`);
    for (const e of errors.slice(0, 50)) console.error(`  ${e}`);
    if (errors.length > 50) console.error(`  ... and ${errors.length - 50} more`);
    process.exit(1);
  }

  // The flag, when given, is the author of record for the whole file. The CSV
  // column stays mandatory so a file passed around without the flag is still
  // attributable.
  const rows: OverrideRow[] = createdByFlag
    ? parsed.rows.map((r) => ({ ...r, created_by: createdByFlag }))
    : parsed.rows;

  const warnings: Warning[] = [];

  // Two overrides on the same scope, value and market in overlapping months:
  // only one will ever apply. Say so, or the loser looks like a bug.
  for (const { a, b } of detectOverlaps(rows)) {
    warnings.push({
      message: `lines ${a.sourceLine} and ${b.sourceLine} overlap on `
        + `${a.scope}=${a.scope_value} in ${a.market}; only one will ever apply `
        + '(most specific scope, then most recent, wins). Overrides do not stack.',
      payload: { line_a: a.sourceLine, line_b: b.sourceLine, scope: a.scope, scope_value: a.scope_value, market: a.market },
    });
  }
  for (const r of rows) {
    if (r.mode === 'multiplier' && r.value === 0) {
      warnings.push({
        message: `line ${r.sourceLine}: multiplier 0 zeroes the forecast for `
          + `${r.scope}=${r.scope_value} in ${r.market} from ${r.month_from} to ${r.month_to}. `
          + 'If the intent was "no override", delete the row instead.',
        payload: { line: r.sourceLine, scope: r.scope, scope_value: r.scope_value, market: r.market },
      });
    }
    if (r.mode === 'multiplier' && r.value >= 10) {
      warnings.push({
        message: `line ${r.sourceLine}: multiplier ${r.value} is a ${r.value}x forecast. `
          + 'Check this is not a unit count typed into a multiplier row.',
        payload: { line: r.sourceLine, value: r.value },
      });
    }
  }

  const months = rows.flatMap((r) => [r.month_from, r.month_to]).sort();
  const byMarket = new Map<string, number>();
  for (const r of rows) byMarket.set(r.market, (byMarket.get(r.market) ?? 0) + 1);

  console.log(`Parsed ${rows.length} override row(s), ${months[0]} to ${months[months.length - 1]}.`);
  for (const [market, n] of [...byMarket].sort()) console.log(`  ${market.padEnd(8)} ${n}`);
  console.log('');

  const pg = await getPgClient();
  try {
    // ---- Overlaps against what is already live, not just within the file. --
    const { rows: liveRows } = await pg.query<{
      override_id: string; scope: 'sku' | 'brand' | 'market'; scope_value: string;
      market: string; month_from: string; month_to: string;
    }>(
      `SELECT override_id, scope, scope_value, market,
              to_char(month_from, 'YYYY-MM-DD') AS month_from,
              to_char(month_to,   'YYYY-MM-DD') AS month_to
         FROM brain.forecast_override
        WHERE superseded_by IS NULL
          AND expires_on >= $1`,
      [today],
    );
    for (const r of rows) {
      for (const live of liveRows) {
        if (live.scope !== r.scope) continue;
        if (live.scope_value !== r.scope_value) continue;
        if (live.market !== r.market) continue;
        if (live.month_from > r.month_to || r.month_from > live.month_to) continue;
        warnings.push({
          message: `line ${r.sourceLine} overlaps live override ${live.override_id} on `
            + `${r.scope}=${r.scope_value} in ${r.market}. Both stay in the table; only one `
            + 'applies. Set superseded_by on the older row if it is meant to retire.',
          payload: { line: r.sourceLine, existing_override_id: live.override_id },
        });
      }
    }

    if (warnings.length > 0) {
      console.log(`${warnings.length} warning(s):`);
      for (const w of warnings.slice(0, 30)) console.log(`  ${w.message}`);
      if (warnings.length > 30) console.log(`  ... and ${warnings.length - 30} more`);
      console.log('');
    }

    if (dryRun) {
      console.log('--dry-run: no database writes.');
      console.log(`Would insert ${rows.length} row(s) into brain.forecast_override.`);
      return;
    }

    // ---- Bookkeeping, then one explicit transaction. -----------------------
    const { rows: connRows } = await pg.query<{ connection_id: string }>(
      `INSERT INTO meta.connection (source, label, status)
       VALUES ('operator_local', 'forecast-override-import', 'active')
       ON CONFLICT (source, label) DO UPDATE
         SET updated_at = NOW(), last_health_check_at = NOW(), last_health_check_ok = TRUE
       RETURNING connection_id`,
    );
    const connectionId = connRows[0]!.connection_id;

    const startedAt = Date.now();
    await withSyncRun(pg, {
      connectionId,
      source: 'operator_local',
      object: 'forecast_override',
      mode: 'manual',
      windowStart: months[0] ?? null,
      windowEnd: months[months.length - 1] ?? null,
    }, async (run) => {
      await pg.query('BEGIN');
      try {
        const COLS = 11;
        for (let i = 0; i < rows.length; i += 500) {
          const chunk = rows.slice(i, i + 500);
          const valuesSql = chunk
            .map((_, j) => '(' + Array.from({ length: COLS }, (__, k) => `$${j * COLS + k + 1}`).join(',') + ')')
            .join(',');
          const params = chunk.flatMap((r) => [
            r.scope, r.scope_value, r.market, r.month_from, r.month_to,
            r.mode, r.value, r.reason, r.created_by, r.expires_on, sourceRef,
          ]);
          await pg.query(
            `INSERT INTO brain.forecast_override
               (scope, scope_value, market, month_from, month_to,
                mode, value, reason, created_by, expires_on, source_ref)
             VALUES ${valuesSql}`,
            params,
          );
        }

        for (const w of warnings) {
          await pg.query(
            `INSERT INTO meta.sync_log (sync_run_id, level, message, payload)
             VALUES ($1, 'warn', $2, $3)`,
            [run.syncRunId, w.message, JSON.stringify({ ...w.payload, source_ref: sourceRef })],
          );
        }

        await pg.query('COMMIT');

        run.setRowsFetched(rows.length);
        run.setRowsUpserted(rows.length);

        console.log('Done.');
        console.log(`Inserted ${rows.length} override row(s) from ${sourceRef}.`);
        if (warnings.length > 0) {
          console.log(`${warnings.length} warning(s) logged to meta.sync_log.`);
        }
        console.log(`\nsync_run_id ${run.syncRunId} (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
      } catch (err) {
        await pg.query('ROLLBACK').catch(() => {});
        throw err;
      }
    });
  } finally {
    await pg.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
