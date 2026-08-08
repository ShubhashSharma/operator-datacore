// ============================================================================
// FBA inbound shipments via SP-API Fulfillment Inbound
//
// Endpoints (all read-only):
//   GET /fba/inbound/v0/shipments                     (getShipments, v0)
//   GET /fba/inbound/v0/shipments/{id}/items          (getShipmentItems, v0)
//   GET /inbound/fba/2024-03-20/inboundPlans          (listInboundPlans)
//   GET /inbound/fba/2024-03-20/inboundPlans/{id}     (getInboundPlan)
//   GET /inbound/fba/2024-03-20/inboundPlans/{id}/shipments/{sid} (getShipment)
//
// Why v0 is the spine and 2024-03-20 only the date enrichment (probed against
// the live account on 2026-08-08):
//
//   * v0 getShipments is the only call that returns the whole account's
//     shipments for a region in one sweep, with the ShipmentStatus vocabulary
//     the planner needs (WORKING .. CHECKED_IN vs CLOSED / CANCELLED).
//   * v0 getShipmentItems is the only call that returns QuantityReceived
//     alongside QuantityShipped. The 2024-03-20 item model has no received
//     quantity at all, so open supply (shipped minus received) cannot be
//     computed from it. Verified: shipment FBA15LXXJP0H had 56 shipped /
//     48 received on one SKU and the FBA inventory snapshot showed exactly 8
//     units still inbound for that SKU.
//   * The 2024-03-20 shipment LIST endpoint
//     (/inboundPlans/{id}/shipments) returns 403 Unauthorized on every plan
//     this account has, because the plans were created in Seller Central
//     rather than by this application. The single-shipment GET does work, so
//     it is usable as an enrichment pass but not as the spine.
//   * v0 getTransportDetails is retired: it answers 400 "This API is
//     deprecated". So the delivery window has to come from 2024-03-20.
//
// Pacing: each v0 status is queried on its own call. Mixing several statuses
// into one ShipmentStatusList was observed returning an empty ShipmentData
// with no error, which would look exactly like "nothing inbound". One status
// per call is unambiguous and the quota (2 req/s, burst 30) affords it.
// ============================================================================

import type { Client as PgClient } from 'pg';
import type { SpApiClient } from './client.js';
import type { SpApiRegion } from './endpoints.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Pace between calls. getShipments / getShipmentItems allow 2 req/s. */
const INTER_CALL_DELAY_MS = 600;

/** Pace for the 2024-03-20 calls, whose burst allowance is much smaller. */
const INTER_PLAN_CALL_DELAY_MS = 900;

/** Safety rail so a pathological account cannot loop forever on nextToken. */
const MAX_PAGES_PER_QUERY = 200;

// ---------------------------------------------------------------------------
// Status vocabulary
// ---------------------------------------------------------------------------

/**
 * Shipment statuses that still represent units committed to Amazon but not yet
 * sellable. These are the statuses the committed-supply view counts.
 *
 * READY_TO_SHIP and RECEIVING are here on top of the five named in the spec
 * because the FBA inventory snapshot counts both as inbound
 * (afn_inbound_working_quantity covers WORKING plus READY_TO_SHIP,
 * afn_inbound_receiving_quantity covers RECEIVING). Leaving them out would
 * put this view permanently below afn_inbound_total: on 2026-08-08 every open
 * EU shipment was RECEIVING, so the EU number would have been zero.
 */
export const OPEN_SHIPMENT_STATUSES = [
  'WORKING',
  'READY_TO_SHIP',
  'SHIPPED',
  'IN_TRANSIT',
  'DELIVERED',
  'CHECKED_IN',
  'RECEIVING',
] as const;

/** Statuses that end a shipment. Units here are either sellable or gone. */
export const TERMINAL_SHIPMENT_STATUSES = ['CLOSED', 'CANCELLED', 'DELETED', 'ERROR'] as const;

export type OpenShipmentStatus = (typeof OPEN_SHIPMENT_STATUSES)[number];

const OPEN_STATUS_SET: ReadonlySet<string> = new Set<string>(OPEN_SHIPMENT_STATUSES);

/** True when a shipment status still represents units on their way in. */
export function isOpenShipmentStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  return OPEN_STATUS_SET.has(status.trim().toUpperCase());
}

/**
 * Units still owed by a shipment. Floored at zero because Amazon occasionally
 * receives more than was declared (miscount at the fulfilment centre), and a
 * negative would quietly cancel out another shipment's real open units.
 */
export function openUnits(qtyShipped: number | null | undefined, qtyReceived: number | null | undefined): number {
  const shipped = qtyShipped ?? 0;
  const received = qtyReceived ?? 0;
  return Math.max(shipped - received, 0);
}

// ---------------------------------------------------------------------------
// Fulfilment centre to planner region
// ---------------------------------------------------------------------------

/** The planner's vocabulary. EU is one pooled region covering DE/FR/IT/ES. */
export type DestinationRegion = 'UK' | 'US' | 'EU';

/**
 * Fulfilment-centre code prefix to planner region. THE one place this mapping
 * lives; nothing else should infer a region from an FC code.
 *
 * Amazon FC codes are an IATA-style airport prefix plus a number (LBA4, CWL1,
 * PHX3). The prefix alone fixes the country, so the table is keyed on the
 * first three characters.
 *
 * Only the UK and EU-continental prefixes need to be exhaustive: the two
 * live in the same SP-API region (eu) and have to be told apart. The NA
 * region has no such ambiguity for this account, so US codes fall through to
 * the region default in fcToDestinationRegion rather than being listed here.
 */
export const FC_PREFIX_REGION: Readonly<Record<string, DestinationRegion>> = {
  // United Kingdom
  BHX: 'UK', BRS: 'UK', CBG: 'UK', CWL: 'UK', DON: 'UK', DSA: 'UK', DXE: 'UK',
  EDI: 'UK', EMA: 'UK', EUK: 'UK', GLA: 'UK', GLO: 'UK', HUL: 'UK', LBA: 'UK',
  LCY: 'UK', LPL: 'UK', LTN: 'UK', MAN: 'UK', MME: 'UK', NCL: 'UK', SOU: 'UK',
  STN: 'UK', TIL: 'UK', WBA: 'UK', XUK: 'UK',

  // Germany
  BER: 'EU', CGN: 'EU', DTM: 'EU', DUS: 'EU', ERF: 'EU', FRA: 'EU',
  HAM: 'EU', HAJ: 'EU', KSF: 'EU', LEJ: 'EU', MUC: 'EU', PAD: 'EU', RLG: 'EU',
  STR: 'EU', SCN: 'EU',
  // France
  BVA: 'EU', CDG: 'EU', ETZ: 'EU', LIL: 'EU', LYS: 'EU', MRS: 'EU', MLH: 'EU',
  ORY: 'EU', ORE: 'EU', NTE: 'EU', BOD: 'EU', TLS: 'EU',
  // Italy
  BLQ: 'EU', FCO: 'EU', MXP: 'EU', NAP: 'EU', TRN: 'EU', VCE: 'EU', PSR: 'EU',
  // Spain
  BCN: 'EU', MAD: 'EU', SVQ: 'EU', VLC: 'EU', ZAZ: 'EU', AGP: 'EU',
  // Netherlands, Belgium, Poland, Czechia, Sweden: all part of the EU pool
  EDE: 'EU', RTM: 'EU', AMS: 'EU', BRU: 'EU', LGG: 'EU', ANR: 'EU',
  KTW: 'EU', POZ: 'EU', SZZ: 'EU', WMI: 'EU', GDN: 'EU', WRO: 'EU',
  PRG: 'EU', BTS: 'EU', ARN: 'EU', NYO: 'EU',
};

/**
 * Resolve a fulfilment-centre code to the planner's region.
 *
 * The SP-API region the shipment was read from is the fallback: NA traffic for
 * this account is US-only, so an unrecognised NA code is safely US. An
 * unrecognised EU-region code returns null rather than guessing, because
 * guessing wrong there means putting UK stock in the EU pool (or the reverse)
 * and the planner would order against phantom cover. Callers should log the
 * unmapped code and add it to FC_PREFIX_REGION.
 */
export function fcToDestinationRegion(
  fcCode: string | null | undefined,
  spApiRegion: SpApiRegion,
): DestinationRegion | null {
  const prefix = (fcCode ?? '').trim().toUpperCase().slice(0, 3);
  const mapped = prefix ? FC_PREFIX_REGION[prefix] : undefined;
  if (mapped) return mapped;
  if (spApiRegion === 'na') return 'US';
  return null;
}

// ---------------------------------------------------------------------------
// v0 response shapes (only the fields used here)
// ---------------------------------------------------------------------------

interface V0ShipmentInfo {
  ShipmentId?: string;
  ShipmentName?: string;
  DestinationFulfillmentCenterId?: string;
  ShipmentStatus?: string;
  ConfirmedNeedByDate?: string;
}

interface V0ShipmentsBody {
  payload?: { ShipmentData?: V0ShipmentInfo[]; NextToken?: string };
}

interface V0ItemInfo {
  ShipmentId?: string;
  SellerSKU?: string;
  FulfillmentNetworkSKU?: string;
  QuantityShipped?: number;
  QuantityReceived?: number;
}

interface V0ItemsBody {
  payload?: { ItemData?: V0ItemInfo[]; NextToken?: string };
}

// ---------------------------------------------------------------------------
// v2024-03-20 response shapes (only the fields used here)
// ---------------------------------------------------------------------------

interface PlanSummary {
  inboundPlanId?: string;
  createdAt?: string;
  lastUpdatedAt?: string;
  status?: string;
}

interface ListPlansBody {
  inboundPlans?: PlanSummary[];
  pagination?: { nextToken?: string };
}

interface PlanShipmentRef {
  shipmentId?: string;
  status?: string;
}

interface GetPlanBody {
  inboundPlanId?: string;
  createdAt?: string;
  shipments?: PlanShipmentRef[];
}

interface GetShipmentBody {
  shipmentId?: string;
  shipmentConfirmationId?: string;
  selectedDeliveryWindow?: { startDate?: string; endDate?: string };
  dates?: { readyToShipWindow?: { start?: string; end?: string } };
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

export interface InboundShipmentRow {
  shipmentId: string;
  shipmentName: string | null;
  status: string;
  destinationFc: string | null;
  destinationRegion: DestinationRegion | null;
  /** Amazon''s ConfirmedNeedByDate when present, as an ISO date. */
  confirmedNeedByDate: string | null;
}

export interface InboundShipmentItemRow {
  shipmentId: string;
  sku: string;
  fnsku: string | null;
  qtyShipped: number;
  qtyReceived: number;
}

/** Dates recovered from the 2024-03-20 API, keyed by v0 shipment id. */
export interface ShipmentDates {
  createdDate: string | null;
  expectedArrival: string | null;
}

function isoDateOnly(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

/**
 * Every shipment currently in one of the open statuses, for one SP-API region.
 *
 * v0 getShipments is account-wide within a region: it returns the same list
 * whichever MarketplaceId is passed, so one marketplace id per region is
 * enough and passing several would only duplicate work.
 */
export async function fetchOpenShipments(
  spClient: SpApiClient,
  opts: {
    marketplaceId: string;
    spApiRegion: SpApiRegion;
    onStatus?: (status: string, count: number) => void;
    onUnmappedFc?: (fcCode: string, shipmentId: string) => void;
  },
): Promise<InboundShipmentRow[]> {
  const out: InboundShipmentRow[] = [];

  for (const status of OPEN_SHIPMENT_STATUSES) {
    let nextToken: string | undefined;
    let pages = 0;
    let countForStatus = 0;

    do {
      const query: Record<string, string | string[]> = nextToken
        ? { QueryType: 'NEXT_TOKEN', NextToken: nextToken, MarketplaceId: opts.marketplaceId }
        : { QueryType: 'SHIPMENT', MarketplaceId: opts.marketplaceId, ShipmentStatusList: [status] };

      const res = await spClient.request<V0ShipmentsBody>({
        method: 'GET',
        path: '/fba/inbound/v0/shipments',
        query,
      });

      const body = res.payload?.payload ?? {};
      for (const s of body.ShipmentData ?? []) {
        const shipmentId = s.ShipmentId;
        if (!shipmentId) continue;
        const fc = s.DestinationFulfillmentCenterId ?? null;
        const region = fcToDestinationRegion(fc, opts.spApiRegion);
        if (!region && fc) opts.onUnmappedFc?.(fc, shipmentId);
        out.push({
          shipmentId,
          shipmentName: s.ShipmentName ?? null,
          status: (s.ShipmentStatus ?? status).toUpperCase(),
          destinationFc: fc,
          destinationRegion: region,
          confirmedNeedByDate: isoDateOnly(s.ConfirmedNeedByDate),
        });
        countForStatus += 1;
      }

      nextToken = body.NextToken;
      pages += 1;
      if (nextToken) await sleep(INTER_CALL_DELAY_MS);
    } while (nextToken && pages < MAX_PAGES_PER_QUERY);

    opts.onStatus?.(status, countForStatus);
    await sleep(INTER_CALL_DELAY_MS);
  }

  // One shipment can legitimately come back under two statuses if it moves
  // between the per-status calls. Last write wins, which is the newer status.
  const deduped = new Map<string, InboundShipmentRow>();
  for (const row of out) deduped.set(row.shipmentId, row);
  return [...deduped.values()];
}

/**
 * Line items for one shipment.
 *
 * Two different paths are involved, and mixing them up is expensive. The first
 * page comes from the shipment-scoped
 * /fba/inbound/v0/shipments/{id}/items. Continuation pages come from the
 * account-wide /fba/inbound/v0/shipmentItems with QueryType=NEXT_TOKEN.
 * Feeding the token back to the shipment-scoped path does not fail: it
 * silently returns page one again, forever, and the same units get counted
 * once per page. That mistake produced 12,800 open units against a real 8
 * during development, so the token deliberately goes to the other path and
 * items are keyed by SKU with the newest read winning rather than summed.
 *
 * The shipment-scoped call also hands back a NextToken when there is nothing
 * more to fetch, so an empty continuation page ends the loop.
 */
export async function fetchShipmentItems(
  spClient: SpApiClient,
  opts: { marketplaceId: string; shipmentId: string },
): Promise<InboundShipmentItemRow[]> {
  const bySku = new Map<string, InboundShipmentItemRow>();
  let nextToken: string | undefined;
  let pages = 0;

  do {
    const res = await spClient.request<V0ItemsBody>(
      nextToken
        ? {
            method: 'GET',
            path: '/fba/inbound/v0/shipmentItems',
            query: { QueryType: 'NEXT_TOKEN', NextToken: nextToken, MarketplaceId: opts.marketplaceId },
          }
        : {
            method: 'GET',
            path: `/fba/inbound/v0/shipments/${encodeURIComponent(opts.shipmentId)}/items`,
            query: { MarketplaceId: opts.marketplaceId },
          },
    );

    const body = res.payload?.payload ?? {};
    const data = body.ItemData ?? [];
    if (pages > 0 && data.length === 0) break;

    for (const item of data) {
      const sku = item.SellerSKU;
      if (!sku) continue;
      // The account-wide continuation can carry other shipments' lines.
      if (item.ShipmentId && item.ShipmentId !== opts.shipmentId) continue;
      bySku.set(sku, {
        shipmentId: opts.shipmentId,
        sku,
        fnsku: item.FulfillmentNetworkSKU ?? null,
        qtyShipped: item.QuantityShipped ?? 0,
        qtyReceived: item.QuantityReceived ?? 0,
      });
    }

    nextToken = body.NextToken;
    pages += 1;
    if (nextToken) await sleep(INTER_CALL_DELAY_MS);
  } while (nextToken && pages < MAX_PAGES_PER_QUERY);

  return [...bySku.values()];
}

/**
 * Recover created dates and delivery windows from the 2024-03-20 API for a set
 * of v0 shipment ids.
 *
 * Walks inbound plans newest-first, reads each plan''s shipment references,
 * and fetches the ones that are not finished. getShipment returns
 * shipmentConfirmationId, which is the same string as the v0 ShipmentId, so
 * that is the join key back to the spine.
 *
 * The plan list has to be asked for a status: called without one it answers
 * with drafts only, and confirmed shipments live under SHIPPED. Within a
 * status the list comes back newest lastUpdatedAt first, so a page where every
 * plan predates the lookback ends that status.
 *
 * Stops as soon as every wanted id is found or maxPlans is reached, so the
 * cost stays bounded no matter how much history the account has.
 */
export async function fetchShipmentDates(
  spClient: SpApiClient,
  opts: {
    wantedShipmentIds: ReadonlySet<string>;
    lookbackDays: number;
    maxPlans: number;
    onProgress?: (info: { plansRead: number; matched: number }) => void;
  },
): Promise<Map<string, ShipmentDates>> {
  const found = new Map<string, ShipmentDates>();
  if (opts.wantedShipmentIds.size === 0) return found;

  const cutoff = Date.now() - opts.lookbackDays * 86_400_000;
  let plansRead = 0;

  // SHIPPED first: that is where confirmed shipments are. ACTIVE afterwards
  // picks up a plan whose shipment is booked but whose plan is still open.
  for (const planStatus of ['SHIPPED', 'ACTIVE']) {
    let nextToken: string | undefined;

    while (plansRead < opts.maxPlans) {
      const query: Record<string, string> = { pageSize: '30', status: planStatus };
      if (nextToken) query.paginationToken = nextToken;

      const res = await spClient.request<ListPlansBody>({
        method: 'GET',
        path: '/inbound/fba/2024-03-20/inboundPlans',
        query,
      });
      const plans = res.payload?.inboundPlans ?? [];
      if (plans.length === 0) break;

      let anyRecent = false;

      for (const plan of plans) {
        const planId = plan.inboundPlanId;
        if (!planId) continue;
        const touched = Date.parse(plan.lastUpdatedAt ?? plan.createdAt ?? '');
        if (Number.isFinite(touched) && touched < cutoff) continue;
        anyRecent = true;

        plansRead += 1;
        if (plansRead > opts.maxPlans) break;
        await sleep(INTER_PLAN_CALL_DELAY_MS);

        let planBody: GetPlanBody;
        try {
          const planRes = await spClient.request<GetPlanBody>({
            method: 'GET',
            path: `/inbound/fba/2024-03-20/inboundPlans/${encodeURIComponent(planId)}`,
          });
          planBody = planRes.payload ?? {};
        } catch {
          // A plan this application cannot read is not worth failing the run
          // over; the shipment simply keeps a null expected_arrival.
          continue;
        }

        const planCreated = isoDateOnly(planBody.createdAt ?? plan.createdAt);

        for (const ref of planBody.shipments ?? []) {
          if (!ref.shipmentId) continue;
          await sleep(INTER_PLAN_CALL_DELAY_MS);

          try {
            const shipRes = await spClient.request<GetShipmentBody>({
              method: 'GET',
              path: `/inbound/fba/2024-03-20/inboundPlans/${encodeURIComponent(planId)}/shipments/${encodeURIComponent(ref.shipmentId)}`,
            });
            const ship = shipRes.payload ?? {};
            const confirmationId = ship.shipmentConfirmationId;
            if (!confirmationId || !opts.wantedShipmentIds.has(confirmationId)) continue;

            found.set(confirmationId, {
              createdDate: planCreated,
              expectedArrival:
                isoDateOnly(ship.selectedDeliveryWindow?.endDate) ??
                isoDateOnly(ship.dates?.readyToShipWindow?.end),
            });
          } catch {
            continue;
          }
        }

        opts.onProgress?.({ plansRead, matched: found.size });
        if (found.size >= opts.wantedShipmentIds.size) return found;
      }

      // A whole page older than the lookback means the rest of this status is
      // older still.
      if (!anyRecent) break;

      nextToken = res.payload?.pagination?.nextToken;
      if (!nextToken) break;
      await sleep(INTER_PLAN_CALL_DELAY_MS);
    }
  }

  return found;
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

export interface IngestOptions {
  spClient: SpApiClient;
  pg: PgClient;
  marketplaceId: string;
  spApiRegion: SpApiRegion;
  /** Skip the 2024-03-20 enrichment pass entirely. */
  skipDates?: boolean;
  etaLookbackDays: number;
  etaMaxPlans: number;
  log?: (line: string) => void;
}

export interface IngestResult {
  spApiRegion: SpApiRegion;
  shipments: number;
  items: number;
  openUnitsTotal: number;
  unitsByRegion: Record<string, number>;
  datesMatched: number;
  unmappedFcCodes: string[];
  reconciledShipments: number;
}

/**
 * Pull every open inbound shipment for one SP-API region, plus its items, and
 * upsert both tables. Also re-checks shipments the lake still holds as open
 * that Amazon no longer returns, so a shipment that closed between runs stops
 * counting as committed supply instead of being frozen open forever.
 */
export async function ingestInboundShipments(opts: IngestOptions): Promise<IngestResult> {
  const log = opts.log ?? (() => {});
  const unmapped = new Set<string>();

  const shipments = await fetchOpenShipments(opts.spClient, {
    marketplaceId: opts.marketplaceId,
    spApiRegion: opts.spApiRegion,
    onStatus: (status, count) => log(`  ${status.padEnd(14)} ${count} shipment(s)`),
    onUnmappedFc: (fc, shipmentId) => {
      if (!unmapped.has(fc)) log(`  WARNING unmapped fulfilment centre "${fc}" (shipment ${shipmentId}). Add it to FC_PREFIX_REGION`);
      unmapped.add(fc);
    },
  });

  // Dates come from the newer API; a miss just leaves the columns null.
  let dates = new Map<string, ShipmentDates>();
  if (!opts.skipDates && shipments.length > 0) {
    log(`  recovering created dates and delivery windows for ${shipments.length} shipment(s)...`);
    dates = await fetchShipmentDates(opts.spClient, {
      wantedShipmentIds: new Set(shipments.map((s) => s.shipmentId)),
      lookbackDays: opts.etaLookbackDays,
      maxPlans: opts.etaMaxPlans,
    });
    log(`  matched dates for ${dates.size} of ${shipments.length} shipment(s)`);
  }

  let itemCount = 0;
  let openTotal = 0;
  const unitsByRegion: Record<string, number> = {};

  for (const shipment of shipments) {
    const d = dates.get(shipment.shipmentId);
    await opts.pg.query(
      `INSERT INTO brain.fba_inbound_shipments (
         shipment_id, destination_region, destination_fc, sp_api_region,
         status, shipment_name, created_date, expected_arrival,
         last_updated, ingested_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())
       ON CONFLICT (shipment_id) DO UPDATE SET
         destination_region = EXCLUDED.destination_region,
         destination_fc     = EXCLUDED.destination_fc,
         sp_api_region      = EXCLUDED.sp_api_region,
         status             = EXCLUDED.status,
         shipment_name      = EXCLUDED.shipment_name,
         created_date       = COALESCE(brain.fba_inbound_shipments.created_date, EXCLUDED.created_date),
         expected_arrival   = COALESCE(EXCLUDED.expected_arrival, brain.fba_inbound_shipments.expected_arrival),
         last_updated       = NOW(),
         ingested_at        = NOW()`,
      [
        shipment.shipmentId,
        shipment.destinationRegion,
        shipment.destinationFc,
        opts.spApiRegion,
        shipment.status,
        shipment.shipmentName,
        d?.createdDate ?? null,
        d?.expectedArrival ?? shipment.confirmedNeedByDate,
      ],
    );

    const items = await fetchShipmentItems(opts.spClient, {
      marketplaceId: opts.marketplaceId,
      shipmentId: shipment.shipmentId,
    });

    for (const item of items) {
      await opts.pg.query(
        `INSERT INTO brain.fba_inbound_shipment_items (
           shipment_id, sku, fnsku, qty_shipped, qty_received, ingested_at
         ) VALUES ($1, $2, $3, $4, $5, NOW())
         ON CONFLICT (shipment_id, sku) DO UPDATE SET
           fnsku        = EXCLUDED.fnsku,
           qty_shipped  = EXCLUDED.qty_shipped,
           qty_received = EXCLUDED.qty_received,
           ingested_at  = NOW()`,
        [item.shipmentId, item.sku, item.fnsku, item.qtyShipped, item.qtyReceived],
      );
      itemCount += 1;
      const open = openUnits(item.qtyShipped, item.qtyReceived);
      openTotal += open;
      const key = shipment.destinationRegion ?? 'UNMAPPED';
      unitsByRegion[key] = (unitsByRegion[key] ?? 0) + open;
    }

    await sleep(INTER_CALL_DELAY_MS);
  }

  const reconciledShipments = await closeDepartedShipments(opts, shipments.map((s) => s.shipmentId));

  return {
    spApiRegion: opts.spApiRegion,
    shipments: shipments.length,
    items: itemCount,
    openUnitsTotal: openTotal,
    unitsByRegion,
    datesMatched: dates.size,
    unmappedFcCodes: [...unmapped].sort(),
    reconciledShipments,
  };
}

/**
 * Shipments the lake still records as open, for this SP-API region, that
 * Amazon did not return in any open status this run. Ask Amazon directly what
 * became of them (ShipmentIdList takes up to 50 per call) and write back the
 * real status. Without this, a shipment that closes between runs would keep
 * inflating committed supply and the planner would under-order.
 */
async function closeDepartedShipments(opts: IngestOptions, seenIds: string[]): Promise<number> {
  const { rows } = await opts.pg.query<{ shipment_id: string }>(
    `SELECT shipment_id
       FROM brain.fba_inbound_shipments
      WHERE sp_api_region = $1
        AND status = ANY($2::text[])
        AND NOT (shipment_id = ANY($3::text[]))`,
    [opts.spApiRegion, [...OPEN_SHIPMENT_STATUSES], seenIds],
  );
  if (rows.length === 0) return 0;

  const log = opts.log ?? (() => {});
  log(`  re-checking ${rows.length} shipment(s) the lake still holds open but Amazon no longer lists`);

  let updated = 0;
  for (let i = 0; i < rows.length; i += 50) {
    const batch = rows.slice(i, i + 50).map((r) => r.shipment_id);
    const res = await opts.spClient.request<V0ShipmentsBody>({
      method: 'GET',
      path: '/fba/inbound/v0/shipments',
      query: { QueryType: 'SHIPMENT', MarketplaceId: opts.marketplaceId, ShipmentIdList: batch },
    });
    const returned = new Map<string, string>();
    for (const s of res.payload?.payload?.ShipmentData ?? []) {
      if (s.ShipmentId && s.ShipmentStatus) returned.set(s.ShipmentId, s.ShipmentStatus.toUpperCase());
    }
    for (const shipmentId of batch) {
      // A shipment Amazon will not describe at all is treated as CLOSED: it
      // is certainly not still inbound, and leaving it open is the failure
      // mode that matters.
      const status = returned.get(shipmentId) ?? 'CLOSED';
      await opts.pg.query(
        `UPDATE brain.fba_inbound_shipments
            SET status = $2, last_updated = NOW(), ingested_at = NOW()
          WHERE shipment_id = $1`,
        [shipmentId, status],
      );
      updated += 1;
    }
    await sleep(INTER_CALL_DELAY_MS);
  }
  return updated;
}
