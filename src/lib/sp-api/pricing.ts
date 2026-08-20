// ============================================================================
// Product Pricing v0 — getItemOffersBatch
//
// Endpoint: POST /batches/products/pricing/v0/itemOffers
// Spec:     https://github.com/amzn/selling-partner-api-models/blob/main/models/product-pricing-api-model/productPricingV0.json
//
// Returns current Buy Box / lowest-price / offer-count for ANY ASIN in the
// catalog, regardless of who sells it — the price/competition half of new-
// product market research (searchCatalogItems gives identity; this gives
// what it costs to compete). Summary.SalesRankings is also a usable BSR
// source, since searchCatalogItems does not populate salesRanks on search
// results (only getCatalogItem does).
//
// Batch limits per Amazon's model: max 20 requests per call, rate limit
// 0.1 req/s + burst 1 for the batch operation itself (not per item).
// ============================================================================

import type { SpApiClient } from './client.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const BATCH_SIZE = 20;
/** 0.1 req/s → one token every 10s; add headroom for the client's own retry logic. */
const INTER_BATCH_DELAY_MS = 11_000;

interface MoneyType {
  CurrencyCode?: string;
  Amount?: number;
}

interface SalesRankType {
  ProductCategoryId?: string;
  Rank?: number;
}

interface OfferPriceType {
  condition?: string;
  LandedPrice?: MoneyType;
  ListingPrice?: MoneyType;
}

interface OfferCountType {
  condition?: string;
  OfferCount?: number;
}

interface PricingSummary {
  TotalOfferCount?: number;
  NumberOfOffers?: OfferCountType[];
  LowestPrices?: OfferPriceType[];
  BuyBoxPrices?: OfferPriceType[];
  SalesRankings?: SalesRankType[];
}

interface GetOffersResult {
  marketplaceId?: string;
  ASIN?: string;
  status?: string;
  Summary?: PricingSummary;
}

interface ItemOffersResponseEntry {
  status?: { statusCode?: number };
  body?: { payload?: GetOffersResult };
  request?: { Asin?: string; MarketplaceId?: string };
}

interface GetItemOffersBatchResponseBody {
  responses?: ItemOffersResponseEntry[];
}

export interface PricingLookupRequest {
  asin: string;
  marketplaceId: string;
}

export interface PricingResult {
  asin: string;
  marketplaceId: string;
  status: string;
  totalOfferCount: number | null;
  buyBoxPrice: number | null;
  buyBoxCurrency: string | null;
  lowestNewPrice: number | null;
  lowestNewCurrency: string | null;
  bsrRank: number | null;
  bsrCategory: string | null;
}

export interface GetItemOffersBatchOptions {
  spClient: SpApiClient;
  requests: PricingLookupRequest[];
  onBatch?: (info: { batch: number; totalBatches: number }) => void;
}

/**
 * Fetch current offers/pricing for a set of (asin, marketplaceId) pairs via
 * the batch endpoint, 20 at a time. Read-only — never places or modifies an
 * offer.
 */
export async function getItemOffersBatch(opts: GetItemOffersBatchOptions): Promise<PricingResult[]> {
  const chunks: PricingLookupRequest[][] = [];
  for (let i = 0; i < opts.requests.length; i += BATCH_SIZE) {
    chunks.push(opts.requests.slice(i, i + BATCH_SIZE));
  }

  const results: PricingResult[] = [];

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    opts.onBatch?.({ batch: i + 1, totalBatches: chunks.length });

    const res = await opts.spClient.request<GetItemOffersBatchResponseBody>({
      method: 'POST',
      path: '/batches/products/pricing/v0/itemOffers',
      body: {
        requests: chunk.map((r) => ({
          uri: `/products/pricing/v0/items/${r.asin}/offers`,
          method: 'GET',
          MarketplaceId: r.marketplaceId,
          ItemCondition: 'New',
        })),
      },
    });

    for (const entry of res.payload?.responses ?? []) {
      const payload = entry.body?.payload;
      const asin = payload?.ASIN ?? entry.request?.Asin ?? '';
      const marketplaceId = payload?.marketplaceId ?? entry.request?.MarketplaceId ?? '';
      const summary = payload?.Summary;
      const buyBox = summary?.BuyBoxPrices?.[0]?.LandedPrice ?? summary?.BuyBoxPrices?.[0]?.ListingPrice;
      const lowestNew = summary?.LowestPrices?.find((p) => p.condition === 'New')
        ?? summary?.LowestPrices?.[0];
      const lowestNewPrice = lowestNew?.LandedPrice ?? lowestNew?.ListingPrice;
      const bestRank = [...(summary?.SalesRankings ?? [])].sort((a, b) => (a.Rank ?? Infinity) - (b.Rank ?? Infinity))[0];

      results.push({
        asin,
        marketplaceId,
        status: payload?.status ?? String(entry.status?.statusCode ?? 'unknown'),
        totalOfferCount: summary?.TotalOfferCount ?? null,
        buyBoxPrice: buyBox?.Amount ?? null,
        buyBoxCurrency: buyBox?.CurrencyCode ?? null,
        lowestNewPrice: lowestNewPrice?.Amount ?? null,
        lowestNewCurrency: lowestNewPrice?.CurrencyCode ?? null,
        bsrRank: bestRank?.Rank ?? null,
        bsrCategory: bestRank?.ProductCategoryId ?? null,
      });
    }

    if (i < chunks.length - 1) await sleep(INTER_BATCH_DELAY_MS);
  }

  return results;
}
