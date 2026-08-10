import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffFingerprints, norm, type SchemaFingerprint } from '../../src/lib/schema-fingerprint.js';

const base = (): SchemaFingerprint => ({
  schemas: ['brain'],
  tables: {
    'brain.orders': {
      columns: ['marketplace_id text NOT NULL', 'amazon_order_id text NOT NULL'],
      primaryKey: ['marketplace_id', 'amazon_order_id'],
      indexes: ['CREATE INDEX idx_orders_date ON brain.orders USING btree (purchase_date)'],
      policies: ['operator_readwrite_all'],
      rlsEnabled: true,
    },
  },
  views: { 'analytics.amazon_daily': 'SELECT a, b FROM brain.orders' },
  functions: { 'ops.refresh_amazon_daily()': 'CREATE FUNCTION ops.refresh_amazon_daily() ... insert summary, by_asin, by_brand' },
});

test('identical fingerprints produce no drift', () => {
  assert.deepEqual(diffFingerprints(base(), base()), []);
});

test('a table present in prod but not built by migrations is MISSING (the 0043-0050 gap)', () => {
  const actual = base();
  delete actual.tables['brain.orders'];
  const drift = diffFingerprints(base(), actual);
  assert.equal(drift.length, 1);
  assert.match(drift[0]!, /MISSING table: brain\.orders/);
});

test('a table built by migrations but absent from prod is EXTRA', () => {
  const expected = base();
  delete expected.tables['brain.orders'];
  const drift = diffFingerprints(expected, base());
  assert.equal(drift.length, 1);
  assert.match(drift[0]!, /EXTRA table: brain\.orders/);
});

test('a dropped function leg is caught as a body difference (the brand-rollup case)', () => {
  const actual = base();
  actual.functions['ops.refresh_amazon_daily()'] =
    'CREATE FUNCTION ops.refresh_amazon_daily() ... insert summary, by_asin';
  const drift = diffFingerprints(base(), actual);
  assert.deepEqual(drift, ['ops.refresh_amazon_daily(): function body differs']);
});

test('column, index, policy, PK and RLS differences are each reported', () => {
  const actual = base();
  const t = actual.tables['brain.orders']!;
  t.columns = ['marketplace_id text NOT NULL'];
  t.indexes = [];
  t.policies = [];
  t.primaryKey = ['amazon_order_id'];
  t.rlsEnabled = false;
  const drift = diffFingerprints(base(), actual);
  assert.ok(drift.some((d) => /missing column: amazon_order_id/.test(d)));
  assert.ok(drift.some((d) => /missing index/.test(d)));
  assert.ok(drift.some((d) => /missing policy: operator_readwrite_all/.test(d)));
  assert.ok(drift.some((d) => /primary key/.test(d)));
  assert.ok(drift.some((d) => /RLS enabled true != false/.test(d)));
});

test('view definitions differing only by whitespace are NOT drift (norm)', () => {
  assert.equal(norm('SELECT a,\n   b   FROM t'), norm('SELECT a, b FROM t'));
  const actual = base();
  actual.views['analytics.amazon_daily'] = norm('SELECT a,\n\n   b FROM   brain.orders');
  assert.deepEqual(diffFingerprints(base(), actual), []);
});

test('norm handles null/undefined defaults', () => {
  assert.equal(norm(null), '');
  assert.equal(norm(undefined), '');
});
