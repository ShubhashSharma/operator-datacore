import { test } from 'node:test';
import assert from 'node:assert/strict';
import { partitionByOrderPresence, shouldReplaceWindow } from '../../src/lib/sp-api/finances-dedup.js';

const shipment = { amazonOrderId: '111-2223334-5556667', eventType: 'ShipmentEvent' };
const storage = { amazonOrderId: null, eventType: 'ServiceFeeEvent' };
const storageUndef = { eventType: 'ServiceFeeEvent' } as { amazonOrderId?: string | null; eventType: string };
const storageBlank = { amazonOrderId: '   ', eventType: 'ServiceFeeEvent' };

test('order-bearing events are kept out of the window-replace set', () => {
  const p = partitionByOrderPresence([shipment, storage]);
  assert.deepEqual(p.orderBound, [shipment]);
  assert.deepEqual(p.orderLess, [storage]);
});

test('null, undefined and blank order ids all count as order-less', () => {
  const p = partitionByOrderPresence([storage, storageUndef, storageBlank]);
  assert.equal(p.orderLess.length, 3);
  assert.equal(p.orderBound.length, 0);
});

test('the storage-fee shape that caused the 5.2x overstatement is order-less', () => {
  // Exactly the row shape seen in prod: no order id, no sku, no asin, so the
  // event_hash collapses to the amount and posted_date drift defeats the key.
  const row = { amazonOrderId: null, sku: null, asin: null, eventType: 'ServiceFeeEvent',
                eventSubtype: 'FBAStorageFee', originalAmount: 2769.75 };
  assert.equal(partitionByOrderPresence([row]).orderLess.length, 1);
});

test('a page with no order-less rows never triggers a delete', () => {
  const p = partitionByOrderPresence([shipment, shipment]);
  assert.equal(p.orderLess.length, 0);
  assert.equal(shouldReplaceWindow(p.orderLess.length), false);
});

test('a page with order-less rows does trigger the replace', () => {
  assert.equal(shouldReplaceWindow(1), true);
  assert.equal(shouldReplaceWindow(190), true);
});

test('empty input partitions cleanly and does not trigger a delete', () => {
  const p = partitionByOrderPresence([]);
  assert.deepEqual(p.orderBound, []);
  assert.deepEqual(p.orderLess, []);
  assert.equal(shouldReplaceWindow(0), false);
});
