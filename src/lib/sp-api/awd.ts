// ============================================================================
// Amazon Warehousing and Distribution (AWD) inventory via SP-API listInventory
//
// Endpoint: GET /awd/2024-05-09/inventory
// Source:   AWD API (live JSON), NOT GET_FBA_AWD_INVENTORY_REPORT
//
// Why the API rather than the report the brain.awd_inventory_snapshot comment
// names: listInventory sits on its own rate-limit bucket, away from the
// createReport quota the daily Sales and Traffic pulls already squeeze, and it
// answers immediately with no report-polling round-trip. The response maps
// onto the existing table columns without loss.
//
// What the API does NOT give you, and therefore what the lake cannot hold:
//   - asin, fnsku, product name. listInventory keys on seller SKU only. The
//     caller resolves asin and product name from the FBA inventory snapshot.
//   - an unsellable / damaged quantity. AWD has no such bucket in this API.
//   - AWD to FBA AUTO-REPLENISHMENT STATE. Checked against the v2024-05-09
//     reference on 2026-08-08: no operation in the AWD API exposes whether
//     auto-replenishment is on or off, or at what threshold. The nearest thing
//     is inventoryDetails.replenishmentQuantity, which is units already in
//     transit from AWD to FBA, not a setting. It is surfaced by the caller as
//     a reported figure rather than written to an invented column.
// ============================================================================

import type { SpApiClient } from './client.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** listInventory allows 1 to 200 results per page. Take the largest page. */
const MAX_RESULTS_PER_PAGE = 200;

/**
 * Pace between successful pages. listInventory is documented at ~2 req/s with
 * a small burst; 600ms keeps us near 1.6 req/s with headroom for the client's
 * own retry logic.
 */
const INTER_PAGE_DELAY_MS = 600;

export interface AwdInventoryDetails {
  /** Units in AWD that can be sent to a downstream channel such as FBA. */
  availableDistributableQuantity?: number;
  /** Units in AWD already committed to a downstream order. */
  reservedDistributableQuantity?: number;
  /** Units already in transit from AWD to FBA. Not a setting, a quantity. */
  replenishmentQuantity?: number;
}

export interface AwdExpirationDetails {
  expiration?: string;
  onhandQuantity?: number;
}

export interface AwdInventorySummary {
  /** Seller (merchant) SKU. The only identifier listInventory returns. */
  sku: string;
  /** Total units physically in AWD distribution centres. */
  totalOnhandQuantity?: number;
  /** Total units in transit from the seller into AWD. */
  totalInboundQuantity?: number;
  /** Present only when details=SHOW. */
  inventoryDetails?: AwdInventoryDetails;
  /** Present only when details=SHOW. */
  expirationDetails?: AwdExpirationDetails[];
}

interface AwdInventoryListing {
  inventory?: AwdInventorySummary[];
  nextToken?: string;
}

export interface ListAwdInventoryOptions {
  spClient: SpApiClient;
  /** Optional single-SKU filter. Mostly for spot checks. */
  sku?: string;
  onPage?: (info: { page: number; rowsFetched: number; cumulative: number }) => void;
}

export interface ListAwdInventoryResult {
  summaries: AwdInventorySummary[];
  pages: number;
}

/**
 * Pull every AWD inventory summary, paginating through nextToken with
 * details=SHOW so the distributable / reserved / replenishment breakdown comes
 * back. Read-only.
 *
 * AWD is a North America programme, so the caller must build its SpApiClient
 * against the na endpoint.
 */
export async function listAwdInventory(
  opts: ListAwdInventoryOptions,
): Promise<ListAwdInventoryResult> {
  const summaries: AwdInventorySummary[] = [];
  let nextToken: string | undefined = undefined;
  let page = 0;

  do {
    page += 1;
    const query: Record<string, string | number> = {
      details: 'SHOW',
      maxResults: MAX_RESULTS_PER_PAGE,
      sortOrder: 'ASCENDING',
    };
    if (opts.sku) query.sku = opts.sku;
    if (nextToken) query.nextToken = nextToken;

    const res = await opts.spClient.request<AwdInventoryListing>({
      method: 'GET',
      path: '/awd/2024-05-09/inventory',
      query,
    });

    const batch = res.payload?.inventory ?? [];
    for (const s of batch) {
      if (!s.sku) continue;
      summaries.push(s);
    }

    opts.onPage?.({ page, rowsFetched: batch.length, cumulative: summaries.length });

    nextToken = res.payload?.nextToken;
    if (nextToken) await sleep(INTER_PAGE_DELAY_MS);
  } while (nextToken);

  return { summaries, pages: page };
}

/** The shape brain.awd_inventory_snapshot stores, before identity resolution. */
export interface AwdSnapshotRow {
  sku: string;
  available_quantity: number;
  reserved_quantity: number;
  inbound_quantity: number;
  /** AWD exposes no unsellable bucket. Always 0. Kept for column parity. */
  unsellable_quantity: number;
  /** Units already moving AWD to FBA. No column holds it; reported only. */
  replenishment_quantity: number;
}

/** Map one API summary onto the lake's column set. Pure. */
export function toSnapshotRow(s: AwdInventorySummary): AwdSnapshotRow {
  const d = s.inventoryDetails ?? {};
  return {
    sku: s.sku,
    available_quantity: d.availableDistributableQuantity ?? 0,
    reserved_quantity: d.reservedDistributableQuantity ?? 0,
    inbound_quantity: s.totalInboundQuantity ?? 0,
    unsellable_quantity: 0,
    replenishment_quantity: d.replenishmentQuantity ?? 0,
  };
}
