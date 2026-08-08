#!/usr/bin/env tsx
// ============================================================================
// ingest-inbound-shipments.ts
// Pulls open FBA inbound shipments and their line items via SP-API
// Fulfillment Inbound, and upserts brain.fba_inbound_shipments and
// brain.fba_inbound_shipment_items. Feeds analytics.inbound_supply_by_asin,
// the committed-supply view the weekly restock planner subtracts before
// proposing a reorder.
//
// Cadence: weekly, ahead of the planner. Freshness budget is 3 days
// (meta.sync_freshness, object fba_inbound_shipments), so twice a week is the
// comfortable rhythm and once a week is the floor.
//
// Usage:
//   npm run ingest-inbound-shipments                      # every configured region
//   npm run ingest-inbound-shipments -- --region eu       # one region
//   npm run ingest-inbound-shipments -- --dry-run         # resolve config, write nothing
//   npm run ingest-inbound-shipments -- --skip-dates      # spine only, no ETA pass
//   npm run ingest-inbound-shipments -- --eta-lookback-days 60
//
// Note on regions: the shipment list is account-wide within an SP-API region,
// so this runs once per region (na, eu) rather than once per marketplace.
// Which planner region a shipment belongs to comes from its destination
// fulfilment centre, not from the endpoint it was read through.
// ============================================================================

import { parseArgs } from 'node:util';
import {
  loadEnvForAmazonShared,
  getSpApiRegionConfig,
  getConfiguredSpApiRegions,
  type SpApiRegion,
} from '../lib/env.js';
import { getPgClient } from '../lib/supabase.js';
import { SpApiClient } from '../lib/sp-api/client.js';
import { ingestInboundShipments } from '../lib/sp-api/inbound.js';
import { withSyncRun } from '../lib/sync-run.js';

const DEFAULT_ETA_LOOKBACK_DAYS = 120;
const DEFAULT_ETA_MAX_PLANS = 120;

function parsePositiveInt(raw: string | undefined, fallback: number, flag: string): number {
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${flag} must be a positive whole number. Got "${raw}".`);
  }
  return n;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      region: { type: 'string' },
      'dry-run': { type: 'boolean' },
      'skip-dates': { type: 'boolean' },
      'eta-lookback-days': { type: 'string' },
      'eta-max-plans': { type: 'string' },
    },
  });

  const env = loadEnvForAmazonShared();

  let regions: SpApiRegion[];
  if (values.region) {
    const requested = values.region as SpApiRegion;
    if (requested !== 'na' && requested !== 'eu' && requested !== 'fe') {
      throw new Error(`--region must be one of: na, eu, fe. Got "${values.region}".`);
    }
    regions = [requested];
  } else {
    regions = getConfiguredSpApiRegions(env);
    if (regions.length === 0) {
      throw new Error('No SP-API region has credentials configured. Set SP_API_REFRESH_TOKEN (with SP_API_REGION) or SP_API_<REGION>_REFRESH_TOKEN in .env.');
    }
  }

  const etaLookbackDays = parsePositiveInt(
    values['eta-lookback-days'], DEFAULT_ETA_LOOKBACK_DAYS, '--eta-lookback-days',
  );
  const etaMaxPlans = parsePositiveInt(
    values['eta-max-plans'], DEFAULT_ETA_MAX_PLANS, '--eta-max-plans',
  );
  const skipDates = values['skip-dates'] === true;

  console.log('operator-datacore: FBA inbound shipments');
  console.log('------------------------------------------');
  console.log(`  Regions:          ${regions.join(', ')}`);
  console.log(`  ETA enrichment:   ${skipDates ? 'skipped' : `on (lookback ${etaLookbackDays}d, max ${etaMaxPlans} plans)`}`);

  const configs = regions.map((region) => {
    const cfg = getSpApiRegionConfig(region, env);
    const marketplaceId = cfg.marketplaceIds[0];
    if (!marketplaceId) {
      throw new Error(`Region '${region}' has no marketplace ids configured. Set SP_API_${region.toUpperCase()}_MARKETPLACE_IDS in .env.`);
    }
    return { region, marketplaceId, refreshToken: cfg.refreshToken };
  });

  for (const cfg of configs) {
    console.log(`  ${cfg.region}: querying as marketplace ${cfg.marketplaceId} (list is account-wide within the region)`);
  }
  console.log('');

  if (values['dry-run']) {
    console.log('Dry run: nothing was fetched and nothing was written.');
    console.log('A real run would, for each region above:');
    console.log('  1. call v0 getShipments once per open status (WORKING, READY_TO_SHIP, SHIPPED,');
    console.log('     IN_TRANSIT, DELIVERED, CHECKED_IN, RECEIVING), following NextToken;');
    console.log(`  2. ${skipDates ? 'skip the date pass;' : 'walk recent v2024-03-20 inbound plans for created dates and delivery windows;'}`);
    console.log('  3. call v0 getShipmentItems per shipment for shipped and received quantities;');
    console.log('  4. upsert brain.fba_inbound_shipments and brain.fba_inbound_shipment_items;');
    console.log('  5. re-check any shipment the lake still holds open that Amazon no longer lists.');
    return;
  }

  const pg = await getPgClient();

  try {
    for (const cfg of configs) {
      const spClient = new SpApiClient({
        region: cfg.region,
        clientId: env.SP_API_LWA_CLIENT_ID,
        clientSecret: env.SP_API_LWA_CLIENT_SECRET,
        refreshToken: cfg.refreshToken,
      });

      const { rows: connRows } = await pg.query<{ connection_id: string }>(
        `INSERT INTO meta.connection (source, label, region, marketplace_ids, status)
         VALUES ('amazon_sp_api', $1, $2, $3, 'active')
         ON CONFLICT (source, label) DO UPDATE
           SET region = EXCLUDED.region, marketplace_ids = EXCLUDED.marketplace_ids,
               last_health_check_at = NOW(), last_health_check_ok = TRUE,
               updated_at = NOW()
         RETURNING connection_id`,
        [`amazon-${cfg.region}`, cfg.region, [cfg.marketplaceId]],
      );
      const connectionId = connRows[0]!.connection_id;

      console.log(`Region ${cfg.region}:`);
      const startedAt = Date.now();

      await withSyncRun(pg, {
        connectionId,
        source: 'amazon_sp_api',
        object: 'fba_inbound_shipments',
        mode: 'incremental',
        windowStart: new Date(),
        windowEnd: new Date(),
      }, async (run) => {
        const result = await ingestInboundShipments({
          spClient,
          pg,
          marketplaceId: cfg.marketplaceId,
          spApiRegion: cfg.region,
          skipDates,
          etaLookbackDays,
          etaMaxPlans,
          log: (line) => console.log(line),
        });

        run.setRowsFetched(result.shipments + result.items);
        run.setRowsUpserted(result.shipments + result.items);
        if (result.unmappedFcCodes.length > 0) run.setStatus('partial');

        const durationSec = ((Date.now() - startedAt) / 1000).toFixed(1);
        const byRegion = Object.entries(result.unitsByRegion)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([region, units]) => `${region} ${units}`)
          .join(', ') || 'none';
        console.log(
          `  done in ${durationSec}s: ${result.shipments} open shipment(s), ${result.items} line(s), ` +
          `${result.openUnitsTotal} open unit(s) [${byRegion}], dates on ${result.datesMatched}, ` +
          `${result.reconciledShipments} shipment(s) re-checked`,
        );
        if (result.unmappedFcCodes.length > 0) {
          console.log(`  UNMAPPED fulfilment centres: ${result.unmappedFcCodes.join(', ')}. Add them to FC_PREFIX_REGION in src/lib/sp-api/inbound.ts`);
        }
      });
      console.log('');
    }

    await reportReconciliation(pg);
  } finally {
    await pg.end();
  }
}

/**
 * Print the committed-supply view against afn_inbound_total from the latest
 * FBA inventory snapshot. They measure the same thing by different routes, so
 * a gap wider than a few percent means a shipment or a SKU mapping is missing.
 *
 * The EU side is taken per ASIN as the largest of the DE/FR/IT/ES numbers, not
 * their sum. EU inventory is pooled, so one physical unit inbound to a German
 * fulfilment centre shows up on the German, French, Italian and Spanish rows
 * alike; summing them would count it four times and make the view look short.
 */
async function reportReconciliation(pg: import('pg').Client): Promise<void> {
  const { rows } = await pg.query<{
    destination_region: string;
    inbound_view: string;
    inbound_snapshot: string;
  }>(
    `WITH view_side AS (
        SELECT destination_region, SUM(open_inbound_units) AS units
          FROM analytics.inbound_supply_by_asin
         GROUP BY destination_region
     ),
     snapshot_per_asin AS (
        SELECT CASE
                 WHEN marketplace_id = 'A1F83G8C2ARO7P' THEN 'UK'
                 WHEN marketplace_id = 'ATVPDKIKX0DER'  THEN 'US'
                 ELSE 'EU'
               END AS destination_region,
               asin,
               MAX(afn_inbound_total) AS units
          FROM analytics.inventory_health_by_asin
         WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM analytics.inventory_health_by_asin)
         GROUP BY 1, 2
     ),
     snapshot_side AS (
        SELECT destination_region, SUM(units) AS units
          FROM snapshot_per_asin
         GROUP BY destination_region
     )
     SELECT COALESCE(v.destination_region, s.destination_region) AS destination_region,
            COALESCE(v.units, 0)::text AS inbound_view,
            COALESCE(s.units, 0)::text AS inbound_snapshot
       FROM view_side v
       FULL OUTER JOIN snapshot_side s USING (destination_region)
      ORDER BY 1`,
  );

  console.log('Reconciliation against afn_inbound_total (latest inventory snapshot):');
  let totalView = 0;
  let totalSnap = 0;
  for (const row of rows) {
    const view = Number(row.inbound_view);
    const snap = Number(row.inbound_snapshot);
    totalView += view;
    totalSnap += snap;
    const drift = snap === 0 ? (view === 0 ? '0.0' : 'n/a') : (((view - snap) / snap) * 100).toFixed(1);
    console.log(`  ${row.destination_region.padEnd(4)} view ${String(view).padStart(6)}   snapshot ${String(snap).padStart(6)}   drift ${drift}%`);
  }
  const totalDrift = totalSnap === 0 ? 'n/a' : (((totalView - totalSnap) / totalSnap) * 100).toFixed(1);
  console.log(`  ALL  view ${String(totalView).padStart(6)}   snapshot ${String(totalSnap).padStart(6)}   drift ${totalDrift}%`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
