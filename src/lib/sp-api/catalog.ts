// ============================================================================
// Amazon Catalog Items search via SP-API searchCatalogItems
//
// Endpoint: GET /catalog/2022-04-01/items
//
// Unlike Search Query Performance (brain.search_query_performance), which is
// scoped to ASINs we already sell, this endpoint searches Amazon's whole
// catalog by keyword. It answers "does this product category already exist,
// and how crowded/ranked is it" for a candidate idea we don't have a listing
// for yet — the missing half of new-product market research flagged in
// competitor-scan's V2/V3 roadmap.
//
// No price or review-count field: Catalog Items only returns identity
// (title/brand/images) and salesRanks (BSR). Price needs a separate Product
// Pricing API call; review count/rating aren't exposed via SP-API at all.
// ============================================================================

import type { SpApiClient } from './client.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** searchCatalogItems rate limit is 2 req/s + burst 2 — pace pages well under it. */
const INTER_PAGE_DELAY_MS = 600;

interface CatalogItemSummary {
  marketplaceId?: string;
  brand?: string;
  itemName?: string;
  websiteDisplayGroup?: string;
}

interface ClassificationRank {
  title?: string;
  rank?: number;
}

interface CatalogItemSalesRank {
  marketplaceId?: string;
  classificationRanks?: ClassificationRank[];
  displayGroupRanks?: ClassificationRank[];
}

interface CatalogItem {
  asin: string;
  summaries?: CatalogItemSummary[];
  salesRanks?: CatalogItemSalesRank[];
}

interface SearchCatalogItemsBody {
  numberOfResults?: number;
  items?: CatalogItem[];
  pagination?: { nextToken?: string };
}

export interface CatalogSearchResult {
  asin: string;
  title: string;
  brand: string;
  topRank: number | null;
  topRankCategory: string | null;
  dpUrl: string;
}

interface CatalogItemDimensions {
  marketplaceId?: string;
  item?: {
    height?: { value?: number; unit?: string };
    length?: { value?: number; unit?: string };
    width?: { value?: number; unit?: string };
    weight?: { value?: number; unit?: string };
  };
}

interface GetCatalogItemBody {
  asin: string;
  summaries?: CatalogItemSummary[];
  salesRanks?: CatalogItemSalesRank[];
  dimensions?: CatalogItemDimensions[];
  attributes?: Record<string, unknown>;
  images?: Array<{ marketplaceId?: string; images?: Array<{ link?: string; variant?: string }> }>;
}

export interface CatalogItemDetail {
  asin: string;
  title: string;
  brand: string;
  topRank: number | null;
  topRankCategory: string | null;
  itemDimensions: string | null;
  imageUrl: string | null;
  /** Raw attributes JSON, truncated — free-form per product type, kept for manual gap review. */
  attributesRaw: string | null;
}

export interface GetCatalogItemOptions {
  spClient: SpApiClient;
  marketplaceId: string;
  asin: string;
}

/**
 * Fetch full catalog detail for one known ASIN (brand, dimensions, images,
 * attributes) — richer than searchCatalogItems, which only returns identity
 * fields. Used to enrich search results after the initial keyword sweep.
 */
export async function getCatalogItem(opts: GetCatalogItemOptions): Promise<CatalogItemDetail> {
  const res = await opts.spClient.request<GetCatalogItemBody>({
    method: 'GET',
    path: `/catalog/2022-04-01/items/${opts.asin}`,
    query: {
      marketplaceIds: opts.marketplaceId,
      includedData: 'summaries,salesRanks,dimensions,attributes,images',
    },
  });

  const body = res.payload;
  const summary = body.summaries?.find((s) => s.marketplaceId === opts.marketplaceId) ?? body.summaries?.[0];
  const ranks = body.salesRanks?.find((r) => r.marketplaceId === opts.marketplaceId) ?? body.salesRanks?.[0];
  const allRanks = [...(ranks?.classificationRanks ?? []), ...(ranks?.displayGroupRanks ?? [])]
    .filter((r) => typeof r.rank === 'number');
  const best = allRanks.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity))[0];

  const dims = (body.dimensions?.find((d) => d.marketplaceId === opts.marketplaceId) ?? body.dimensions?.[0])?.item;
  const dimStr = dims
    ? [dims.length, dims.width, dims.height]
        .filter((d) => d?.value != null)
        .map((d) => `${d!.value}${d!.unit ?? ''}`)
        .join(' x ') || null
    : null;

  const image = (body.images?.find((i) => i.marketplaceId === opts.marketplaceId) ?? body.images?.[0])
    ?.images?.find((i) => i.variant === 'MAIN') ?? body.images?.[0]?.images?.[0];

  const attrsRaw = body.attributes ? JSON.stringify(body.attributes).slice(0, 4000) : null;

  return {
    asin: opts.asin,
    title: summary?.itemName ?? '(no title returned)',
    brand: summary?.brand ?? '(unknown)',
    topRank: best?.rank ?? null,
    topRankCategory: best?.title ?? null,
    itemDimensions: dimStr,
    imageUrl: image?.link ?? null,
    attributesRaw: attrsRaw,
  };
}

export interface SearchCatalogOptions {
  spClient: SpApiClient;
  marketplaceId: string;
  keywords: string;
  /** Amazon TLD for the dp_url, e.g. 'co.uk' | 'com'. Default 'com'. */
  tld?: string;
  maxPages?: number;
}

/**
 * Search the Amazon catalog by keyword phrase and return matching listings
 * with title, brand, and best (lowest-number) sales rank found across
 * returned classifications — a crowding/maturity signal for the phrase.
 *
 * Draft/read-only: makes no writes anywhere. Caller decides what to do with
 * the results (print, CSV, etc).
 */
export async function searchCatalogItems(opts: SearchCatalogOptions): Promise<CatalogSearchResult[]> {
  const tld = opts.tld ?? 'com';
  const maxPages = opts.maxPages ?? 3;
  const results: CatalogSearchResult[] = [];
  let pageToken: string | undefined;
  let page = 0;

  do {
    page += 1;
    const query: Record<string, string | string[]> = {
      keywords: opts.keywords,
      marketplaceIds: opts.marketplaceId,
      includedData: 'summaries,salesRanks',
      pageSize: '20',
    };
    if (pageToken) query.pageToken = pageToken;

    const res = await opts.spClient.request<SearchCatalogItemsBody>({
      method: 'GET',
      path: '/catalog/2022-04-01/items',
      query,
    });

    const items = res.payload?.items ?? [];
    for (const item of items) {
      const summary = item.summaries?.find((s) => s.marketplaceId === opts.marketplaceId) ?? item.summaries?.[0];
      const ranks = item.salesRanks?.find((r) => r.marketplaceId === opts.marketplaceId) ?? item.salesRanks?.[0];
      const allRanks = [...(ranks?.classificationRanks ?? []), ...(ranks?.displayGroupRanks ?? [])]
        .filter((r) => typeof r.rank === 'number');
      const best = allRanks.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity))[0];

      results.push({
        asin: item.asin,
        title: summary?.itemName ?? '(no title returned)',
        brand: summary?.brand ?? '(unknown)',
        topRank: best?.rank ?? null,
        topRankCategory: best?.title ?? null,
        dpUrl: `https://www.amazon.${tld}/dp/${item.asin}`,
      });
    }

    pageToken = res.payload?.pagination?.nextToken;
    if (pageToken && page < maxPages) await sleep(INTER_PAGE_DELAY_MS);
  } while (pageToken && page < maxPages);

  return results;
}
