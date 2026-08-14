// ============================================================================
// removal-orders.test.ts
//
// Covers the pure decisions in src/lib/sp-api/removal-orders.ts that
// analytics.removal_disposal_cost_by_asin depends on and that nothing
// downstream would catch if they drifted:
//
//   1. the flat-file parse. Headers differ between the NA and EU reports (NA
//      has no service-speed column) and quantity cells are blank rather than
//      zero whenever the column does not apply, so positional parsing or a
//      naive Number() would both produce wrong weights and therefore a wrong
//      split of real money.
//   2. the apportionment. A fee spread across several SKUs has to sum back to
//      the fee exactly. Rounding each share to two decimal places leaves
//      pennies on the floor, and pennies on the floor is the quiet kind of
//      wrong this whole exercise exists to end.
//   3. the unattributed bucket. A fee that cannot be placed has to come back
//      marked, never dropped, because /storage-review needs to know how much
//      of an exit cost it cannot see.
//
// Fixture rows are shaped like the live report pulled on 2026-08-13 from both
// regions. Nothing here touches a database or the network: every CLI in this
// repo calls main() at module scope, so importing one would connect to
// production. Only the library's pure exports are imported.
//
// Run via: npm test
// ============================================================================

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  parseRemovalOrderReport,
  apportionMinorUnits,
  attributeRemovalFee,
  classifyOrderIdShape,
  exitRouteForOrderType,
  type AttributableLine,
  type RemovalFee,
} from '../../src/lib/sp-api/removal-orders.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const tsv = (rows: string[][]): string => rows.map((r) => r.join('\t')).join('\n');

/** The EU header, verbatim from the live report. */
const EU_HEADER = [
  'request-date', 'order-id', 'order-source', 'order-type', 'service-speed',
  'order-status', 'last-updated-date', 'sku', 'fnsku', 'disposition',
  'requested-quantity', 'cancelled-quantity', 'disposed-quantity',
  'shipped-quantity', 'in-process-quantity', 'removal-fee', 'currency',
];

/** The NA header. Same report, no service-speed column. */
const NA_HEADER = EU_HEADER.filter((h) => h !== 'service-speed');

/** One removal order covering four SKUs, as the automated systems produce. */
const MULTI_SKU_TSV = tsv([
  EU_HEADER,
  ['2026-08-10T04:36:41+02:00', 'd9N+E2rse5', 'Seller-configured Automated Unfulfillable Removal System',
    'Disposal', '-', 'Completed', '2026-08-10T06:48:22+02:00',
    'Amazon.Found.B0CX9FCC59', 'B0CX9FCC59', 'Unsellable', '6', '0', '6', '', '0', '', 'EUR'],
  ['2026-08-10T04:36:41+02:00', 'd9N+E2rse5', 'Seller-configured Automated Unfulfillable Removal System',
    'Disposal', '-', 'Completed', '2026-08-10T06:48:22+02:00',
    'MD-Solar-Bird-Feeder-MD04SHBFH-FBAEAN', 'X001Z5M663', 'Unsellable', '3', '0', '3', '', '0', '', 'EUR'],
  ['2026-08-10T04:36:41+02:00', 'd9N+E2rse5', 'Seller-configured Automated Unfulfillable Removal System',
    'Disposal', '-', 'Completed', '2026-08-10T06:48:22+02:00',
    'amzn.gr.WB-Jumbo-Muffin-WB01XJ-DVVe44-PO', 'X002AADE4F', 'Unsellable', '1', '0', '1', '', '0', '', 'EUR'],
  // Cancelled in full: no units left, so it must draw no fee.
  ['2026-08-10T04:36:41+02:00', 'd9N+E2rse5', 'Seller-configured Automated Unfulfillable Removal System',
    'Disposal', '-', 'Cancelled', '2026-08-10T06:48:22+02:00',
    'MD-Razor-Hoe- MD04WRH-FBADE-EAN', 'B0F63J1HS7', 'Unsellable', '4', '4', '', '', '0', '', 'EUR'],
]);

/** Two report lines that share the natural key, exactly as Amazon sends them. */
const SPLIT_LINE_TSV = tsv([
  EU_HEADER,
  ['2025-07-01T16:28:51+05:30', '250701X9J', 'Seller-initiated Manual Removal', 'Liquidations', '-',
    'Completed', '2025-07-05T21:55:24+05:30', 'MD-DE-Ruler-MD04PRGDE-FBADE-EAN', 'X00207XOO3',
    'Sellable', '194', '0', '', '194', '0', '0.00', 'EUR'],
  ['2025-07-01T16:28:51+05:30', '250701X9J', 'Seller-initiated Manual Removal', 'Liquidations', '-',
    'Completed', '2025-07-05T21:55:24+05:30', 'MD-DE-Ruler-MD04PRGDE-FBADE-EAN', 'X00207XOO3',
    'Sellable', '1', '0', '', '1', '0', '0.00', 'EUR'],
]);

/** The NA report, which is one column narrower. */
const NA_TSV = tsv([
  NA_HEADER,
  ['2026-06-14T09:00:00-07:00', '260614ABC', 'Amazon-initiated Automated Aged fulfillable Removal System',
    'Return', 'Completed', '2026-06-20T09:00:00-07:00',
    'WB-Loaf-Tin-US', 'X004ABCDEF', 'Sellable', '12', '2', '', '10', '0', '4.50', 'USD'],
]);

const line = (over: Partial<AttributableLine>): AttributableLine => ({
  sku: 'SKU',
  fnsku: 'FNSKU',
  asin: 'B000000001',
  disposition: 'Unsellable',
  orderType: 'Disposal',
  disposedQuantity: 0,
  shippedQuantity: 0,
  requestedQuantity: 0,
  cancelledQuantity: 0,
  ...over,
});

const disposalFee = (amountMinor: number, over: Partial<RemovalFee> = {}): RemovalFee => ({
  feeType: 'disposal',
  amountMinor,
  orderIdShape: 'removal_order',
  removalOrderFound: true,
  ...over,
});

// ---------------------------------------------------------------------------
// 1. Parsing
// ---------------------------------------------------------------------------

describe('parseRemovalOrderReport', () => {
  it('reads a multi-SKU removal order off the EU flat file', () => {
    const lines = parseRemovalOrderReport(MULTI_SKU_TSV, 'eu');
    assert.equal(lines.length, 4);

    const found = lines.find((l) => l.fnsku === 'X001Z5M663');
    assert.ok(found, 'expected the bird feeder line');
    assert.equal(found.removalOrderId, 'd9N+E2rse5');
    assert.equal(found.orderType, 'Disposal');
    assert.equal(found.disposition, 'Unsellable');
    assert.equal(found.orderStatus, 'Completed');
    assert.equal(found.requestedQuantity, 3);
    assert.equal(found.disposedQuantity, 3);
    assert.equal(found.currencyCode, 'EUR');
    assert.equal(found.spApiRegion, 'eu');
    assert.equal(found.reportLineCount, 1);
  });

  it('treats a blank quantity cell as zero rather than NaN', () => {
    // shipped-quantity is empty on every Disposal line. Number('') is 0 but
    // parseInt('') is NaN, and a NaN weight would poison the whole split.
    const lines = parseRemovalOrderReport(MULTI_SKU_TSV, 'eu');
    for (const l of lines) {
      assert.equal(Number.isInteger(l.shippedQuantity), true, `${l.sku} shipped should be an integer`);
      assert.equal(l.shippedQuantity, 0);
      assert.equal(Number.isInteger(l.disposedQuantity), true);
    }
  });

  it('keeps a fully cancelled line, with no units on it', () => {
    const lines = parseRemovalOrderReport(MULTI_SKU_TSV, 'eu');
    const cancelled = lines.find((l) => l.orderStatus === 'Cancelled');
    assert.ok(cancelled, 'a cancelled line is still a line and is kept');
    assert.equal(cancelled.requestedQuantity, 4);
    assert.equal(cancelled.cancelledQuantity, 4);
    assert.equal(cancelled.disposedQuantity, 0);
    assert.equal(cancelled.shippedQuantity, 0);
  });

  it('parses the NA report, which has no service-speed column', () => {
    // Positional parsing would shift every field right of order-type here.
    const lines = parseRemovalOrderReport(NA_TSV, 'na');
    assert.equal(lines.length, 1);
    const only = lines[0];
    assert.ok(only);
    assert.equal(only.orderType, 'Return');
    assert.equal(only.orderStatus, 'Completed');
    assert.equal(only.serviceSpeed, null);
    assert.equal(only.disposition, 'Sellable');
    assert.equal(only.requestedQuantity, 12);
    assert.equal(only.cancelledQuantity, 2);
    assert.equal(only.shippedQuantity, 10);
    assert.equal(only.reportedRemovalFee, 4.5);
  });

  it('parses the offset-stamped dates to an absolute instant', () => {
    // Amazon stamps these with an offset that changes between calls for the
    // same rows, so the value has to be an instant, not a sliced string.
    const lines = parseRemovalOrderReport(NA_TSV, 'na');
    assert.equal(lines[0]?.requestDate, '2026-06-14T16:00:00.000Z');
    assert.equal(lines[0]?.lastUpdatedDate, '2026-06-20T16:00:00.000Z');
  });

  it('folds two report lines that share a natural key, summing their quantities', () => {
    const lines = parseRemovalOrderReport(SPLIT_LINE_TSV, 'eu');
    assert.equal(lines.length, 1, 'the two lines share the whole primary key and must not collide on upsert');
    const only = lines[0];
    assert.ok(only);
    assert.equal(only.requestedQuantity, 195);
    assert.equal(only.shippedQuantity, 195);
    assert.equal(only.reportLineCount, 2, 'the fold stays auditable');
  });

  it('returns nothing for an empty report', () => {
    assert.deepEqual(parseRemovalOrderReport('', 'eu'), []);
    assert.deepEqual(parseRemovalOrderReport(tsv([EU_HEADER]), 'eu'), []);
  });
});

// ---------------------------------------------------------------------------
// 2. Apportionment
// ---------------------------------------------------------------------------

describe('apportionMinorUnits', () => {
  it('splits in proportion to the weights', () => {
    assert.deepEqual(apportionMinorUnits(1000, [6, 3, 1]), [600, 300, 100]);
  });

  it('loses nothing when the split does not divide evenly', () => {
    // GBP 10.00 across three equal SKUs. Rounding each share to two places
    // gives 3.33 three times and leaves a penny on the floor.
    const shares = apportionMinorUnits(1000, [1, 1, 1]);
    assert.equal(shares.reduce((a, b) => a + b, 0), 1000);
    assert.deepEqual(shares, [334, 333, 333]);
  });

  it('never hands a penny to a zero-weight line', () => {
    const shares = apportionMinorUnits(1000, [1, 1, 1, 0, 0]);
    assert.equal(shares[3], 0);
    assert.equal(shares[4], 0);
    assert.equal(shares.reduce((a, b) => a + b, 0), 1000);
  });

  it('sums to the whole for every awkward split, exhaustively', () => {
    // Every combination of a real-looking fee and a real-looking set of
    // quantities. If any of these leaked, real money would leak in the view.
    const amounts = [1, 7, 36, 177, 964, 2323, 19258];
    const weightSets = [
      [1, 1, 1], [1, 2, 3], [7, 7, 7, 7], [1, 1, 1, 1, 1, 1, 1],
      [194, 1], [6, 3, 1, 0], [11, 13, 17, 19, 23], [1, 999], [5, 5, 5, 5, 5, 5],
    ];
    for (const amount of amounts) {
      for (const weights of weightSets) {
        const shares = apportionMinorUnits(amount, weights);
        assert.equal(
          shares.reduce((a, b) => a + b, 0), amount,
          `${amount} over [${weights.join(',')}] leaked`,
        );
        assert.equal(shares.length, weights.length);
        for (const share of shares) assert.ok(share >= 0, 'no share may go negative');
      }
    }
  });

  it('gives the spare penny to the largest remainder, not to the first line', () => {
    // 100 pennies over [1, 2, 3]: bases are 16, 33, 50 with remainders 4, 2, 0.
    // One penny is spare and it belongs to the line that came closest to
    // earning it, which is the smallest line here, not the first one by luck.
    const shares = apportionMinorUnits(100, [1, 2, 3]);
    assert.deepEqual(shares, [17, 33, 50]);
    assert.equal(shares.reduce((a, b) => a + b, 0), 100);
  });

  it('breaks a remainder tie towards the larger line', () => {
    // 100 over [1, 1, 4]: every remainder is 4, so the tie decides. Two spare
    // pennies go to the biggest line and then to the first of the equals,
    // which distorts the shares least. The SQL view orders its penny_rank the
    // same way (remainder DESC, quantity DESC, sku, asin) so the two agree.
    const shares = apportionMinorUnits(100, [1, 1, 4]);
    assert.deepEqual(shares, [17, 16, 67]);
    assert.equal(shares.reduce((a, b) => a + b, 0), 100);
  });

  it('refuses to split when every weight is zero', () => {
    // An empty result is the caller's signal to put the whole fee in the
    // unattributed bucket rather than spread it evenly and pretend.
    assert.deepEqual(apportionMinorUnits(500, [0, 0, 0]), []);
    assert.deepEqual(apportionMinorUnits(500, []), []);
  });
});

// ---------------------------------------------------------------------------
// 3. Attribution end to end
// ---------------------------------------------------------------------------

describe('attributeRemovalFee', () => {
  it('gives a single-SKU removal order the whole fee', () => {
    const fee = disposalFee(1938);
    const allocations = attributeRemovalFee(fee, [
      line({ sku: 'WB-Loaf', asin: 'B0DDL4HDDL', disposedQuantity: 42 }),
    ]);

    assert.equal(allocations.length, 1);
    const only = allocations[0];
    assert.ok(only);
    assert.equal(only.asin, 'B0DDL4HDDL');
    assert.equal(only.amountMinor, 1938);
    assert.equal(only.allocationMethod, 'removal_order_sole_line');
    assert.equal(only.quantityBasis, 'disposed_quantity');
    assert.equal(only.exitRoute, 'destroyed');
    assert.equal(only.units, 42);
  });

  it('apportions one fee across several SKUs by quantity, with nothing left over', () => {
    const fee = disposalFee(1000);
    const lines = [
      line({ sku: 'A', asin: 'B00000000A', disposedQuantity: 6 }),
      line({ sku: 'B', asin: 'B00000000B', disposedQuantity: 3 }),
      line({ sku: 'C', asin: 'B00000000C', disposedQuantity: 1 }),
    ];

    const allocations = attributeRemovalFee(fee, lines);
    assert.equal(allocations.length, 3);
    assert.equal(
      allocations.reduce((sum, a) => sum + a.amountMinor, 0), 1000,
      'the parts must sum to the whole',
    );
    assert.deepEqual(allocations.map((a) => a.amountMinor), [600, 300, 100]);
    for (const a of allocations) {
      assert.equal(a.allocationMethod, 'removal_order_by_quantity');
      assert.equal(a.quantityBasis, 'disposed_quantity');
    }
  });

  it('does not leak a penny on an uneven multi-SKU split', () => {
    const fee = disposalFee(1000);
    const lines = [
      line({ sku: 'A', asin: 'B00000000A', disposedQuantity: 1 }),
      line({ sku: 'B', asin: 'B00000000B', disposedQuantity: 1 }),
      line({ sku: 'C', asin: 'B00000000C', disposedQuantity: 1 }),
    ];
    const allocations = attributeRemovalFee(fee, lines);
    assert.equal(allocations.reduce((sum, a) => sum + a.amountMinor, 0), 1000);
    assert.deepEqual(allocations.map((a) => a.amountMinor), [334, 333, 333]);
  });

  it('leaves a fully cancelled line out of the split', () => {
    const fee = disposalFee(1000);
    const allocations = attributeRemovalFee(fee, [
      line({ sku: 'A', asin: 'B00000000A', disposedQuantity: 10 }),
      line({ sku: 'CANCELLED', asin: 'B00000000B', requestedQuantity: 4, cancelledQuantity: 4 }),
    ]);
    assert.equal(allocations.length, 1);
    assert.equal(allocations[0]?.sku, 'A');
    assert.equal(allocations[0]?.amountMinor, 1000);
    assert.equal(allocations[0]?.allocationMethod, 'removal_order_sole_line');
  });

  it('weights a removal fee on shipped units and a disposal fee on disposed units', () => {
    const lines = [
      line({ sku: 'A', asin: 'B00000000A', orderType: 'Return', shippedQuantity: 9, disposedQuantity: 0 }),
      line({ sku: 'B', asin: 'B00000000B', orderType: 'Return', shippedQuantity: 1, disposedQuantity: 0 }),
    ];
    const removal = attributeRemovalFee(
      { feeType: 'removal', amountMinor: 1000, orderIdShape: 'removal_order', removalOrderFound: true },
      lines,
    );
    assert.deepEqual(removal.map((a) => a.amountMinor), [900, 100]);
    assert.equal(removal[0]?.quantityBasis, 'shipped_quantity');
    assert.equal(removal[0]?.exitRoute, 'returned_to_seller');

    // The same lines under a disposal fee have no disposed units at all, so the
    // basis falls back rather than the fee being dropped.
    const disposal = attributeRemovalFee(disposalFee(1000), lines);
    assert.equal(disposal.reduce((sum, a) => sum + a.amountMinor, 0), 1000);
    assert.equal(disposal[0]?.quantityBasis, 'disposed_plus_shipped');
  });

  it('falls back to requested net of cancelled when nothing has moved yet', () => {
    const allocations = attributeRemovalFee(disposalFee(500), [
      line({ sku: 'A', asin: 'B00000000A', requestedQuantity: 5, cancelledQuantity: 1 }),
      line({ sku: 'B', asin: 'B00000000B', requestedQuantity: 1, cancelledQuantity: 0 }),
    ]);
    assert.equal(allocations.reduce((sum, a) => sum + a.amountMinor, 0), 500);
    for (const a of allocations) assert.equal(a.quantityBasis, 'requested_net_of_cancelled');
  });

  it('puts an unresolvable SKU in the unattributed bucket instead of dropping it', () => {
    const fee = disposalFee(1000);
    const allocations = attributeRemovalFee(fee, [
      line({ sku: 'KNOWN', asin: 'B00000000A', disposedQuantity: 6 }),
      line({ sku: 'MYSTERY', asin: null, disposedQuantity: 4 }),
    ]);

    assert.equal(allocations.reduce((sum, a) => sum + a.amountMinor, 0), 1000,
      'the total must still reconcile even when part of it cannot be placed');

    const unattributed = allocations.filter((a) => a.asin === null);
    assert.equal(unattributed.length, 1);
    assert.equal(unattributed[0]?.amountMinor, 400);
    assert.equal(unattributed[0]?.allocationMethod, 'unattributed_line_asin_unresolved');
    assert.equal(unattributed[0]?.sku, 'MYSTERY', 'the SKU is kept so the gap can be chased');
  });

  it('admits a whole fee as unattributed when the removal order was never ingested', () => {
    const allocations = attributeRemovalFee(
      disposalFee(1938, { removalOrderFound: false }), [],
    );
    assert.equal(allocations.length, 1);
    assert.equal(allocations[0]?.asin, null);
    assert.equal(allocations[0]?.amountMinor, 1938, 'not one penny is dropped');
    assert.equal(allocations[0]?.allocationMethod, 'unattributed_removal_order_not_ingested');
  });

  it('admits a whole fee as unattributed when the order has no quantity anywhere', () => {
    const allocations = attributeRemovalFee(disposalFee(777), [
      line({ sku: 'A', asin: 'B00000000A' }),
      line({ sku: 'B', asin: 'B00000000B' }),
    ]);
    assert.equal(allocations.length, 1);
    assert.equal(allocations[0]?.asin, null);
    assert.equal(allocations[0]?.amountMinor, 777);
    assert.equal(allocations[0]?.allocationMethod, 'unattributed_order_no_quantity');
  });

  it('names the sales-order path separately when a sales order is missing', () => {
    const allocations = attributeRemovalFee(
      disposalFee(273, { orderIdShape: 'sales_order', removalOrderFound: false }), [],
    );
    assert.equal(allocations[0]?.allocationMethod, 'unattributed_sales_order_not_ingested');
    assert.equal(allocations[0]?.amountMinor, 273);
  });

  it('never loses money, whatever it is handed', () => {
    const cases: Array<{ fee: RemovalFee; lines: AttributableLine[] }> = [
      { fee: disposalFee(1), lines: [line({ disposedQuantity: 1 })] },
      { fee: disposalFee(1), lines: [line({ sku: 'A', disposedQuantity: 1 }), line({ sku: 'B', disposedQuantity: 1 })] },
      { fee: disposalFee(19258), lines: [line({ sku: 'A', disposedQuantity: 11 }), line({ sku: 'B', asin: null, disposedQuantity: 13 }), line({ sku: 'C', disposedQuantity: 17 })] },
      { fee: disposalFee(500, { orderIdShape: 'none' }), lines: [] },
      { fee: disposalFee(500, { removalOrderFound: false }), lines: [] },
      { fee: disposalFee(500), lines: [] },
      { fee: disposalFee(500), lines: [line({ disposedQuantity: 0 })] },
    ];
    for (const { fee, lines } of cases) {
      const total = attributeRemovalFee(fee, lines).reduce((sum, a) => sum + a.amountMinor, 0);
      assert.equal(total, fee.amountMinor, 'every path must return the fee in full');
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Vocabulary
// ---------------------------------------------------------------------------

describe('classifyOrderIdShape', () => {
  it('recognises a sales order by its 3-7-7 shape', () => {
    assert.equal(classifyOrderIdShape('204-5969341-9073931'), 'sales_order');
    assert.equal(classifyOrderIdShape('026-8334826-3518759'), 'sales_order');
  });

  it('treats both removal-order forms as removal orders', () => {
    // Date-coded, from a seller-initiated removal.
    for (const id of ['26080615FC', '250107Z2C', '24120315YR', '25021712OT']) {
      assert.equal(classifyOrderIdShape(id), 'removal_order', id);
    }
    // Opaque ten-character, from the automated removal systems. These carry
    // 92% of the money and would be lost if only the date-coded form counted.
    for (const id of ['N5HJ+0sE/i', 'Wu/ZJusiZ0', 'd9N+E2rse5', 'Jxh/WJWZKj']) {
      assert.equal(classifyOrderIdShape(id), 'removal_order', id);
    }
  });

  it('reports an absent id rather than guessing at one', () => {
    assert.equal(classifyOrderIdShape(null), 'none');
    assert.equal(classifyOrderIdShape(undefined), 'none');
    assert.equal(classifyOrderIdShape('   '), 'none');
  });
});

describe('exitRouteForOrderType', () => {
  it('tells returned-to-seller apart from destroyed', () => {
    assert.equal(exitRouteForOrderType('Return'), 'returned_to_seller');
    assert.equal(exitRouteForOrderType('Disposal'), 'destroyed');
    assert.equal(exitRouteForOrderType('Liquidations'), 'liquidated');
  });

  it('says unknown rather than guessing at an unfamiliar type', () => {
    assert.equal(exitRouteForOrderType('Something New'), 'unknown');
    assert.equal(exitRouteForOrderType(null), 'unknown');
    assert.equal(exitRouteForOrderType(''), 'unknown');
  });
});
