// ============================================================================
// Warehouse (3PL) stock-sheet parser.
//
// Pure functions only, so the whole column-mapping decision is unit-testable
// without a database or a file. src/cli/import-warehouse-stock.ts is the only
// caller.
//
// Why this file is fussy about headers: the 3PL sends a spreadsheet export
// whose column names change without notice. A quantity column that silently
// maps to the wrong target ships the wrong pallet. So every header is
// normalised, matched against an explicit alias table, and any ambiguity or
// missing required column refuses the whole import with a message naming the
// headers we got and the ones we needed.
// ============================================================================

/** The columns brain.warehouse_inventory_snapshot accepts from an operator sheet. */
export const CANONICAL_COLUMNS = [
  'ean',
  'asin',
  'seller_sku',
  'product_name',
  'on_hand_quantity',
  'available_quantity',
  'reserved_quantity',
  'inbound_quantity',
] as const;

export type CanonicalColumn = (typeof CANONICAL_COLUMNS)[number];

/**
 * Columns the sheet MUST carry. Everything else is optional and either
 * derived, resolved from brain.sku_master, or defaulted to 0.
 *
 * ean is the natural key (a 3PL counts barcodes, not marketplace SKUs).
 * on_hand_quantity is the physical count, which is the one number the sheet
 * exists to communicate.
 */
export const REQUIRED_COLUMNS: readonly CanonicalColumn[] = ['ean', 'on_hand_quantity'];

/**
 * Accepted header spellings, keyed by normalised form (see normaliseHeader).
 * Deliberately explicit rather than fuzzy: a near-miss should fail loudly and
 * get a new entry added here on purpose, not be guessed at.
 */
export const COLUMN_ALIASES: Readonly<Record<string, CanonicalColumn>> = {
  // ean
  ean: 'ean',
  ean13: 'ean',
  barcode: 'ean',
  ean_barcode: 'ean',
  product_ean: 'ean',
  item_barcode: 'ean',
  gtin: 'ean',
  // "Product" is the 3PL's item code, not a name: their export pairs it with
  // a separate "Description" column that holds the name. Every spelling that
  // means "name" is already covered under product_name below, so a sheet that
  // puts a name in "Product" AND carries a barcode column now trips the
  // collision check rather than mapping quietly to the wrong target.
  product: 'ean',
  product_code: 'ean',
  item_code: 'ean',

  // asin
  asin: 'asin',
  amazon_asin: 'asin',

  // seller_sku
  seller_sku: 'seller_sku',
  sku: 'seller_sku',
  sku_code: 'seller_sku',
  merchant_sku: 'seller_sku',
  msku: 'seller_sku',
  client_sku: 'seller_sku',
  customer_sku: 'seller_sku',

  // product_name
  product_name: 'product_name',
  product_description: 'product_name',
  description: 'product_name',
  item_name: 'product_name',
  item_description: 'product_name',
  title: 'product_name',

  // on_hand_quantity
  on_hand_quantity: 'on_hand_quantity',
  on_hand_qty: 'on_hand_quantity',
  on_hand: 'on_hand_quantity',
  onhand: 'on_hand_quantity',
  qty_on_hand: 'on_hand_quantity',
  quantity_on_hand: 'on_hand_quantity',
  total_quantity: 'on_hand_quantity',
  total_qty: 'on_hand_quantity',
  total_stock: 'on_hand_quantity',
  stock: 'on_hand_quantity',
  stock_qty: 'on_hand_quantity',
  stock_quantity: 'on_hand_quantity',
  physical_stock: 'on_hand_quantity',
  qty: 'on_hand_quantity',
  quantity: 'on_hand_quantity',

  // available_quantity
  available_quantity: 'available_quantity',
  available_qty: 'available_quantity',
  available: 'available_quantity',
  qty_available: 'available_quantity',
  quantity_available: 'available_quantity',
  free_stock: 'available_quantity',
  unallocated: 'available_quantity',
  unallocated_stock: 'available_quantity',
  sellable: 'available_quantity',
  sellable_quantity: 'available_quantity',
  // The 3PL's "Net" column is on-hand minus everything committed out, i.e.
  // exactly what is free to ship to FBA. It goes negative when more is
  // committed than is physically held; parseStockSheet floors that at 0.
  net: 'available_quantity',
  net_qty: 'available_quantity',
  net_stock: 'available_quantity',
  net_quantity: 'available_quantity',

  // reserved_quantity
  reserved_quantity: 'reserved_quantity',
  reserved_qty: 'reserved_quantity',
  reserved: 'reserved_quantity',
  qty_reserved: 'reserved_quantity',
  quantity_reserved: 'reserved_quantity',
  // "Due Out" is the 3PL's total committed-out figure, and it is the one
  // their own arithmetic uses: Net = Qty - Due Out held on all 96 lines of
  // the 2026-08-19 export. Their "Allocated" column is a subset of it,
  // usually Due Out = Allocated + Assigned (92 of those 96 lines), so
  // "allocated" is deliberately NOT an alias: it differed from Due Out on 26
  // lines and would have overstated what was free to ship to FBA. The 4
  // lines where even the subset rule breaks make the point hardest, reading
  // Allocated 0 and Assigned 0 against several hundred units of Due Out.
  due_out: 'reserved_quantity',
  committed: 'reserved_quantity',
  committed_out: 'reserved_quantity',
  picked: 'reserved_quantity',

  // inbound_quantity
  inbound_quantity: 'inbound_quantity',
  inbound_qty: 'inbound_quantity',
  inbound: 'inbound_quantity',
  qty_inbound: 'inbound_quantity',
  quantity_inbound: 'inbound_quantity',
  incoming: 'inbound_quantity',
  incoming_stock: 'inbound_quantity',
  on_order: 'inbound_quantity',
  expected: 'inbound_quantity',
  due_in: 'inbound_quantity',
};

/** One parsed sheet row, ready to upsert. asin/seller_sku may still be null. */
export interface WarehouseStockRow {
  ean: string;
  asin: string | null;
  seller_sku: string | null;
  product_name: string | null;
  on_hand_quantity: number;
  available_quantity: number;
  reserved_quantity: number;
  inbound_quantity: number;
  /** 1-based row number in the source file, header included. For error text. */
  sourceLine: number;
}

export interface ParseOptions {
  /**
   * Treat every on-hand unit as available when the sheet carries neither an
   * available column nor a reserved column. Off by default: guessing that
   * everything is shippable is precisely how a reserved pallet gets promised
   * to Amazon.
   */
  assumeAllAvailable?: boolean;
}

export interface ParseResult {
  rows: WarehouseStockRow[];
  /** Anything here refuses the entire import. Nothing partial lands. */
  errors: string[];
  /** Reported and logged, but does not block the import. */
  warnings: string[];
  /** Canonical column to its 0-based position in the sheet header. */
  mapping: Partial<Record<CanonicalColumn, number>>;
  /** Sheet headers that matched no alias. Reported so drift is visible. */
  unmappedHeaders: string[];
}

// ----------------------------------------------------------------------------
// CSV reading. Hand-rolled, same shape as import-purchase-orders.ts: quoted
// fields with embedded commas and doubled quotes, no external dependency.
// ----------------------------------------------------------------------------
export function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (c === ',' && !inQuotes) {
      out.push(cur);
      cur = '';
    } else {
      cur += c;
    }
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

export function parseCsv(content: string): { header: string[]; rows: string[][] } {
  const stripped = content.charCodeAt(0) === 0xFEFF ? content.slice(1) : content;
  const lines = stripped.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) throw new Error('CSV is empty');
  return { header: parseCsvLine(lines[0]!), rows: lines.slice(1).map(parseCsvLine) };
}

/**
 * Fold a sheet header into the form COLUMN_ALIASES is keyed on: lowercase,
 * any run of non-alphanumerics becomes a single underscore, edges trimmed.
 * So "On Hand Qty", "on-hand-qty" and "ON_HAND_QTY " all reach on_hand_qty.
 */
export function normaliseHeader(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export class StockSheetLayoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StockSheetLayoutError';
  }
}

/**
 * Map sheet headers onto canonical columns.
 *
 * Throws StockSheetLayoutError when the layout has drifted in a way that
 * cannot be resolved safely:
 *   - a required column is absent,
 *   - two different headers both claim the same canonical column.
 * Both messages name the headers found and the headers wanted, because the
 * operator fixing this is looking at the spreadsheet, not at this file.
 */
export function mapHeaders(header: string[]): {
  mapping: Partial<Record<CanonicalColumn, number>>;
  unmappedHeaders: string[];
} {
  const mapping: Partial<Record<CanonicalColumn, number>> = {};
  const claimedBy: Partial<Record<CanonicalColumn, string>> = {};
  const unmappedHeaders: string[] = [];
  const collisions: string[] = [];

  header.forEach((raw, i) => {
    const key = normaliseHeader(raw);
    if (key === '') return;
    const canonical = COLUMN_ALIASES[key];
    if (!canonical) {
      unmappedHeaders.push(raw.trim());
      return;
    }
    const prior = claimedBy[canonical];
    if (prior !== undefined) {
      collisions.push(`"${prior}" and "${raw.trim()}" both map to ${canonical}`);
      return;
    }
    claimedBy[canonical] = raw.trim();
    mapping[canonical] = i;
  });

  if (collisions.length > 0) {
    throw new StockSheetLayoutError(
      'Stock sheet layout is ambiguous, refusing to guess:\n' +
      collisions.map((c) => `  ${c}`).join('\n') +
      `\n  headers found: ${header.map((h) => h.trim()).join(', ')}` +
      '\n  Rename or delete one of each pair so a single column feeds each quantity.',
    );
  }

  const missing = REQUIRED_COLUMNS.filter((c) => mapping[c] === undefined);
  if (missing.length > 0) {
    throw new StockSheetLayoutError(
      `Stock sheet is missing required column(s): ${missing.join(', ')}.\n` +
      `  headers found:  ${header.map((h) => h.trim()).join(', ')}\n` +
      `  headers wanted: ${CANONICAL_COLUMNS.join(', ')} ` +
      `(required: ${REQUIRED_COLUMNS.join(', ')})\n` +
      '  Accepted spellings are listed in COLUMN_ALIASES in ' +
      'src/lib/warehouse/stock-sheet.ts. Add the alias there rather than ' +
      'renaming columns by hand every week.',
    );
  }

  return { mapping, unmappedHeaders };
}

function isBlank(v: string | undefined): boolean {
  if (v === undefined || v === null) return true;
  const t = v.trim();
  return t === '' || t === '#N/A' || t === '-';
}

function pickText(row: string[], idx: number | undefined): string | null {
  if (idx === undefined) return null;
  const v = row[idx];
  return isBlank(v) ? null : v!.trim();
}

/**
 * Quantities only. Tolerates thousands separators and a trailing ".0" from a
 * spreadsheet export, but rejects anything else rather than coercing it to 0.
 * Returns undefined when the cell is blank so the caller can tell "absent"
 * from "zero".
 */
export function parseQuantity(v: string | undefined): number | null | undefined {
  if (isBlank(v)) return undefined;
  const cleaned = v!.trim().replace(/,/g, '');
  if (!/^-?\d+(\.0+)?$/.test(cleaned)) return null;
  return Math.trunc(Number(cleaned));
}

/**
 * Parse a whole stock sheet. Never throws for row-level problems: those land
 * in `errors` so the CLI can report all of them at once and then refuse.
 * Layout drift still throws StockSheetLayoutError, because there is nothing
 * row-level left to say once the columns are wrong.
 */
export function parseStockSheet(content: string, opts: ParseOptions = {}): ParseResult {
  const { header, rows: rawRows } = parseCsv(content);
  const { mapping, unmappedHeaders } = mapHeaders(header);

  const errors: string[] = [];
  const warnings: string[] = [];
  const rows: WarehouseStockRow[] = [];
  const seenEans = new Map<string, number>();
  /** Non-barcode item codes (packaging, consumables), reported in one warning. */
  const skippedNonBarcode: string[] = [];

  const hasAvailable = mapping.available_quantity !== undefined;
  const hasReserved = mapping.reserved_quantity !== undefined;

  if (!hasAvailable && !hasReserved && !opts.assumeAllAvailable) {
    throw new StockSheetLayoutError(
      'Stock sheet carries neither an available nor a reserved quantity column, ' +
      'so how much of the on-hand count is shippable to FBA is unknown.\n' +
      `  headers found: ${header.map((h) => h.trim()).join(', ')}\n` +
      '  Add one of those columns, or re-run with --assume-all-available if ' +
      'the 3PL has confirmed nothing is reserved.',
    );
  }
  if (!hasAvailable && hasReserved) {
    warnings.push(
      'No available quantity column; deriving available = on_hand - reserved ' +
      '(matches the definition on brain.warehouse_inventory_snapshot).',
    );
  }
  if (!hasAvailable && !hasReserved && opts.assumeAllAvailable) {
    warnings.push(
      '--assume-all-available: every on-hand unit is being recorded as shippable ' +
      'to FBA. Confirm with the 3PL before acting on the plan this feeds.',
    );
  }
  if (unmappedHeaders.length > 0) {
    warnings.push(`Ignored ${unmappedHeaders.length} unrecognised column(s): ${unmappedHeaders.join(', ')}`);
  }

  rawRows.forEach((row, i) => {
    const line = i + 2; // 1-based, header is line 1.

    const ean = pickText(row, mapping.ean);
    if (!ean) {
      errors.push(`line ${line}: missing ean`);
      return;
    }
    if (!/^\d+$/.test(ean)) {
      // Not a barcode at all. The 3PL counts packaging and loose components
      // (cartons, bubblewrap, labels) on the same sheet under codes like
      // "14X14X14" or "RUTHERF-LABEL". They are real stock but they are not
      // sellable units, they have no ASIN, and brain.warehouse_inventory_snapshot
      // keys on ean, so they are skipped, and named, rather than forced into
      // an ean column where they would pollute inventory analytics.
      skippedNonBarcode.push(`line ${line}: "${ean}"`);
      return;
    }
    if (ean.length < 8 || ean.length > 14) {
      // All digits but the wrong length is a mistyped barcode, not a
      // packaging code. That still refuses the import.
      errors.push(`line ${line}: ean "${ean}" is all digits but ${ean.length} long, not 8 to 14`);
      return;
    }
    const priorLine = seenEans.get(ean);
    if (priorLine !== undefined) {
      errors.push(`line ${line}: ean ${ean} already appears on line ${priorLine} (the two rows would collapse to one)`);
      return;
    }
    seenEans.set(ean, line);

    const quantities: Partial<Record<CanonicalColumn, number>> = {};
    let quantityBad = false;
    for (const col of ['on_hand_quantity', 'available_quantity', 'reserved_quantity', 'inbound_quantity'] as const) {
      const idx = mapping[col];
      if (idx === undefined) continue;
      const parsed = parseQuantity(row[idx]);
      if (parsed === null) {
        errors.push(`line ${line} (ean ${ean}): ${col} "${row[idx] ?? ''}" is not a whole number`);
        quantityBad = true;
        continue;
      }
      if (parsed === undefined) continue;
      if (parsed < 0) {
        if (col === 'available_quantity') {
          // A negative free-stock figure is the 3PL saying more units are
          // committed out than are physically on the shelf. That is a real
          // state, not a corrupt cell, so it floors at zero (nothing is
          // shippable) and is reported rather than refusing the import.
          warnings.push(
            `line ${line} (ean ${ean}): available is ${parsed}, so ${Math.abs(parsed)} unit(s) ` +
            'are committed out beyond what is on hand. Recorded as 0 available.',
          );
          quantities[col] = 0;
          continue;
        }
        errors.push(`line ${line} (ean ${ean}): ${col} is ${parsed}, quantities cannot be negative`);
        quantityBad = true;
        continue;
      }
      quantities[col] = parsed;
    }
    if (quantityBad) return;

    const onHand = quantities.on_hand_quantity;
    if (onHand === undefined) {
      errors.push(`line ${line} (ean ${ean}): on_hand_quantity is blank`);
      return;
    }
    const reserved = quantities.reserved_quantity ?? 0;
    const inbound = quantities.inbound_quantity ?? 0;

    let available: number;
    if (quantities.available_quantity !== undefined) {
      available = quantities.available_quantity;
    } else if (hasReserved) {
      available = Math.max(0, onHand - reserved);
    } else {
      available = onHand;
    }

    if (available > onHand) {
      errors.push(`line ${line} (ean ${ean}): available_quantity ${available} exceeds on_hand_quantity ${onHand}`);
      return;
    }
    if (hasAvailable && hasReserved && available + reserved !== onHand) {
      const gap = onHand - available - reserved;
      warnings.push(
        `line ${line} (ean ${ean}): available ${available} + reserved ${reserved} ` +
        `does not equal on_hand ${onHand} (difference ${gap} units, ` +
        (gap > 0
          ? 'likely quarantine or damages at the 3PL)'
          : 'more is committed out than is on hand)'),
      );
    }

    rows.push({
      ean,
      asin: pickText(row, mapping.asin),
      seller_sku: pickText(row, mapping.seller_sku),
      product_name: pickText(row, mapping.product_name),
      on_hand_quantity: onHand,
      available_quantity: available,
      reserved_quantity: reserved,
      inbound_quantity: inbound,
      sourceLine: line,
    });
  });

  if (skippedNonBarcode.length > 0) {
    warnings.push(
      `Skipped ${skippedNonBarcode.length} line(s) whose item code is not a barcode ` +
      '(3PL packaging and consumables, which carry no ASIN and are not sellable units): ' +
      skippedNonBarcode.slice(0, 10).join(', ') +
      (skippedNonBarcode.length > 10 ? ` and ${skippedNonBarcode.length - 10} more` : ''),
    );
  }

  if (rows.length === 0 && errors.length === 0) {
    errors.push(
      skippedNonBarcode.length > 0
        ? `Stock sheet has ${skippedNonBarcode.length} data row(s) but none carry a barcode.`
        : 'Stock sheet has a valid header but no data rows.',
    );
  }

  return { rows, errors, warnings, mapping, unmappedHeaders };
}
