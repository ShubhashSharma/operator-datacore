#!/usr/bin/env tsx
// ============================================================================
// search-catalog.ts
//
// One-off new-product / market-research check: search Amazon's catalog by
// keyword phrase (SP-API searchCatalogItems) to see whether a candidate
// product idea already exists as a category, how many listings compete for
// it, and how well-ranked (BSR) the top ones are — WITHOUT needing to own a
// matching ASIN. Complements Search Query Performance, which only covers
// ASINs we already sell.
//
// Read-only. Makes no writes anywhere; prints a table and saves a CSV per
// keyword/marketplace to the current working directory.
//
// Usage:
//   npm run search-catalog -- --keywords "loose base cheesecake pan 6 cup" --marketplaces UK,US
//   npm run search-catalog -- --keywords "brownie pan loose base 6 cup;brownie pan loose base 12 cup;loose base cake pan" --marketplaces UK,US
//
// Separate multiple phrases with ';'. Each phrase is searched independently
// per marketplace so results aren't conflated.
// ============================================================================

import { parseArgs } from 'node:util';
import { writeFileSync } from 'node:fs';
import { loadEnvForAmazonShared, getSpApiRegionConfig, type SpApiRegion } from '../lib/env.js';
import { SpApiClient } from '../lib/sp-api/client.js';
import { searchCatalogItems, getCatalogItem, type CatalogSearchResult, type CatalogItemDetail } from '../lib/sp-api/catalog.js';
import { getItemOffersBatch, type PricingResult } from '../lib/sp-api/pricing.js';
import { MARKETPLACE_ALIASES } from '../lib/marketplaces.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** getCatalogItem rate limit is 2 req/s + burst 2 — pace well under it. */
const CATALOG_ITEM_DELAY_MS = 550;

const MARKETPLACE_TLD: Record<string, string> = {
  ATVPDKIKX0DER: 'com',
  A1F83G8C2ARO7P: 'co.uk',
  A1PA6795UKMFR9: 'de',
};

const MARKETPLACE_REGION: Record<string, SpApiRegion> = {
  ATVPDKIKX0DER: 'na',
  A1F83G8C2ARO7P: 'eu',
  A1PA6795UKMFR9: 'eu',
};

function csvEscape(v: string): string {
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      keywords: { type: 'string' },
      marketplaces: { type: 'string', default: 'UK,US' },
      enrich: { type: 'boolean', default: true },
    },
  });

  if (!values.keywords) {
    throw new Error('--keywords is required, e.g. --keywords "loose base cheesecake pan 6 cup;brownie pan loose base 6 cup"');
  }
  const phrases = values.keywords.split(';').map((s) => s.trim()).filter(Boolean);
  const marketplaceIds = (values.marketplaces as string).split(',').map((s) => s.trim().toUpperCase())
    .map((tok) => MARKETPLACE_ALIASES[tok] ?? tok);

  const env = loadEnvForAmazonShared();
  const clientByRegion = new Map<SpApiRegion, SpApiClient>();

  function getClient(marketplaceId: string): SpApiClient {
    const region = MARKETPLACE_REGION[marketplaceId];
    if (!region) throw new Error(`No region mapping for ${marketplaceId} in this script — add one.`);
    let spClient = clientByRegion.get(region);
    if (!spClient) {
      const regionConfig = getSpApiRegionConfig(region, env);
      spClient = new SpApiClient({
        region,
        clientId: env.SP_API_LWA_CLIENT_ID,
        clientSecret: env.SP_API_LWA_CLIENT_SECRET,
        refreshToken: regionConfig.refreshToken,
      });
      clientByRegion.set(region, spClient);
    }
    return spClient;
  }

  console.log('operator-datacore — catalog keyword market-research scan');
  console.log('----------------------------------------------------------');
  console.log(`  Phrases:       ${phrases.length}`);
  console.log(`  Marketplaces:  ${marketplaceIds.join(', ')}`);
  console.log(`  Enrich:        ${values.enrich ? 'yes (catalog detail + pricing)' : 'no (search only)'}`);
  console.log('');

  const rows: Array<{ phrase: string; marketplaceId: string } & CatalogSearchResult> = [];

  for (const phrase of phrases) {
    for (const marketplaceId of marketplaceIds) {
      if (!MARKETPLACE_REGION[marketplaceId]) {
        console.error(`  Skipping ${marketplaceId}: no region mapping in this script — add one.`);
        continue;
      }
      console.log(`"${phrase}" — ${marketplaceId}:`);
      const results = await searchCatalogItems({
        spClient: getClient(marketplaceId),
        marketplaceId,
        keywords: phrase,
        tld: MARKETPLACE_TLD[marketplaceId] ?? 'com',
      });
      console.log(`  ${results.length} listing(s) found`);
      for (const r of results.slice(0, 10)) {
        console.log(`    ${r.asin}  ${r.brand} — ${r.title}`);
      }
      for (const r of results) rows.push({ phrase, marketplaceId, ...r });
    }
  }

  // Dedupe (asin, marketplaceId) pairs — the same ASIN often turns up under
  // multiple phrases, and enrichment calls are the slow/rate-limited part.
  const uniquePairs = new Map<string, { asin: string; marketplaceId: string }>();
  for (const r of rows) uniquePairs.set(`${r.asin}|${r.marketplaceId}`, { asin: r.asin, marketplaceId: r.marketplaceId });
  const pairList = Array.from(uniquePairs.values());

  const catalogDetail = new Map<string, CatalogItemDetail>();
  const pricingDetail = new Map<string, PricingResult>();

  if (values.enrich && pairList.length > 0) {
    console.log('');
    console.log(`Enriching ${pairList.length} unique listing(s) with catalog detail (brand/dimensions/images)...`);
    for (let i = 0; i < pairList.length; i++) {
      const pair = pairList[i]!;
      try {
        const detail = await getCatalogItem({ spClient: getClient(pair.marketplaceId), marketplaceId: pair.marketplaceId, asin: pair.asin });
        catalogDetail.set(`${pair.asin}|${pair.marketplaceId}`, detail);
      } catch (err) {
        console.error(`  getCatalogItem failed for ${pair.asin}/${pair.marketplaceId}: ${(err as Error).message}`);
      }
      if (i < pairList.length - 1) await sleep(CATALOG_ITEM_DELAY_MS);
      if ((i + 1) % 25 === 0) console.log(`  ${i + 1}/${pairList.length} catalog details fetched`);
    }

    console.log('');
    console.log(`Enriching ${pairList.length} unique listing(s) with pricing (price/BSR/offer count)...`);
    // The batch call hits one region's endpoint host — split by region so a
    // UK request never gets sent to the NA host (or vice versa).
    const pairsByRegion = new Map<SpApiRegion, typeof pairList>();
    for (const pair of pairList) {
      const region = MARKETPLACE_REGION[pair.marketplaceId]!;
      if (!pairsByRegion.has(region)) pairsByRegion.set(region, []);
      pairsByRegion.get(region)!.push(pair);
    }
    for (const [region, pairsInRegion] of pairsByRegion) {
      console.log(`  region ${region}: ${pairsInRegion.length} listing(s)`);
      const pricingResults = await getItemOffersBatch({
        spClient: getClient(pairsInRegion[0]!.marketplaceId),
        requests: pairsInRegion,
        onBatch: (info) => console.log(`    pricing batch ${info.batch}/${info.totalBatches}`),
      });
      for (const p of pricingResults) pricingDetail.set(`${p.asin}|${p.marketplaceId}`, p);
    }
  }

  const header = [
    'phrase', 'marketplace_id', 'asin', 'dp_url', 'brand', 'title',
    'top_rank', 'top_rank_category', 'item_dimensions', 'image_url',
    'buy_box_price', 'buy_box_currency', 'lowest_new_price', 'lowest_new_currency',
    'total_offer_count', 'bsr_rank', 'bsr_category',
  ].join(',');

  const csvLines = rows.map((r) => {
    const key = `${r.asin}|${r.marketplaceId}`;
    const cat = catalogDetail.get(key);
    const price = pricingDetail.get(key);
    return [
      r.phrase, r.marketplaceId, r.asin, r.dpUrl,
      cat?.brand ?? r.brand, cat?.title ?? r.title,
      cat?.topRank ?? r.topRank ?? '', cat?.topRankCategory ?? r.topRankCategory ?? '',
      cat?.itemDimensions ?? '', cat?.imageUrl ?? '',
      price?.buyBoxPrice ?? '', price?.buyBoxCurrency ?? '',
      price?.lowestNewPrice ?? '', price?.lowestNewCurrency ?? '',
      price?.totalOfferCount ?? '', price?.bsrRank ?? '', price?.bsrCategory ?? '',
    ].map((v) => csvEscape(String(v))).join(',');
  });
  const outPath = `catalog-scan-${Date.now()}.csv`;
  writeFileSync(outPath, [header, ...csvLines].join('\n'), 'utf8');
  console.log('');
  console.log(`Wrote ${rows.length} rows (${pairList.length} unique listings enriched) to ${outPath}`);

  // Attribute dump kept separate — free-form per product type, too wide/messy for the main CSV.
  if (values.enrich && catalogDetail.size > 0) {
    const attrRows = Array.from(catalogDetail.entries())
      .filter(([, d]) => d.attributesRaw)
      .map(([key, d]) => `${key}\t${d.attributesRaw}`);
    if (attrRows.length > 0) {
      const attrPath = `catalog-scan-attributes-${Date.now()}.tsv`;
      writeFileSync(attrPath, attrRows.join('\n'), 'utf8');
      console.log(`Wrote ${attrRows.length} raw attribute blob(s) to ${attrPath}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
