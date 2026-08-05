import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settlementMarketplaceStale, marketplaceCode } from '../../src/lib/settlement-freshness.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-08-05T00:00:00Z');
const daysAgo = (d: number) => NOW - d * DAY;

test('flags a regular-cadence marketplace that has gone dark (the US-settlements bug)', () => {
  // US: 14-day cadence, latest settlement ended 52 days ago.
  const v = settlementMarketplaceStale(
    { marketplaceId: 'ATVPDKIKX0DER', latestEndMs: daysAgo(52), priorEndMs: daysAgo(66), count: 9 },
    NOW,
  );
  assert.ok(v, 'should be stale');
  assert.equal(v!.code, 'US');
  assert.equal(v!.thresholdDays, 28); // max(28, 14*2=28)
  assert.ok(v!.daysSinceLatest >= 51);
});

test('does NOT flag a healthy current marketplace', () => {
  // UK: latest settlement ended 4 days ago, prior 14 days before that.
  const v = settlementMarketplaceStale(
    { marketplaceId: 'A1F83G8C2ARO7P', latestEndMs: daysAgo(4), priorEndMs: daysAgo(18), count: 90 },
    NOW,
  );
  assert.equal(v, null);
});

test('does NOT flag one late/missed cycle (16 days, under the 28-day floor)', () => {
  const v = settlementMarketplaceStale(
    { marketplaceId: 'ATVPDKIKX0DER', latestEndMs: daysAgo(16), priorEndMs: daysAgo(30), count: 9 },
    NOW,
  );
  assert.equal(v, null);
});

test('does NOT flag a sporadic marketplace (no established cadence)', () => {
  // Last two settlements 120 days apart — never regular, so not monitored.
  const v = settlementMarketplaceStale(
    { marketplaceId: 'A1AM78C64UM0Y8', latestEndMs: daysAgo(90), priorEndMs: daysAgo(210), count: 4 },
    NOW,
  );
  assert.equal(v, null);
});

test('does NOT flag a marketplace with too little history', () => {
  const v = settlementMarketplaceStale(
    { marketplaceId: 'ATVPDKIKX0DER', latestEndMs: daysAgo(60), priorEndMs: daysAgo(74), count: 2 },
    NOW,
  );
  assert.equal(v, null);
});

test('marketplaceCode maps ids to canonical codes (UK not GB)', () => {
  assert.equal(marketplaceCode('A1F83G8C2ARO7P'), 'UK');
  assert.equal(marketplaceCode('ATVPDKIKX0DER'), 'US');
  assert.equal(marketplaceCode('unknown-id'), 'unknown-id');
});
