import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseStorageFeeReport } from '../../src/lib/sp-api/storage-fees.js';
import { countryCodeToMarketplaceId } from '../../src/lib/marketplaces.js';

// A miniature of the real report shape: the same fnsku billed at several
// fulfilment centres, in more than one country, from ONE account-wide report.
// GB alone spans 38 centres in the live report, which is why the old primary
// key — (charge_month, marketplace_id, fnsku, fee_type) — collapsed ~1,879
// rows to 352 and held GBP 438.09 against a true GBP 2,890.76.
const HEADER = [
  'fnsku', 'asin', 'product_name', 'fulfillment_center', 'country_code',
  'month_of_charge', 'currency', 'estimated_monthly_storage_fee',
].join('\t');

const row = (fnsku: string, fc: string, country: string, ccy: string, fee: string) =>
  [fnsku, 'B000TEST', 'Widget', fc, country, '2026-06', ccy, fee].join('\t');

const REPORT = [
  HEADER,
  row('X001', 'LTN4', 'GB', 'GBP', '10.00'),
  row('X001', 'MAN1', 'GB', 'GBP', '15.00'),
  row('X001', 'BHX4', 'GB', 'GBP', '5.00'),
  row('X002', 'CDG7', 'FR', 'EUR', '7.00'),
  row('X003', 'LTN4', 'GB', 'GBP', '0'),      // zero-fee: validly skipped
].join('\n');

test('every (fnsku, fulfilment centre) survives — no last-write-wins collapse', () => {
  const rows = parseStorageFeeReport(REPORT, 'A1F83G8C2ARO7P', new Date('2026-06-01T00:00:00Z'));
  const gb = rows.filter((r) => r.countryCode === 'GB');
  assert.equal(gb.length, 3, 'three GB centre rows must all survive');
  const keys = new Set(gb.map((r) => `${r.fnsku}|${r.fulfillmentCenter}`));
  assert.equal(keys.size, 3, 'keys must differ by fulfilment centre');
});

test('summing centres reconciles to the report total, not one centre', () => {
  const rows = parseStorageFeeReport(REPORT, 'A1F83G8C2ARO7P', new Date('2026-06-01T00:00:00Z'));
  const gbTotal = rows.filter((r) => r.countryCode === 'GB')
    .reduce((a, r) => a + r.estimatedFee, 0);
  // Old behaviour kept a single centre (5.00 or 10.00 or 15.00). The bug was
  // silent precisely because the surviving number looked plausible.
  assert.equal(gbTotal, 30, 'GB must total 10+15+5, not a single centre');
});

test('marketplace comes from the row country, not the requesting marketplace', () => {
  // Requesting marketplace is UK; the FR row must NOT be stamped UK. That
  // stamping is what stored identical rows under five marketplace_ids.
  const rows = parseStorageFeeReport(REPORT, 'A1F83G8C2ARO7P', new Date('2026-06-01T00:00:00Z'));
  const fr = rows.find((r) => r.countryCode === 'FR');
  assert.ok(fr, 'FR row must be present in an account-wide report');
  assert.equal(fr.marketplaceId, 'A13V1IB3VIYZZH', 'FR row must carry the FR marketplace');
  const gb = rows.find((r) => r.countryCode === 'GB');
  assert.equal(gb!.marketplaceId, 'A1F83G8C2ARO7P');
});

test('zero-fee rows are skipped, and that is not data loss', () => {
  const rows = parseStorageFeeReport(REPORT, 'A1F83G8C2ARO7P', new Date('2026-06-01T00:00:00Z'));
  assert.ok(!rows.some((r) => r.fnsku === 'X003'), 'zero-fee row should not be stored');
  // Any completeness assertion must therefore be
  // rows_in = upserted + validly_filtered, never rows_in === upserted.
  assert.equal(rows.length, 4);
});

test('country mapping is exact for the EU marketplaces this account sells in', () => {
  assert.equal(countryCodeToMarketplaceId('GB'), 'A1F83G8C2ARO7P');
  assert.equal(countryCodeToMarketplaceId('DE'), 'A1PA6795UKMFR9');
  assert.equal(countryCodeToMarketplaceId('FR'), 'A13V1IB3VIYZZH');
  assert.equal(countryCodeToMarketplaceId('IT'), 'APJ6JRA9NG5V4');
  assert.equal(countryCodeToMarketplaceId('ES'), 'A1RKKUPIHCS9HS');
  assert.equal(countryCodeToMarketplaceId('US'), 'ATVPDKIKX0DER');
  assert.equal(countryCodeToMarketplaceId('gb'), 'A1F83G8C2ARO7P', 'case-insensitive');
  assert.equal(countryCodeToMarketplaceId('ZZ'), null, 'unmapped returns null, never a default');
  assert.equal(countryCodeToMarketplaceId(null), null);
});
