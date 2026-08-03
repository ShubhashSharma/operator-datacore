import { test } from 'node:test';
import assert from 'node:assert/strict';
import { remainingSpacingMs } from '../../src/lib/sp-api/search-query.js';

const FLOOR = 60_000;

test('remainingSpacingMs — first task never waits', () => {
  assert.equal(remainingSpacingMs(0, 1_000_000, FLOOR), 0);
  assert.equal(remainingSpacingMs(-1, 1_000_000, FLOOR), 0);
});

test('remainingSpacingMs — sleeps only the remainder when the task was fast', () => {
  // Previous task started 10s ago → still owe 50s of the 60s floor.
  assert.equal(remainingSpacingMs(1_000_000, 1_010_000, FLOOR), 50_000);
});

test('remainingSpacingMs — no wait once the floor already elapsed during the task', () => {
  // The report took 65s to poll/download; the floor is already satisfied.
  assert.equal(remainingSpacingMs(1_000_000, 1_065_000, FLOOR), 0);
});

test('remainingSpacingMs — exact-floor boundary is zero', () => {
  assert.equal(remainingSpacingMs(1_000_000, 1_060_000, FLOOR), 0);
});
