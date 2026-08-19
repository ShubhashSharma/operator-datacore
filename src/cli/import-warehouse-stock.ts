#!/usr/bin/env tsx
// ============================================================================
// import-warehouse-stock.ts
// Imports an operator-supplied 3PL stock CSV into
// brain.warehouse_inventory_snapshot. Idempotent on
// (snapshot_date, warehouse_code, ean), so re-running the same file changes
// nothing.
//
// Cadence: weekly. The 3PL counts once a week, and the weekly restock planner
// treats a snapshot older than 7 days as modelled rather than measured.
//
// Usage:
//   npm run import-warehouse-stock                      # fetches from Drive
//   npm run import-warehouse-stock -- --dry-run
//   npm run import-warehouse-stock -- --drive-file-id 1hcCadK...
//   npm run import-warehouse-stock -- --csv /path/to/stock.csv
//   npm run import-warehouse-stock -- --csv stock.csv --snapshot-date 2026-08-04
//   npm run import-warehouse-stock -- --csv stock.csv --warehouse-code lemonpath_uk
//
// Source: the 3PL's stock export in Google Drive, fetched by file ID
// (WAREHOUSE_STOCK_DRIVE_FILE_ID in .env, or --drive-file-id). This reverses
// the 2026-08-08 decision to keep the importer file-only: that stood while
// there was no Drive code at all, and re-exporting the sheet by hand every
// week was the step that actually got skipped. --csv still works unchanged
// for a one-off or an offline re-run.
//
// The fetch is one files.get against a known ID (src/lib/google/drive.ts),
// NOT the whole-drive change-feed connector sketched in
// docs/runbooks/connect-google-drive.md, which remains unbuilt.
//
// The snapshot date defaults to the Drive file's own modifiedTime, not today:
// the sheet is the record of when the 3PL counted, and dating a Tuesday
// import "today" quietly makes a stale count look fresh to the weekly
// planner, which treats anything older than 7 days as modelled.
//
// The column layout is pinned in src/lib/warehouse/stock-sheet.ts, with an
// alias table so the 3PL's own header spellings work. Layout drift refuses
// the import and names both the headers found and the headers wanted. A
// silently mis-mapped quantity column ships the wrong pallet, so nothing is
// guessed at.
//
// Validation is complete before the database is touched, and a single error
// refuses the entire import. Nothing partial ever lands.
// ============================================================================

import { parseArgs } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { getPgClient } from '../lib/supabase.js';
import { withSyncRun } from '../lib/sync-run.js';
import { loadEnv } from '../lib/env.js';
import {
  getAccessToken,
  getFileMetadata,
  downloadFileAsCsv,
  isReadableAsCsv,
  ageInDays,
  modifiedDateIso,
  DriveError,
} from '../lib/google/drive.js';
import {
  parseStockSheet,
  StockSheetLayoutError,
  type ParseResult,
  type WarehouseStockRow,
} from '../lib/warehouse/stock-sheet.js';

const DEFAULT_WAREHOUSE_CODE = 'lemonpath_uk';

/**
 * How old the 3PL's count may be before the import warns. Matches the weekly
 * cadence: past this, the restock planner is modelling rather than measuring.
 */
const STALE_AFTER_DAYS = 7;

interface SkuMasterEntry {
  asin: string | null;
  seller_sku: string | null;
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'csv': { type: 'string' },
      'drive-file-id': { type: 'string' },
      'snapshot-date': { type: 'string' },
      'warehouse-code': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      // Only for a sheet that carries no available AND no reserved column.
      // Says: the 3PL has confirmed nothing is held back, so treat the whole
      // on-hand count as shippable to FBA.
      'assume-all-available': { type: 'boolean', default: false },
    },
  });

  const csvPath = values['csv'];
  const dryRun = !!values['dry-run'];
  const assumeAllAvailable = !!values['assume-all-available'];
  const warehouseCode = values['warehouse-code'] ?? DEFAULT_WAREHOUSE_CODE;

  const env = loadEnv();
  const driveFileId = values['drive-file-id'] ?? env.WAREHOUSE_STOCK_DRIVE_FILE_ID;

  if (csvPath && values['drive-file-id']) {
    console.error('Error: pass either --csv or --drive-file-id, not both.');
    process.exit(1);
  }
  if (!csvPath && !driveFileId) {
    console.error(
      'Error: no stock sheet to import.\n' +
      '  Set WAREHOUSE_STOCK_DRIVE_FILE_ID in .env (the 3PL export in Drive), or\n' +
      '  pass --drive-file-id <id>, or --csv /path/to/stock.csv for an offline run.',
    );
    process.exit(1);
  }

  // ---- Resolve the sheet, from Drive or from disk. ------------------------
  // Both paths produce the same two things: CSV text, and a source label that
  // says exactly which file the numbers came from.
  let csvText: string;
  let sourceFile: string;
  let sourceDescription: string;
  let defaultSnapshotDate = todayIso();
  const sourceWarnings: string[] = [];

  if (csvPath) {
    if (!existsSync(csvPath)) {
      console.error(`Error: stock CSV not found at ${csvPath}`);
      process.exit(1);
    }
    csvText = readFileSync(csvPath, 'utf8');
    sourceFile = path.basename(csvPath);
    sourceDescription = csvPath;
  } else {
    try {
      const accessToken = await getAccessToken();
      const meta = await getFileMetadata(driveFileId!, accessToken);

      if (!isReadableAsCsv(meta.mimeType)) {
        console.error(
          `Error: Drive file "${meta.name}" is ${meta.mimeType}, which cannot be read as rows.\n` +
          '  Point WAREHOUSE_STOCK_DRIVE_FILE_ID at a CSV or a Google Sheet. An .xlsx in\n' +
          '  Drive is not readable here. Re-save it as either of those.',
        );
        process.exit(1);
      }

      csvText = await downloadFileAsCsv(driveFileId!, accessToken, meta.mimeType);

      // The file's own last-edit time is the count date. Far better than
      // "today", which would date a week-old count as fresh.
      defaultSnapshotDate = modifiedDateIso(meta.modifiedTime);
      const age = ageInDays(meta.modifiedTime);
      if (Number.isFinite(age) && age > STALE_AFTER_DAYS) {
        sourceWarnings.push(
          `Drive file "${meta.name}" was last modified ${age} days ago ` +
          `(${meta.modifiedTime}). The 3PL counts weekly, so this stock is stale: ` +
          'the restock plan built on it is modelled, not measured.',
        );
      }

      sourceFile = `${meta.name} (drive:${meta.id} @ ${meta.modifiedTime})`;
      sourceDescription = `Google Drive: ${meta.name} [${meta.id}], modified ${meta.modifiedTime}`;
    } catch (err) {
      if (err instanceof DriveError) {
        console.error(err.message);
        process.exit(1);
      }
      throw err;
    }
  }

  const snapshotDate = values['snapshot-date'] ?? defaultSnapshotDate;

  if (!/^\d{4}-\d{2}-\d{2}$/.test(snapshotDate)) {
    console.error(`Error: --snapshot-date must be YYYY-MM-DD. Got "${snapshotDate}".`);
    process.exit(1);
  }
  if (snapshotDate > todayIso()) {
    console.error(`Error: --snapshot-date ${snapshotDate} is in the future.`);
    process.exit(1);
  }

  console.log('operator-datacore — import warehouse stock');
  console.log('-------------------------------------------');
  console.log(`  Source:         ${sourceDescription}`);
  console.log(`  Warehouse:      ${warehouseCode}`);
  console.log(`  Snapshot date:  ${snapshotDate}`);
  console.log(`  Dry-run:        ${dryRun}`);
  console.log('');

  // ---- Parse and validate, entirely before any database contact. -----------
  let parsed: ParseResult;
  try {
    parsed = parseStockSheet(csvText, { assumeAllAvailable });
  } catch (err) {
    if (err instanceof StockSheetLayoutError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }

  const { rows, errors, warnings, mapping, unmappedHeaders } = parsed;

  // Staleness is about the run, not any one row, so it leads the warnings and
  // lands in meta.sync_log alongside them.
  warnings.unshift(...sourceWarnings);

  console.log('Column mapping:');
  for (const [col, idx] of Object.entries(mapping)) {
    console.log(`  ${col.padEnd(19)} <- sheet column ${idx}`);
  }
  if (unmappedHeaders.length > 0) {
    console.log(`  ignored: ${unmappedHeaders.join(', ')}`);
  }
  console.log('');

  if (errors.length > 0) {
    console.error(`Refusing to import — ${errors.length} error(s), nothing was written:`);
    for (const e of errors.slice(0, 50)) console.error(`  ${e}`);
    if (errors.length > 50) console.error(`  ... and ${errors.length - 50} more`);
    process.exit(1);
  }

  const totalOnHand = rows.reduce((s, r) => s + r.on_hand_quantity, 0);
  const totalAvailable = rows.reduce((s, r) => s + r.available_quantity, 0);
  console.log(
    `Parsed ${rows.length} line(s): ${totalOnHand} units on hand, ` +
    `${totalAvailable} available to ship.`,
  );
  console.log('');

  const pg = await getPgClient();
  try {
    // ---- Resolve asin / seller_sku by EAN from the SKU master. -------------
    // The sheet may carry them; the master wins when the sheet is silent.
    // An EAN the master has never heard of is imported anyway with asin NULL
    // and logged, because dropping stock that physically exists is worse than
    // holding it un-joined.
    const { rows: masterRows } = await pg.query<{ ean: string; asin: string | null; seller_sku: string | null }>(
      'SELECT ean, asin, seller_sku FROM brain.sku_master',
    );
    const master = new Map<string, SkuMasterEntry>();
    for (const m of masterRows) {
      if (!master.has(m.ean)) master.set(m.ean, { asin: m.asin, seller_sku: m.seller_sku });
    }

    const resolved: WarehouseStockRow[] = [];
    const unknownEans: string[] = [];
    for (const r of rows) {
      const m = master.get(r.ean);
      if (!m) unknownEans.push(r.ean);
      resolved.push({
        ...r,
        asin: r.asin ?? m?.asin ?? null,
        seller_sku: r.seller_sku ?? m?.seller_sku ?? null,
      });
    }
    if (unknownEans.length > 0) {
      warnings.push(
        `${unknownEans.length} EAN(s) not in brain.sku_master, imported with asin NULL ` +
        `(they will not join to analytics.inventory_health_by_asin): ${unknownEans.slice(0, 10).join(', ')}` +
        (unknownEans.length > 10 ? ` and ${unknownEans.length - 10} more` : ''),
      );
    }
    const withoutAsin = resolved.filter((r) => !r.asin).length;

    // ---- What the write would do, resolved against current state. ----------
    const { rows: existingRows } = await pg.query<{ ean: string }>(
      `SELECT ean FROM brain.warehouse_inventory_snapshot
        WHERE snapshot_date = $1 AND warehouse_code = $2`,
      [snapshotDate, warehouseCode],
    );
    const existing = new Set(existingRows.map((r) => r.ean));
    const wouldUpdate = resolved.filter((r) => existing.has(r.ean)).length;
    const wouldInsert = resolved.length - wouldUpdate;
    const wouldOrphan = existing.size - wouldUpdate;

    console.log(`Would insert ${wouldInsert}, update ${wouldUpdate}.`);
    if (wouldOrphan > 0) {
      console.log(
        `Note: ${wouldOrphan} row(s) already on ${snapshotDate} for ${warehouseCode} ` +
        'are absent from this file. They are left in place, not deleted. If this ' +
        'file is a full recount, use a fresh --snapshot-date.',
      );
    }
    if (withoutAsin > 0) {
      console.log(`${withoutAsin} row(s) will land with asin NULL.`);
    }
    if (warnings.length > 0) {
      console.log('');
      console.log(`${warnings.length} warning(s):`);
      for (const w of warnings.slice(0, 30)) console.log(`  ${w}`);
      if (warnings.length > 30) console.log(`  ... and ${warnings.length - 30} more`);
    }

    if (dryRun) {
      console.log('');
      console.log('--dry-run — no database writes.');
      return;
    }

    // ---- Bookkeeping, then one explicit transaction. -----------------------
    const { rows: connRows } = await pg.query<{ connection_id: string }>(
      `INSERT INTO meta.connection (source, label, status)
       VALUES ('operator_local', 'warehouse-stock-import', 'active')
       ON CONFLICT (source, label) DO UPDATE
         SET updated_at = NOW(), last_health_check_at = NOW(), last_health_check_ok = TRUE
       RETURNING connection_id`,
    );
    const connectionId = connRows[0]!.connection_id;

    const startedAt = Date.now();
    await withSyncRun(pg, {
      connectionId,
      source: 'operator_local',
      object: 'warehouse_inventory_snapshot',
      mode: 'manual',
      windowStart: snapshotDate,
      windowEnd: snapshotDate,
    }, async (run) => {
      await pg.query('BEGIN');
      try {
        let inserted = 0;
        let updated = 0;
        for (const r of resolved) {
          const res = await pg.query<{ inserted: boolean }>(
            `INSERT INTO brain.warehouse_inventory_snapshot (
               snapshot_date, warehouse_code, ean, asin, seller_sku, product_name,
               on_hand_quantity, available_quantity, reserved_quantity, inbound_quantity,
               source_file, ingested_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10,
               $11, NOW()
             )
             ON CONFLICT (snapshot_date, warehouse_code, ean) DO UPDATE SET
               asin               = EXCLUDED.asin,
               seller_sku         = EXCLUDED.seller_sku,
               product_name       = EXCLUDED.product_name,
               on_hand_quantity   = EXCLUDED.on_hand_quantity,
               available_quantity = EXCLUDED.available_quantity,
               reserved_quantity  = EXCLUDED.reserved_quantity,
               inbound_quantity   = EXCLUDED.inbound_quantity,
               source_file        = EXCLUDED.source_file,
               ingested_at        = NOW()
             RETURNING (xmax = 0) AS inserted`,
            [
              snapshotDate, warehouseCode, r.ean, r.asin, r.seller_sku, r.product_name,
              r.on_hand_quantity, r.available_quantity, r.reserved_quantity, r.inbound_quantity,
              sourceFile,
            ],
          );
          if (res.rows[0]!.inserted) inserted++;
          else updated++;
        }

        for (const w of warnings) {
          await pg.query(
            `INSERT INTO meta.sync_log (sync_run_id, level, message, payload)
             VALUES ($1, 'warn', $2, $3)`,
            [run.syncRunId, w, JSON.stringify({ warehouse_code: warehouseCode, snapshot_date: snapshotDate, source_file: sourceFile })],
          );
        }

        await pg.query('COMMIT');

        run.setRowsFetched(resolved.length);
        run.setRowsUpserted(inserted + updated);

        console.log('');
        console.log('Done.');
        console.log(`Rows: ${inserted} inserted, ${updated} updated.`);
        console.log(`Units: ${totalOnHand} on hand, ${totalAvailable} available at ${warehouseCode} on ${snapshotDate}.`);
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
