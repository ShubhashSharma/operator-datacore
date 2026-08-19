// ============================================================================
// markets.ts
// Single source of truth for the forecast market axis.
//
// The forecast is planned on four markets: uk, usa, de, eu_rest. That axis is
// NOT the same thing as an Amazon marketplace: 'eu_rest' pools France, Italy
// and Spain into one planning unit because RW does not forecast them
// separately, and 'de' is Germany alone.
//
// Marketplace IDs are derived from MARKETPLACE_ALIASES in marketplaces.ts
// rather than retyped here, so the two files cannot drift. marketplaces.ts is
// the file that matches Amazon's published IDs
// (https://developer-docs.amazon.com/sp-api/docs/marketplace-ids); anything
// that disagrees with it is wrong, not the other way round.
//
// Currency is per market and is the currency the market's revenue actually
// lands in. No FX happens here: conversion belongs in the analytics layer.
// ============================================================================

import { MARKETPLACE_ALIASES } from './marketplaces.js';

/** The four keys the forecast v2 model plans on. */
export type Market = 'uk' | 'usa' | 'de' | 'eu_rest';

export type Currency = 'GBP' | 'USD' | 'EUR';

export interface MarketDefinition {
  /** Every Amazon marketplace whose sales roll up into this market. */
  marketplaceIds: string[];
  currency: Currency;
  label: string;
}

/**
 * Look an Amazon short-code up in marketplaces.ts and fail loudly if it has
 * been renamed or removed. Deriving rather than retyping is the whole point of
 * this indirection, so a missing alias must break the build's first import,
 * not silently produce a market with no marketplaces in it.
 */
function marketplaceId(shortCode: string): string {
  const id = MARKETPLACE_ALIASES[shortCode];
  if (!id) {
    throw new Error(
      `markets.ts: no MARKETPLACE_ALIASES entry for "${shortCode}". ` +
      'src/lib/marketplaces.ts is the source of truth for marketplace IDs; ' +
      'restore the alias there rather than hard-coding an ID here.',
    );
  }
  return id;
}

export const MARKETS: Readonly<Record<Market, MarketDefinition>> = {
  uk: {
    marketplaceIds: [marketplaceId('UK')],
    currency: 'GBP',
    label: 'United Kingdom',
  },
  usa: {
    marketplaceIds: [marketplaceId('US')],
    currency: 'USD',
    label: 'United States',
  },
  de: {
    marketplaceIds: [marketplaceId('DE')],
    currency: 'EUR',
    label: 'Germany',
  },
  eu_rest: {
    // France, Italy, Spain. Planned as one pool because RW's buy decisions for
    // them are made together, and splitting them three ways would multiply the
    // forecast's error without changing a single purchase order.
    marketplaceIds: [marketplaceId('FR'), marketplaceId('IT'), marketplaceId('ES')],
    currency: 'EUR',
    label: 'Rest of EU (France, Italy, Spain)',
  },
};

/** The market keys in the order the planner and its reports present them. */
export const MARKET_KEYS: readonly Market[] = ['uk', 'usa', 'de', 'eu_rest'];

/**
 * Reverse index, built once at module load. Built rather than written out, so
 * an ID added to MARKETS is automatically resolvable. A marketplace claimed by
 * two markets would make the axis ambiguous (and would double-count that
 * marketplace's units), so it throws here rather than picking a winner.
 */
const MARKETPLACE_TO_MARKET: ReadonlyMap<string, Market> = (() => {
  const index = new Map<string, Market>();
  for (const key of MARKET_KEYS) {
    for (const id of MARKETS[key].marketplaceIds) {
      const claimed = index.get(id);
      if (claimed) {
        throw new Error(
          `markets.ts: marketplace ${id} is claimed by both "${claimed}" and "${key}". ` +
          'A marketplace belongs to exactly one market, or its units are counted twice.',
        );
      }
      index.set(id, key);
    }
  }
  return index;
})();

/**
 * Amazon marketplace ID to the forecast market it rolls up into.
 *
 * Returns null for any marketplace outside the forecast axis (NL, SE, PL, TR,
 * CA, MX, JP...). Callers must count and surface those rather than defaulting
 * them into a market: attributing Dutch units to Germany would quietly inflate
 * the German buy.
 */
export function marketForMarketplaceId(id: string | null | undefined): Market | null {
  if (!id) return null;
  return MARKETPLACE_TO_MARKET.get(id.trim()) ?? null;
}

/** The currency a market's revenue lands in. No FX conversion happens here. */
export function currencyForMarket(market: Market): Currency {
  return MARKETS[market].currency;
}

/** Narrowing guard for values arriving from a CSV, a flag, or the database. */
export function isMarket(value: unknown): value is Market {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(MARKETS, value);
}

// ----------------------------------------------------------------------------
// Legacy market keys still present in the lake.
// ----------------------------------------------------------------------------
/**
 * brain.demand_forecast holds rows written by the manual forecasting tool
 * (see src/cli/import-forecast.ts) on an OLDER market axis. Those keys are
 * still in the table and are not the keys above.
 *
 *   'eu':  the manual tool's column headed "DE" is in fact the whole-EU pool:
 *           Germany PLUS France, Italy and Spain, in one number. It is not
 *           Germany, despite the header. Summing 'eu' with 'de' double-counts
 *           Germany, and summing 'eu' with 'eu_rest' double-counts France,
 *           Italy and Spain.
 *   'ukw': UK website / merchant-fulfilled (MFN) sales, which sit outside the
 *           Amazon marketplace axis entirely. There is no marketplace ID for
 *           it, so marketForMarketplaceId can never return it.
 *
 * Any query that mixes the two axes must filter to one of them. A forecast
 * total that reads across both is wrong by construction, not by a rounding
 * margin.
 */
export const LEGACY_MARKETS: Readonly<Record<string, string>> = {
  eu: 'Manual forecasting tool: the whole-EU pool (DE + FR + IT + ES). NOT Germany. '
    + 'Never sum with "de" or "eu_rest": it double-counts.',
  ukw: 'Manual forecasting tool: UK website / merchant-fulfilled sales. Outside the '
    + 'Amazon marketplace axis, so it has no marketplace ID.',
};
