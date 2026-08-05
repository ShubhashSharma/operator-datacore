// ============================================================================
// settlement-freshness.ts
// Per-marketplace settlement recency guard for the daily-sync dead-man's-switch.
//
// Why this exists: meta.sync_freshness tracks each sync OBJECT's last successful
// RUN, not per-marketplace data recency. On 2026-06-30 Amazon tightened region
// enforcement so the EU settlement call stopped returning US/CA/MX; the EU
// settlement sync_run kept succeeding, so the object-level check stayed green
// while US settlements silently froze at the 2026-06-14 cycle for ~7 weeks.
// This check watches the DATA per marketplace and self-calibrates to each
// marketplace's own cadence, so it fires when one region goes dark even though
// the pipeline as a whole is running.
// ============================================================================

import { MARKETPLACE_ALIASES } from './marketplaces.js';

const DAY_MS = 86_400_000;

/** id -> canonical short code (US, UK, CA, ...), ignoring alias duplicates (GB). */
export const MARKETPLACE_ID_TO_CODE: Record<string, string> = (() => {
  const out: Record<string, string> = {};
  for (const [code, id] of Object.entries(MARKETPLACE_ALIASES)) {
    // First writer wins; the canonical codes are listed before their aliases
    // (UK before GB) in MARKETPLACE_ALIASES.
    if (!(id in out)) out[id] = code;
  }
  return out;
})();

export function marketplaceCode(id: string): string {
  return MARKETPLACE_ID_TO_CODE[id] ?? id;
}

export interface SettlementMarketplaceRow {
  marketplaceId: string;
  latestEndMs: number | null; // max(settlement_end_date)
  priorEndMs: number | null;  // 2nd-most-recent settlement_end_date
  count: number;              // total settlements for this marketplace
}

export interface SettlementStaleVerdict {
  marketplaceId: string;
  code: string;
  daysSinceLatest: number;
  priorGapDays: number;
  thresholdDays: number;
}

/**
 * Decide whether a marketplace's settlement feed has gone stale.
 *
 * Self-calibrating and false-positive-averse:
 *  - Needs >= 3 settlements and a prior settlement to establish a cadence
 *    (a marketplace with one-off/sporadic settlements is never alerted).
 *  - Only monitors marketplaces that were on a regular cadence (the gap
 *    between the last two settlements is <= 35 days). Amazon settles roughly
 *    every 14 days, so a healthy feed sits well inside this.
 *  - Flags stale when the newest settlement is overdue by more than 2x that
 *    cadence, floored at 28 days (two ~14-day cycles) so a single late/missed
 *    Amazon settlement never trips it.
 *
 * Returns null when the marketplace is not monitored or is fresh.
 */
export function settlementMarketplaceStale(
  row: SettlementMarketplaceRow,
  nowMs: number,
): SettlementStaleVerdict | null {
  if (row.count < 3 || row.latestEndMs === null || row.priorEndMs === null) return null;

  const priorGapDays = (row.latestEndMs - row.priorEndMs) / DAY_MS;
  if (priorGapDays <= 0 || priorGapDays > 35) return null; // not a regular cadence

  const thresholdDays = Math.max(28, priorGapDays * 2);
  const daysSinceLatest = (nowMs - row.latestEndMs) / DAY_MS;
  if (daysSinceLatest <= thresholdDays) return null;

  return {
    marketplaceId: row.marketplaceId,
    code: marketplaceCode(row.marketplaceId),
    daysSinceLatest: Math.round(daysSinceLatest * 10) / 10,
    priorGapDays: Math.round(priorGapDays * 10) / 10,
    thresholdDays: Math.round(thresholdDays * 10) / 10,
  };
}
