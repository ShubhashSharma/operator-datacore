// ============================================================================
// markets.test.ts
//
// Covers src/lib/markets.ts, the forecast's market axis (uk / usa / de /
// eu_rest) and the marketplace-id lookup that feeds it.
//
// Why each case exists:
//   - Every marketplace on the axis resolves to exactly ONE market. A
//     marketplace claimed twice would count its units twice, and the forecast
//     would over-buy by that marketplace's whole volume.
//   - The FR / IT / ES ids are pinned individually. At the time of writing,
//     apps/command-center/src/lib/rules.config.ts in the parent repo has those
//     three transposed. src/lib/marketplaces.ts is the correct one, and these
//     assertions are what stops the wrong triple being copied in here to
//     "match". FR=A13V1IB3VIYZZH, IT=APJ6JRA9NG5V4, ES=A1RKKUPIHCS9HS,
//     DE=A1PA6795UKMFR9.
//   - Currency per market: an EUR market read as GBP prices the buy 15 to 20
//     percent wrong, silently.
//   - An unknown id returns null rather than a default. Attributing Dutch or
//     Swedish units to Germany would quietly inflate the German buy.
//   - The ids are derived from MARKETPLACE_ALIASES, so a test that reads them
//     back through both files catches drift between the two.
//
// Node's built-in test runner, no jest/vitest dep. Run via:
//   npm test
// ============================================================================

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  MARKETS,
  MARKET_KEYS,
  LEGACY_MARKETS,
  marketForMarketplaceId,
  currencyForMarket,
  isMarket,
  type Market,
} from '../../src/lib/markets.js';
import { MARKETPLACE_ALIASES } from '../../src/lib/marketplaces.js';

describe('MARKETS: the forecast market axis', () => {
  it('has exactly the four planning markets', () => {
    assert.deepEqual([...MARKET_KEYS], ['uk', 'usa', 'de', 'eu_rest']);
    assert.deepEqual(Object.keys(MARKETS).sort(), ['de', 'eu_rest', 'uk', 'usa']);
  });

  it('uk is the UK marketplace alone, in GBP', () => {
    assert.deepEqual(MARKETS.uk.marketplaceIds, ['A1F83G8C2ARO7P']);
    assert.equal(MARKETS.uk.currency, 'GBP');
  });

  it('usa is the US marketplace alone, in USD', () => {
    assert.deepEqual(MARKETS.usa.marketplaceIds, ['ATVPDKIKX0DER']);
    assert.equal(MARKETS.usa.currency, 'USD');
  });

  it('de is Germany alone, in EUR', () => {
    assert.deepEqual(MARKETS.de.marketplaceIds, ['A1PA6795UKMFR9']);
    assert.equal(MARKETS.de.currency, 'EUR');
  });

  it('eu_rest is France, Italy and Spain pooled, in EUR', () => {
    // Order matters only for readability; membership is the contract.
    assert.deepEqual(MARKETS.eu_rest.marketplaceIds, [
      'A13V1IB3VIYZZH',   // FR
      'APJ6JRA9NG5V4',    // IT
      'A1RKKUPIHCS9HS',   // ES
    ]);
    assert.equal(MARKETS.eu_rest.currency, 'EUR');
    assert.equal(MARKETS.eu_rest.marketplaceIds.length, 3);
  });

  it('eu_rest does NOT contain Germany (that is the whole point of the split)', () => {
    assert.equal(MARKETS.eu_rest.marketplaceIds.includes('A1PA6795UKMFR9'), false);
  });

  it('every market carries a non-empty label', () => {
    for (const key of MARKET_KEYS) {
      assert.equal(typeof MARKETS[key].label, 'string');
      assert.ok(MARKETS[key].label.length > 0, `${key} has no label`);
    }
  });
});

describe('marketplace ids are derived from marketplaces.ts, not retyped', () => {
  // If these two files ever disagree, one of them is wrong about what Amazon
  // publishes. Reading the alias table back through MARKETS is the cheapest
  // way to notice.
  it('matches MARKETPLACE_ALIASES for every id on the axis', () => {
    assert.equal(MARKETS.uk.marketplaceIds[0], MARKETPLACE_ALIASES.UK);
    assert.equal(MARKETS.usa.marketplaceIds[0], MARKETPLACE_ALIASES.US);
    assert.equal(MARKETS.de.marketplaceIds[0], MARKETPLACE_ALIASES.DE);
    assert.deepEqual(MARKETS.eu_rest.marketplaceIds, [
      MARKETPLACE_ALIASES.FR, MARKETPLACE_ALIASES.IT, MARKETPLACE_ALIASES.ES,
    ]);
  });
});

describe('FR / IT / ES transposition regression', () => {
  // The parent repo's apps/command-center/src/lib/rules.config.ts has these
  // three swapped. Anyone reconciling the two files must change THAT one.
  it('pins the correct FR / IT / ES / DE marketplace ids', () => {
    assert.equal(marketForMarketplaceId('A13V1IB3VIYZZH'), 'eu_rest');   // FR
    assert.equal(marketForMarketplaceId('APJ6JRA9NG5V4'), 'eu_rest');    // IT
    assert.equal(marketForMarketplaceId('A1RKKUPIHCS9HS'), 'eu_rest');   // ES
    assert.equal(marketForMarketplaceId('A1PA6795UKMFR9'), 'de');        // DE
  });

  it('the German id is not in the eu_rest pool and vice versa', () => {
    // A transposition that put DE into eu_rest (or an eu_rest id into de)
    // would break exactly this pair of assertions.
    assert.equal(MARKETS.de.marketplaceIds[0], 'A1PA6795UKMFR9');
    for (const id of MARKETS.eu_rest.marketplaceIds) {
      assert.notEqual(id, 'A1PA6795UKMFR9');
    }
  });
});

describe('marketForMarketplaceId', () => {
  it('resolves every id on the axis to exactly one market', () => {
    const seen = new Map<string, Market>();
    for (const key of MARKET_KEYS) {
      for (const id of MARKETS[key].marketplaceIds) {
        assert.equal(seen.has(id), false, `${id} appears in more than one market`);
        seen.set(id, key);
        assert.equal(marketForMarketplaceId(id), key);
      }
    }
    // 1 UK + 1 US + 1 DE + 3 eu_rest.
    assert.equal(seen.size, 6);
  });

  it('returns null for marketplaces outside the forecast axis', () => {
    assert.equal(marketForMarketplaceId('A1805IZSGTT6HS'), null);   // NL
    assert.equal(marketForMarketplaceId('A2NODRKZP88ZB9'), null);   // SE
    assert.equal(marketForMarketplaceId('A1C3SOZRARQ6R3'), null);   // PL
    assert.equal(marketForMarketplaceId('A2EUQ1WTGCTBG2'), null);   // CA
    assert.equal(marketForMarketplaceId('A1VC38T7YXB528'), null);   // JP
  });

  it('returns null for junk, empty and absent ids rather than a default', () => {
    assert.equal(marketForMarketplaceId('NOT_A_MARKETPLACE'), null);
    assert.equal(marketForMarketplaceId(''), null);
    assert.equal(marketForMarketplaceId(null), null);
    assert.equal(marketForMarketplaceId(undefined), null);
  });

  it('tolerates surrounding whitespace (ids arrive from CSVs)', () => {
    assert.equal(marketForMarketplaceId('  A1F83G8C2ARO7P  '), 'uk');
  });
});

describe('currencyForMarket', () => {
  it('gives the currency the market actually settles in', () => {
    assert.equal(currencyForMarket('uk'), 'GBP');
    assert.equal(currencyForMarket('usa'), 'USD');
    assert.equal(currencyForMarket('de'), 'EUR');
    assert.equal(currencyForMarket('eu_rest'), 'EUR');
  });

  it('de and eu_rest share a currency but stay separate markets', () => {
    assert.equal(currencyForMarket('de'), currencyForMarket('eu_rest'));
    assert.notDeepEqual(MARKETS.de.marketplaceIds, MARKETS.eu_rest.marketplaceIds);
  });
});

describe('isMarket', () => {
  it('accepts the four keys and nothing else', () => {
    assert.equal(isMarket('uk'), true);
    assert.equal(isMarket('usa'), true);
    assert.equal(isMarket('de'), true);
    assert.equal(isMarket('eu_rest'), true);
    assert.equal(isMarket('eu'), false);       // legacy key, not on this axis
    assert.equal(isMarket('ukw'), false);      // legacy key, not on this axis
    assert.equal(isMarket('US'), false);       // marketplace short-code, not a market
    assert.equal(isMarket(''), false);
    assert.equal(isMarket(null), false);
    assert.equal(isMarket(undefined), false);
    assert.equal(isMarket(42), false);
  });

  it('is not fooled by inherited Object properties', () => {
    assert.equal(isMarket('toString'), false);
    assert.equal(isMarket('constructor'), false);
  });
});

describe('LEGACY_MARKETS: the keys still sitting in brain.demand_forecast', () => {
  it('documents eu and ukw, and neither is on the current axis', () => {
    assert.deepEqual(Object.keys(LEGACY_MARKETS).sort(), ['eu', 'ukw']);
    for (const key of Object.keys(LEGACY_MARKETS)) {
      assert.equal(isMarket(key), false, `${key} must not be a current market key`);
    }
  });

  it('says out loud that eu double-counts against de', () => {
    // The manual tool's "DE" column is the whole-EU pool. Anyone summing it
    // with de or eu_rest counts Germany (or FR/IT/ES) twice.
    assert.match(LEGACY_MARKETS.eu ?? '', /double-count/i);
    assert.match(LEGACY_MARKETS.eu ?? '', /NOT Germany/);
  });
});
