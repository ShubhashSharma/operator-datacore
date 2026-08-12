import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAsOfMonth } from '../../src/lib/sp-api/storage-fees.js';

// NOTE: this imports the LIB, never the CLI. Importing a CLI module executes
// its main() — an earlier version of this test did exactly that and ran a real
// ingest against production, surviving only because 0071 was unapplied and the
// insert failed on missing columns.
//
// Migration 0071 empties brain.fba_storage_fees because every row was a
// cross-marketplace duplicate or a last-write-wins collapse. That delete is
// only safe because a past charge month can be re-requested — before --month
// existed the CLI could pull nothing but the current report, so the delete
// would have been irreversible.

test('a charge month resolves to the end of the FOLLOWING month', () => {
  // Amazon bills storage in arrears: June's charges are served during July.
  const d = parseAsOfMonth('2026-06');
  assert.equal(d.toISOString().slice(0, 10), '2026-07-31');
});

test('December rolls into the next year rather than month 13', () => {
  const d = parseAsOfMonth('2026-12');
  assert.equal(d.toISOString().slice(0, 10), '2027-01-31');
});

test('February resolves correctly in a leap year', () => {
  const d = parseAsOfMonth('2028-02');
  assert.equal(d.toISOString().slice(0, 10), '2028-03-31');
});

test('omitting --month falls back to now, preserving current behaviour', () => {
  const before = Date.now();
  const d = parseAsOfMonth(undefined);
  assert.ok(d.getTime() >= before - 1000 && d.getTime() <= Date.now() + 1000);
});

test('malformed input fails loudly instead of silently pulling the wrong month', () => {
  assert.throws(() => parseAsOfMonth('2026-6'), /YYYY-MM/);
  assert.throws(() => parseAsOfMonth('June 2026'), /YYYY-MM/);
  assert.throws(() => parseAsOfMonth('2026-13'), /impossible month/);
  assert.throws(() => parseAsOfMonth('2026-00'), /impossible month/);
});
