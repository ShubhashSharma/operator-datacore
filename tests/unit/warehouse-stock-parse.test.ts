// ============================================================================
// warehouse-stock-parse.test.ts
//
// Covers src/lib/warehouse/stock-sheet.ts, the column-mapping surface of
// `npm run import-warehouse-stock`. The 3PL sends a spreadsheet export whose
// headers change without notice, and a quantity column that silently maps to
// the wrong target ships the wrong pallet. These tests pin the alias table,
// the drift failures, and the available/reserved arithmetic.
//
// Node's built-in test runner, no jest/vitest dep. Run via:
//   npm test
// ============================================================================

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  normaliseHeader,
  mapHeaders,
  parseCsvLine,
  parseCsv,
  parseQuantity,
  parseStockSheet,
  StockSheetLayoutError,
  REQUIRED_COLUMNS,
  CANONICAL_COLUMNS,
} from '../../src/lib/warehouse/stock-sheet.js';

// The layout the 3PL actually emits today (Stock SKU Summary.csv), in the
// canonical spelling.
const CANONICAL_HEADER = 'ean,asin,seller_sku,product_name,on_hand_quantity,available_quantity,reserved_quantity,inbound_quantity';

function sheet(header: string, ...lines: string[]): string {
  return [header, ...lines].join('\n');
}

describe('normaliseHeader', () => {
  it('lowercases and collapses separators to underscores', () => {
    assert.equal(normaliseHeader('On Hand Qty'), 'on_hand_qty');
    assert.equal(normaliseHeader('on-hand-qty'), 'on_hand_qty');
    assert.equal(normaliseHeader('  ON_HAND_QTY  '), 'on_hand_qty');
    assert.equal(normaliseHeader('Qty (available)'), 'qty_available');
  });

  it('strips a leading byte order mark', () => {
    assert.equal(normaliseHeader('\uFEFFEAN'), 'ean');
  });

  it('returns empty string for a blank header cell', () => {
    assert.equal(normaliseHeader('   '), '');
    assert.equal(normaliseHeader('---'), '');
  });
});

describe('parseCsvLine / parseCsv', () => {
  it('respects quoted fields containing commas', () => {
    assert.deepEqual(
      parseCsvLine('5014765110831,"TEW Chef Knife, 6 inch",12'),
      ['5014765110831', 'TEW Chef Knife, 6 inch', '12'],
    );
  });

  it('unescapes doubled quotes', () => {
    assert.deepEqual(
      parseCsvLine('1,"TEW Chef Knife 6""/ 15cm",3'),
      ['1', 'TEW Chef Knife 6"/ 15cm', '3'],
    );
  });

  it('strips a leading byte order mark from the file', () => {
    const { header } = parseCsv('\uFEFFean,qty\n5014765110831,4');
    assert.deepEqual(header, ['ean', 'qty']);
  });

  it('skips blank lines', () => {
    const { rows } = parseCsv('ean,qty\n5014765110831,4\n\n5014765111852,6\n');
    assert.equal(rows.length, 2);
  });

  it('throws on an empty file', () => {
    assert.throws(() => parseCsv(''), /CSV is empty/);
  });
});

describe('parseQuantity', () => {
  it('distinguishes blank (undefined) from zero', () => {
    assert.equal(parseQuantity(''), undefined);
    assert.equal(parseQuantity('   '), undefined);
    assert.equal(parseQuantity('#N/A'), undefined);
    assert.equal(parseQuantity('-'), undefined);
    assert.equal(parseQuantity('0'), 0);
  });

  it('accepts thousands separators and a spreadsheet trailing .0', () => {
    assert.equal(parseQuantity('1,782'), 1782);
    assert.equal(parseQuantity('12.0'), 12);
    assert.equal(parseQuantity('2,400.00'), 2400);
  });

  it('returns null for anything that is not a whole number', () => {
    assert.equal(parseQuantity('12.5'), null);
    assert.equal(parseQuantity('twelve'), null);
    assert.equal(parseQuantity('12 units'), null);
    assert.equal(parseQuantity('n/a'), null);
  });

  it('parses a negative so the caller can reject it with a real number', () => {
    assert.equal(parseQuantity('-4'), -4);
  });
});

describe('mapHeaders — the pinned contract', () => {
  it('maps the canonical layout to itself', () => {
    const { mapping, unmappedHeaders } = mapHeaders(CANONICAL_HEADER.split(','));
    for (const col of CANONICAL_COLUMNS) {
      assert.notEqual(mapping[col], undefined, `${col} should be mapped`);
    }
    assert.deepEqual(unmappedHeaders, []);
  });

  it('requires only ean and on_hand_quantity', () => {
    assert.deepEqual([...REQUIRED_COLUMNS], ['ean', 'on_hand_quantity']);
    const { mapping } = mapHeaders(['Barcode', 'Total Stock', 'Reserved']);
    assert.equal(mapping.ean, 0);
    assert.equal(mapping.on_hand_quantity, 1);
    assert.equal(mapping.reserved_quantity, 2);
  });

  it('accepts the 3PL spellings via the alias table', () => {
    const { mapping } = mapHeaders([
      'EAN Barcode', 'Amazon ASIN', 'Client SKU', 'Item Description',
      'Qty On Hand', 'Free Stock', 'Due Out', 'Due In',
    ]);
    assert.equal(mapping.ean, 0);
    assert.equal(mapping.asin, 1);
    assert.equal(mapping.seller_sku, 2);
    assert.equal(mapping.product_name, 3);
    assert.equal(mapping.on_hand_quantity, 4);
    assert.equal(mapping.available_quantity, 5);
    assert.equal(mapping.reserved_quantity, 6);
    assert.equal(mapping.inbound_quantity, 7);
  });

  it('reports headers it does not recognise instead of guessing', () => {
    const { unmappedHeaders } = mapHeaders(['ean', 'on_hand_quantity', 'available', 'Bin Location', 'Last Counted']);
    assert.deepEqual(unmappedHeaders, ['Bin Location', 'Last Counted']);
  });
});

describe('the layout the 3PL actually emits', () => {
  // Verbatim header and rows from Stock SKU Summary.csv (Drive, 2026-08-19).
  // Pinned here because this is the sheet the weekly import reads unattended:
  // if their export drifts, this test is what says so.
  const LP_HEADER =
    'Product,Description,Warehouse,Owner,Status,Qty,Unit,Allocated,Assigned,' +
    'Order In,Due In,Order Out,Due Out,Gross,Net,Stock Level,Group 1,Group 2';

  it('maps Product to ean and Description to product_name', () => {
    const { mapping } = mapHeaders(LP_HEADER.split(','));
    assert.equal(mapping.ean, 0);
    assert.equal(mapping.product_name, 1);
    assert.equal(mapping.on_hand_quantity, 5);
    assert.equal(mapping.inbound_quantity, 10);
    assert.equal(mapping.reserved_quantity, 12);
    assert.equal(mapping.available_quantity, 14);
  });

  it('leaves Allocated unmapped, because Due Out is the whole commitment', () => {
    // Due Out is the whole commitment; Allocated is a subset of it. Reserving
    // only Allocated would have overstated what was free to ship on 26 of the
    // 96 lines in that export.
    const { unmappedHeaders } = mapHeaders(LP_HEADER.split(','));
    assert.ok(unmappedHeaders.includes('Allocated'));
    assert.ok(unmappedHeaders.includes('Assigned'));
    assert.ok(unmappedHeaders.includes('Gross'));
  });

  it('reads a real line so available + reserved reconciles to on hand', () => {
    // 5060784490072: Qty 673, Allocated 120, Assigned 72, Due In 2976,
    // Due Out 192, Gross 3457, Net 481.
    const res = parseStockSheet(sheet(
      LP_HEADER,
      '5060784490072,Loaf Tin,LP,RUTHERF,Good,673,EA,120,72,0,2976,0,192,3457,481,Within Range,BAKEWARE,',
    ));
    assert.deepEqual(res.errors, []);
    const r = res.rows[0]!;
    assert.equal(r.on_hand_quantity, 673);
    assert.equal(r.reserved_quantity, 192);
    assert.equal(r.available_quantity, 481);
    assert.equal(r.inbound_quantity, 2976);
    assert.equal(r.available_quantity + r.reserved_quantity, r.on_hand_quantity);
    assert.equal(r.product_name, 'Loaf Tin');
    // Reconciles exactly, so the quarantine warning must stay quiet.
    assert.ok(!res.warnings.some((w) => /does not equal on_hand/.test(w)));
  });

  it('floors a negative Net at zero and says how far oversold it is', () => {
    // 5060784490355: nothing on hand, 428 already committed out.
    const res = parseStockSheet(sheet(
      LP_HEADER,
      '5060784490355,Cake Tin,LP,RUTHERF,Good,0,EA,0,0,0,30,0,428,-398,-428,Low,BAKEWARE,',
    ));
    assert.deepEqual(res.errors, []);
    const r = res.rows[0]!;
    assert.equal(r.available_quantity, 0);
    assert.equal(r.on_hand_quantity, 0);
    assert.equal(r.inbound_quantity, 30);
    assert.ok(res.warnings.some((w) => /428 unit\(s\) are committed out beyond what is on hand/.test(w)));
  });
});

describe('mapHeaders — layout drift refuses the import', () => {
  it('names the missing required column and what it found', () => {
    assert.throws(
      () => mapHeaders(['Item Description', 'Qty On Hand', 'Free Stock']),
      (err: unknown) => {
        assert.ok(err instanceof StockSheetLayoutError);
        assert.match(err.message, /missing required column\(s\): ean/);
        assert.match(err.message, /headers found:\s+Item Description, Qty On Hand, Free Stock/);
        assert.match(err.message, /headers wanted:/);
        return true;
      },
    );
  });

  it('refuses when the quantity column itself is missing', () => {
    assert.throws(
      () => mapHeaders(['EAN', 'ASIN', 'Product Name']),
      /missing required column\(s\): on_hand_quantity/,
    );
  });

  it('refuses when two headers claim the same quantity column', () => {
    // "Qty" and "Total Stock" both mean on-hand. Picking one silently is the
    // wrong-pallet failure this check exists to prevent.
    assert.throws(
      () => mapHeaders(['EAN', 'Qty', 'Total Stock', 'Available']),
      (err: unknown) => {
        assert.ok(err instanceof StockSheetLayoutError);
        assert.match(err.message, /ambiguous/);
        assert.match(err.message, /"Qty" and "Total Stock" both map to on_hand_quantity/);
        return true;
      },
    );
  });
});

describe('parseStockSheet — quantity arithmetic', () => {
  it('takes available straight from the sheet when present', () => {
    const res = parseStockSheet(sheet(
      CANONICAL_HEADER,
      '3289490000043,B01FQSX0U2,WB-KNIFE-01,Steak Knives Black,4,0,4,0',
    ));
    assert.deepEqual(res.errors, []);
    assert.equal(res.rows.length, 1);
    const r = res.rows[0]!;
    assert.equal(r.ean, '3289490000043');
    assert.equal(r.asin, 'B01FQSX0U2');
    assert.equal(r.on_hand_quantity, 4);
    assert.equal(r.available_quantity, 0);
    assert.equal(r.reserved_quantity, 4);
    assert.equal(r.sourceLine, 2);
  });

  it('derives available = on_hand - reserved when the sheet has no available column', () => {
    const res = parseStockSheet(sheet(
      'Barcode,Total Stock,Due Out',
      '3289490003303,12,5',
    ));
    assert.deepEqual(res.errors, []);
    assert.equal(res.rows[0]!.available_quantity, 7);
    assert.ok(res.warnings.some((w) => /deriving available = on_hand - reserved/.test(w)));
  });

  it('refuses a sheet with neither available nor reserved unless told to assume', () => {
    assert.throws(
      () => parseStockSheet(sheet('Barcode,Total Stock', '3289490003303,12')),
      (err: unknown) => {
        assert.ok(err instanceof StockSheetLayoutError);
        assert.match(err.message, /neither an available nor a reserved quantity column/);
        assert.match(err.message, /--assume-all-available/);
        return true;
      },
    );
  });

  it('treats on_hand as available under --assume-all-available, and says so', () => {
    const res = parseStockSheet(
      sheet('Barcode,Total Stock', '3289490003303,12'),
      { assumeAllAvailable: true },
    );
    assert.deepEqual(res.errors, []);
    assert.equal(res.rows[0]!.available_quantity, 12);
    assert.ok(res.warnings.some((w) => /assume-all-available/.test(w)));
  });

  it('defaults a missing inbound column to zero', () => {
    const res = parseStockSheet(sheet(
      'EAN,Qty On Hand,Free Stock,Allocated',
      '5014765110831,12,0,12',
    ));
    assert.equal(res.rows[0]!.inbound_quantity, 0);
  });

  it('warns but does not refuse when available + reserved misses on_hand', () => {
    const res = parseStockSheet(sheet(
      'EAN,Total Stock,Available,Reserved',
      '5014765111852,10,6,2',
    ));
    assert.deepEqual(res.errors, []);
    assert.equal(res.rows.length, 1);
    assert.ok(res.warnings.some((w) => /does not equal on_hand 10/.test(w)));
  });
});

describe('parseStockSheet — row-level refusals', () => {
  it('collects every error rather than stopping at the first', () => {
    const res = parseStockSheet(sheet(
      CANONICAL_HEADER,
      ',B01,SKU1,Thing One,4,0,4,0',
      '12345,B02,SKU2,Thing Two,4,0,4,0',
      '5014765110831,B03,SKU3,Thing Three,twelve,0,0,0',
      '5014765111852,B04,SKU4,Thing Four,-6,0,0,0',
    ));
    assert.equal(res.rows.length, 0);
    assert.equal(res.errors.length, 4);
    assert.match(res.errors[0]!, /line 2: missing ean/);
    assert.match(res.errors[1]!, /line 3: ean "12345" is all digits but 5 long, not 8 to 14/);
    assert.match(res.errors[2]!, /line 4 .*on_hand_quantity "twelve" is not a whole number/);
    assert.match(res.errors[3]!, /line 5 .*cannot be negative/);
  });

  it('skips a non-barcode item code instead of refusing the whole import', () => {
    // The 3PL counts packaging on the same sheet: cartons, bubblewrap, labels.
    // Real stock, but not sellable units and not barcodes, so they are named
    // and dropped rather than taking the sellable lines down with them.
    const res = parseStockSheet(sheet(
      CANONICAL_HEADER,
      '14X14X14,,,14x14x14 CARTON,59,59,0,0',
      'RUTHERF-LABEL,,,Labels,0,0,477,0',
      '5014765110831,B03,SKU3,Thing Three,12,12,0,0',
    ));
    assert.deepEqual(res.errors, []);
    assert.equal(res.rows.length, 1);
    assert.equal(res.rows[0]!.ean, '5014765110831');
    assert.ok(res.warnings.some((w) => /Skipped 2 line\(s\) whose item code is not a barcode/.test(w)));
    assert.ok(res.warnings.some((w) => /14X14X14/.test(w)));
  });

  it('refuses a sheet whose every row is packaging, rather than reporting success', () => {
    const res = parseStockSheet(sheet(
      CANONICAL_HEADER,
      '14X14X14,,,14x14x14 CARTON,59,59,0,0',
    ));
    assert.equal(res.rows.length, 0);
    assert.match(res.errors[0]!, /1 data row\(s\) but none carry a barcode/);
  });

  it('refuses a duplicate ean, naming both lines', () => {
    const res = parseStockSheet(sheet(
      CANONICAL_HEADER,
      '5014765110831,B03,SKU3,Thing,12,12,0,0',
      '5014765110831,B03,SKU3,Thing,4,4,0,0',
    ));
    assert.equal(res.errors.length, 1);
    assert.match(res.errors[0]!, /line 3: ean 5014765110831 already appears on line 2/);
  });

  it('refuses available greater than on_hand', () => {
    const res = parseStockSheet(sheet(
      'EAN,Total Stock,Available,Reserved',
      '5014765110831,4,10,0',
    ));
    assert.equal(res.rows.length, 0);
    assert.match(res.errors[0]!, /available_quantity 10 exceeds on_hand_quantity 4/);
  });

  it('refuses a blank on_hand cell instead of reading it as zero stock', () => {
    const res = parseStockSheet(sheet(
      'EAN,Total Stock,Available',
      '5014765110831,,0',
    ));
    assert.equal(res.rows.length, 0);
    assert.match(res.errors[0]!, /on_hand_quantity is blank/);
  });

  it('refuses a header-only file', () => {
    const res = parseStockSheet(CANONICAL_HEADER);
    assert.equal(res.rows.length, 0);
    assert.match(res.errors[0]!, /no data rows/);
  });
});

describe('parseStockSheet — optional identity columns', () => {
  it('leaves asin, seller_sku and product_name null when absent', () => {
    const res = parseStockSheet(sheet(
      'Barcode,Total Stock,Available',
      '5014765110831,12,12',
    ));
    const r = res.rows[0]!;
    assert.equal(r.asin, null);
    assert.equal(r.seller_sku, null);
    assert.equal(r.product_name, null);
  });

  it('treats blank and #N/A identity cells as null', () => {
    const res = parseStockSheet(sheet(
      CANONICAL_HEADER,
      '5014765110831,#N/A, ,Thing,12,12,0,0',
    ));
    const r = res.rows[0]!;
    assert.equal(r.asin, null);
    assert.equal(r.seller_sku, null);
    assert.equal(r.product_name, 'Thing');
  });
});
