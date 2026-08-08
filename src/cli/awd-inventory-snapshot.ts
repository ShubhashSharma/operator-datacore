#!/usr/bin/env tsx
// ============================================================================
// awd-inventory-snapshot.ts
// Pulls current Amazon Warehousing and Distribution (AWD) inventory via SP-API
// listInventory (GET /awd/2024-05-09/inventory) and upserts into
// brain.awd_inventory_snapshot.
//
// Cadence: daily, alongside the FBA inventory snapshot. The weekly restock
// planner treats an AWD snapshot older than 3 days as stale, the same budget
// FBA inventory gets, because US replenishment sources from AWD first.
//
// Usage:
//   npm run awd-inventory-snapshot
//   npm run awd-inventory-snapshot -- --dry-run
//   npm run awd-inventory-snapshot -- --snapshot-date 2026-08-07
//   npm run awd-inventory-snapshot -- --marketplace-id ATVPDKIKX0DER
//
// The sync_run object name is 'awd_inventory_snapshot', matching the two runs
// already recorded on 2026-06-19 and 2026-06-30, so the history stays
// continuous. The code behind those runs was never committed; this file
// replaces it.
//
// Identity resolution: listInventory returns the seller SKU and nothing else
// that identifies the product. asin and product_name are looked up from the
// most recent brain.fba_inventory_snapshot row for the same (marketplace, sku),
// falling back to brain.sku_master by seller_sku. An unresolved SKU is still
// written, with asin NULL, and logged. fnsku is not exposed by the API and is
// written as the empty string, which is what the primary key expects.
//
// AWD to FBA auto-replenishment state is NOT captured, because the AWD API
// does not expose it. See the note in src/lib/sp-api/awd.ts. The related
// figure the API does give, replenishmentQuantity (units already in transit
// AWD to FBA), is reported in the run summary and logged to meta.sync_log.
// ============================================================================

import { parseArgs } from 'node:util';
import { loadEnvForAmazonShared, getSpApiRegionConfig, type SpApiRegion } from '../lib/env.js';
import { getPgClient } from '../lib/supabase.js';
import { SpApiClient } from '../lib/sp-api/client.js';
import { listAwdInventory, toSnapshotRow, type AwdSnapshotRow } from '../lib/sp-api/awd.js';
import { withSyncRun } from '../lib/sync-run.js';

/** AWD is a North America programme. US is the only marketplace RW uses it in. */
const AWD_REGION: SpApiRegion = 'na';
const DEFAULT_MARKETPLACE_ID = 'ATVPDKIKX0DER';

/** Recorded on every row so an API-sourced snapshot is distinguishable later. */
const SOURCE_REF = 'awd-api:2024-05-09/inventory';

interface ResolvedRow extends AwdSnapshotRow {
  asin: string | null;
  product_name: string | null;
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'snapshot-date': { type: 'string' },
      'marketplace-id': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
  });

  const dryRun = !!values['dry-run'];
  const marketplaceId = values['marketplace-id'] ?? DEFAULT_MARKETPLACE_ID;
  const snapshotDate = values['snapshot-date'] ?? todayIso();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(snapshotDate)) {
    console.error(`Error: --snapshot-date must be YYYY-MM-DD. Got "${snapshotDate}".`);
    process.exit(1);
  }

  const env = loadEnvForAmazonShared();
  const regionConfig = getSpApiRegionConfig(AWD_REGION, env);

  console.log('operator-datacore — AWD inventory snapshot');
  console.log('-------------------------------------------');
  console.log(`  Region:         ${regionConfig.region}`);
  console.log(`  Marketplace:    ${marketplaceId}`);
  console.log(`  Snapshot date:  ${snapshotDate}`);
  console.log(`  Dry-run:        ${dryRun}`);
  console.log('');

  const spClient = new SpApiClient({
    region: regionConfig.region,
    clientId: env.SP_API_LWA_CLIENT_ID,
    clientSecret: env.SP_API_LWA_CLIENT_SECRET,
    refreshToken: regionConfig.refreshToken,
  });

  const { summaries, pages } = await listAwdInventory({
    spClient,
    onPage: (info) => {
      console.log(`  page ${info.page}: ${info.rowsFetched} SKU(s) from API (${info.cumulative} so far)`);
    },
  });
  console.log(`Fetched ${summaries.length} AWD SKU(s) across ${pages} page(s).`);
  console.log('');

  const rows = summaries.map(toSnapshotRow);
  const totalAvailable = rows.reduce((s, r) => s + r.available_quantity, 0);
  const totalInbound = rows.reduce((s, r) => s + r.inbound_quantity, 0);
  const totalReplenishing = rows.reduce((s, r) => s + r.replenishment_quantity, 0);

  const pg = await getPgClient();
  try {
    // ---- Resolve asin / product_name, which listInventory does not return. --
    const { rows: fbaRows } = await pg.query<{ sku: string; asin: string | null; product_name: string | null }>(
      `SELECT DISTINCT ON (sku) sku, asin, product_name
         FROM brain.fba_inventory_snapshot
        WHERE marketplace_id = $1
        ORDER BY sku, snapshot_date DESC`,
      [marketplaceId],
    );
    const bySku = new Map(fbaRows.map((r) => [r.sku, r]));

    const { rows: masterRows } = await pg.query<{ seller_sku: string | null; asin: string | null }>(
      'SELECT seller_sku, asin FROM brain.sku_master WHERE seller_sku IS NOT NULL',
    );
    const masterBySku = new Map<string, string | null>();
    for (const m of masterRows) {
      if (m.seller_sku && !masterBySku.has(m.seller_sku)) masterBySku.set(m.seller_sku, m.asin);
    }

    const resolved: ResolvedRow[] = rows.map((r) => {
      const fba = bySku.get(r.sku);
      return {
        ...r,
        asin: fba?.asin ?? masterBySku.get(r.sku) ?? null,
        product_name: fba?.product_name ?? null,
      };
    });
    const unresolved = resolved.filter((r) => !r.asin);

    const warnings: string[] = [];
    if (unresolved.length > 0) {
      warnings.push(
        `${unresolved.length} AWD SKU(s) could not be resolved to an ASIN, written with asin NULL ` +
        `(they will not join to analytics.inventory_health_by_asin): ` +
        `${unresolved.slice(0, 10).map((r) => r.sku).join(', ')}` +
        (unresolved.length > 10 ? ` and ${unresolved.length - 10} more` : ''),
      );
    }
    if (totalReplenishing > 0) {
      warnings.push(
        `${totalReplenishing} unit(s) are in transit AWD to FBA (listInventory ` +
        'replenishmentQuantity). No column holds this: the AWD API exposes no ' +
        'auto-replenishment state, so it is recorded here rather than invented ' +
        'into the schema.',
      );
    }

    // ---- What the write would do, resolved against current state. ----------
    const { rows: existingRows } = await pg.query<{ sku: string }>(
      `SELECT sku FROM brain.awd_inventory_snapshot
        WHERE snapshot_date = $1 AND marketplace_id = $2`,
      [snapshotDate, marketplaceId],
    );
    const existing = new Set(existingRows.map((r) => r.sku));
    const wouldUpdate = resolved.filter((r) => existing.has(r.sku)).length;
    const wouldInsert = resolved.length - wouldUpdate;

    console.log(`Would insert ${wouldInsert}, update ${wouldUpdate}.`);
    console.log(
      `Units: ${totalAvailable} available in AWD, ${totalInbound} inbound to AWD, ` +
      `${totalReplenishing} in transit AWD to FBA.`,
    );
    if (warnings.length > 0) {
      console.log('');
      for (const w of warnings) console.log(`  ${w}`);
    }

    if (dryRun) {
      console.log('');
      console.log('--dry-run — no database writes.');
      return;
    }

    const { rows: connRows } = await pg.query<{ connection_id: string }>(
      `INSERT INTO meta.connection (source, label, region, marketplace_ids, status)
       VALUES ('amazon_sp_api', $1, $2, $3, 'active')
       ON CONFLICT (source, label) DO UPDATE
         SET region = EXCLUDED.region, marketplace_ids = EXCLUDED.marketplace_ids,
             last_health_check_at = NOW(), last_health_check_ok = TRUE,
             updated_at = NOW()
       RETURNING connection_id`,
      [`amazon-${regionConfig.region}`, regionConfig.region, regionConfig.marketplaceIds],
    );
    const connectionId = connRows[0]!.connection_id;

    const startedAt = Date.now();
    // Object name held at 'awd_inventory_snapshot' so the 2026-06 history and
    // the meta.sync_freshness budget keep pointing at this run.
    await withSyncRun(pg, {
      connectionId,
      source: 'amazon_sp_api',
      object: 'awd_inventory_snapshot',
      mode: 'incremental',
      windowStart: snapshotDate,
      windowEnd: snapshotDate,
    }, async (run) => {
      let inserted = 0;
      let updated = 0;
      for (const r of resolved) {
        const res = await pg.query<{ inserted: boolean }>(
          `INSERT INTO brain.awd_inventory_snapshot (
             snapshot_date, marketplace_id, asin, sku, fnsku, product_name,
             available_quantity, reserved_quantity, inbound_quantity, unsellable_quantity,
             source_report_id, raw_id, ingested_at
           ) VALUES (
             $1, $2, $3, $4, '', $5,
             $6, $7, $8, $9,
             $10, NULL, NOW()
           )
           ON CONFLICT (snapshot_date, marketplace_id, sku, fnsku) DO UPDATE SET
             asin                = EXCLUDED.asin,
             product_name        = EXCLUDED.product_name,
             available_quantity  = EXCLUDED.available_quantity,
             reserved_quantity   = EXCLUDED.reserved_quantity,
             inbound_quantity    = EXCLUDED.inbound_quantity,
             unsellable_quantity = EXCLUDED.unsellable_quantity,
             source_report_id    = EXCLUDED.source_report_id,
             ingested_at         = NOW()
           RETURNING (xmax = 0) AS inserted`,
          [
            snapshotDate, marketplaceId, r.asin, r.sku, r.product_name,
            r.available_quantity, r.reserved_quantity, r.inbound_quantity, r.unsellable_quantity,
            SOURCE_REF,
          ],
        );
        if (res.rows[0]!.inserted) inserted++;
        else updated++;
      }

      for (const w of warnings) {
        await pg.query(
          `INSERT INTO meta.sync_log (sync_run_id, level, message, payload)
           VALUES ($1, 'warn', $2, $3)`,
          [run.syncRunId, w, JSON.stringify({
            marketplace_id: marketplaceId,
            snapshot_date: snapshotDate,
            replenishment_quantity_total: totalReplenishing,
          })],
        );
      }

      run.setRowsFetched(summaries.length);
      run.setRowsUpserted(inserted + updated);

      console.log('');
      console.log('Done.');
      console.log(`Rows: ${inserted} inserted, ${updated} updated for ${snapshotDate}.`);
      console.log(`\nsync_run_id ${run.syncRunId} (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
    });
  } finally {
    await pg.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
