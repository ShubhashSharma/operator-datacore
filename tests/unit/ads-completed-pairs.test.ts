import { test } from 'node:test';
import assert from 'node:assert/strict';
import { completedFromProductSets } from '../../src/lib/ads-api/completed-pairs.js';

test('completedFromProductSets — a pair must appear in every product set', () => {
  const sp = new Set(['p1|2026-05-01', 'p1|2026-05-02', 'p1|2026-05-03']);
  const sd = new Set(['p1|2026-05-01', 'p1|2026-05-02']);
  const sb = new Set(['p1|2026-05-01']);
  // Only 05-01 is in all three.
  assert.deepEqual([...completedFromProductSets([sp, sd, sb])], ['p1|2026-05-01']);
});

test('completedFromProductSets — single product: its whole set is complete', () => {
  const sp = new Set(['p1|2026-05-01', 'p1|2026-05-02']);
  assert.deepEqual([...completedFromProductSets([sp])].sort(), ['p1|2026-05-01', 'p1|2026-05-02']);
});

test('completedFromProductSets — empty input is empty', () => {
  assert.equal(completedFromProductSets([]).size, 0);
});

test('completedFromProductSets — the marker-union case: empty SD/SB sets fed via markers make dates complete', () => {
  // Simulates loadCompletedPairs after markers are unioned in: SP has rows,
  // SD/SB had empty reports but their markers put the same key in each set.
  const sp = new Set(['p1|2026-05-01']);
  const sdViaMarker = new Set(['p1|2026-05-01']);
  const sbViaMarker = new Set(['p1|2026-05-01']);
  assert.deepEqual([...completedFromProductSets([sp, sdViaMarker, sbViaMarker])], ['p1|2026-05-01']);
});
