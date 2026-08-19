// ============================================================================
// forecast-override-csv.test.ts
//
// Covers src/lib/forecast/override-csv.ts: the parser behind
// `npm run import-forecast-override`, and resolveOverride, the precedence rule
// the SQL view implements in parallel.
//
// Why each case exists:
//   - An override is a person overruling the model, and it changes a purchase
//     quantity. Every validation rule here has a failure mode that is silent
//     if the rule is missing: a multiplier typed where units were meant, a
//     mid-month date whose month is anyone's guess, an expiry that lapsed
//     months ago still bending next week's buy.
//   - The errors must be COLLECTED, not thrown one at a time. An operator
//     fixing a spreadsheet needs the whole list; a parser that dies on the
//     first fault makes them re-run the import once per typo.
//   - The expiry boundary is asserted from both sides, with "today" injected.
//     A parser that called Date.now() could not be tested at all, and the
//     off-by-one (expires TODAY: does it still apply?) is exactly the bug that
//     would otherwise ship.
//   - resolveOverride is asserted to be deterministic across repeated calls
//     and across input order. Two systems (this and the SQL view) must agree
//     on which single override wins, and "whichever the database returned
//     first" is not agreement.
//   - A multiplier of 0 must resolve to a real override. A falsy-value check
//     anywhere in the chain would drop it, and "zero this SKU in January"
//     would silently become "no override".
//
// Node's built-in test runner, no jest/vitest dep. Run via:
//   npm test
// ============================================================================

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  OVERRIDE_CSV_COLUMNS,
  OverrideCsvHeaderError,
  parseOverrideCsv,
  resolveOverride,
  detectOverlaps,
  isIsoDate,
  isFirstOfMonth,
  type OverrideCsvColumn,
  type ResolvableOverride,
  type ForecastCell,
} from '../../src/lib/forecast/override-csv.js';

const TODAY = '2026-08-17';
const HEADER = OVERRIDE_CSV_COLUMNS.join(',');

const BASE: Record<OverrideCsvColumn, string> = {
  scope: 'sku',
  scope_value: '5014765110831',
  market: 'uk',
  month_from: '2026-10-01',
  month_to: '2026-12-01',
  mode: 'multiplier',
  value: '1.4',
  reason: 'Christmas uplift agreed at the buy meeting',
  created_by: 'Jo',
  expires_on: '2027-01-31',
};

/** One CSV data line, BASE with the named cells replaced. */
function line(overrides: Partial<Record<OverrideCsvColumn, string>> = {}): string {
  return OVERRIDE_CSV_COLUMNS.map((c) => overrides[c] ?? BASE[c]).join(',');
}

function csv(...dataLines: string[]): string {
  return [HEADER, ...dataLines].join('\n');
}

/** Assert that at least one error mentions the given fragment. */
function assertErrorMatching(errors: string[], fragment: string | RegExp): void {
  const re = typeof fragment === 'string' ? new RegExp(fragment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : fragment;
  assert.ok(
    errors.some((e) => re.test(e)),
    `no error matched ${re}\n  errors were:\n    ${errors.join('\n    ')}`,
  );
}

// ----------------------------------------------------------------------------

describe('isIsoDate / isFirstOfMonth', () => {
  it('accepts real dates and rejects impossible ones', () => {
    assert.equal(isIsoDate('2026-08-17'), true);
    assert.equal(isIsoDate('2024-02-29'), true);    // leap year
    assert.equal(isIsoDate('2026-02-29'), false);   // not a leap year
    assert.equal(isIsoDate('2026-02-30'), false);
    assert.equal(isIsoDate('2026-13-01'), false);
    assert.equal(isIsoDate('2026-00-01'), false);
    assert.equal(isIsoDate('2026-8-1'), false);     // must be zero-padded
    assert.equal(isIsoDate('17/08/2026'), false);
    assert.equal(isIsoDate(''), false);
  });

  it('only the first of a month is a month', () => {
    assert.equal(isFirstOfMonth('2026-10-01'), true);
    assert.equal(isFirstOfMonth('2026-10-15'), false);
    assert.equal(isFirstOfMonth('2026-10-31'), false);
    assert.equal(isFirstOfMonth('2026-02-01'), true);
    assert.equal(isFirstOfMonth('2026-13-01'), false);
  });
});

describe('parseOverrideCsv: the happy path', () => {
  it('parses a valid row into typed fields', () => {
    const { rows, errors } = parseOverrideCsv(csv(line()), TODAY);
    assert.deepEqual(errors, []);
    assert.equal(rows.length, 1);
    const r = rows[0]!;
    assert.equal(r.scope, 'sku');
    assert.equal(r.scope_value, '5014765110831');
    assert.equal(r.market, 'uk');
    assert.equal(r.month_from, '2026-10-01');
    assert.equal(r.month_to, '2026-12-01');
    assert.equal(r.mode, 'multiplier');
    assert.equal(r.value, 1.4);
    assert.equal(typeof r.value, 'number');
    assert.equal(r.created_by, 'Jo');
    assert.equal(r.expires_on, '2027-01-31');
    assert.equal(r.sourceLine, 2);
  });

  it('accepts a single-month range (month_to equals month_from)', () => {
    const { rows, errors } = parseOverrideCsv(
      csv(line({ month_from: '2026-11-01', month_to: '2026-11-01' })), TODAY,
    );
    assert.deepEqual(errors, []);
    assert.equal(rows.length, 1);
  });

  it('accepts scope=market with scope_value "*"', () => {
    const { rows, errors } = parseOverrideCsv(
      csv(line({ scope: 'market', scope_value: '*', market: 'de' })), TODAY,
    );
    assert.deepEqual(errors, []);
    assert.equal(rows[0]!.scope, 'market');
  });

  it('accepts absolute_units when the scope is sku', () => {
    const { rows, errors } = parseOverrideCsv(
      csv(line({ mode: 'absolute_units', value: '400' })), TODAY,
    );
    assert.deepEqual(errors, []);
    assert.equal(rows[0]!.mode, 'absolute_units');
    assert.equal(rows[0]!.value, 400);
  });

  it('accepts a value of 0 (zeroing a forecast is a real instruction)', () => {
    const { rows, errors } = parseOverrideCsv(csv(line({ value: '0' })), TODAY);
    assert.deepEqual(errors, []);
    assert.equal(rows[0]!.value, 0);
  });

  it('handles a BOM, CRLF endings, blank lines, and a quoted reason', () => {
    const content = '\uFEFF' + [
      HEADER,
      '',
      line({ reason: '"Air fryer range launch, agreed with Miia"' }),
    ].join('\r\n');
    const { rows, errors } = parseOverrideCsv(content, TODAY);
    assert.deepEqual(errors, []);
    assert.equal(rows[0]!.reason, 'Air fryer range launch, agreed with Miia');
    // Line 1 header, line 2 blank, line 3 data. Blank lines still count, so
    // the number in an error message matches the operator's spreadsheet.
    assert.equal(rows[0]!.sourceLine, 3);
  });

  it('does not care about column order, only column names', () => {
    const reordered: OverrideCsvColumn[] = [
      'market', 'scope', 'scope_value', 'mode', 'value', 'month_from',
      'month_to', 'expires_on', 'reason', 'created_by',
    ];
    const content = [
      reordered.join(','),
      reordered.map((c) => BASE[c]).join(','),
    ].join('\n');
    const { rows, errors } = parseOverrideCsv(content, TODAY);
    assert.deepEqual(errors, []);
    assert.equal(rows[0]!.scope_value, '5014765110831');
    assert.equal(rows[0]!.value, 1.4);
  });
});

describe('parseOverrideCsv: header contract', () => {
  it('throws on a missing column rather than guessing', () => {
    const cols = OVERRIDE_CSV_COLUMNS.filter((c) => c !== 'expires_on');
    const content = [cols.join(','), cols.map((c) => BASE[c]).join(',')].join('\n');
    assert.throws(() => parseOverrideCsv(content, TODAY), OverrideCsvHeaderError);
  });

  it('throws on an unrecognised column', () => {
    const content = [`${HEADER},notes`, `${line()},hello`].join('\n');
    assert.throws(() => parseOverrideCsv(content, TODAY), OverrideCsvHeaderError);
  });

  it('throws on an empty file', () => {
    assert.throws(() => parseOverrideCsv('', TODAY), OverrideCsvHeaderError);
  });

  it('reports a header-only file as an error, not as a silent no-op', () => {
    const { rows, errors } = parseOverrideCsv(HEADER, TODAY);
    assert.equal(rows.length, 0);
    assert.equal(errors.length, 1);
    assertErrorMatching(errors, 'no data rows');
  });

  it('refuses a bad "today" outright (the caller must inject a real date)', () => {
    assert.throws(() => parseOverrideCsv(csv(line()), 'not-a-date'), /today/);
  });
});

describe('parseOverrideCsv: each rule rejects', () => {
  it('rejects an unknown scope', () => {
    const { rows, errors } = parseOverrideCsv(csv(line({ scope: 'category' })), TODAY);
    assert.equal(rows.length, 0);
    assertErrorMatching(errors, 'scope "category"');
  });

  it('rejects a market outside uk | usa | de | eu_rest', () => {
    const { errors } = parseOverrideCsv(csv(line({ market: 'fr' })), TODAY);
    assertErrorMatching(errors, 'market "fr"');
  });

  it('rejects the legacy market keys eu and ukw', () => {
    // brain.demand_forecast still holds them, but they are a different axis.
    // Accepting one here would mix the axes and double-count Germany.
    assertErrorMatching(parseOverrideCsv(csv(line({ market: 'eu' })), TODAY).errors, 'market "eu"');
    assertErrorMatching(parseOverrideCsv(csv(line({ market: 'ukw' })), TODAY).errors, 'market "ukw"');
  });

  it('rejects an unknown mode', () => {
    const { errors } = parseOverrideCsv(csv(line({ mode: 'percent' })), TODAY);
    assertErrorMatching(errors, 'mode "percent"');
  });

  it('rejects absolute_units with scope=brand', () => {
    // "Set the whole brand to 400 units" has no defensible split across SKUs.
    const { rows, errors } = parseOverrideCsv(
      csv(line({ scope: 'brand', scope_value: 'Wrenbury', mode: 'absolute_units', value: '400' })),
      TODAY,
    );
    assert.equal(rows.length, 0);
    assertErrorMatching(errors, 'absolute_units is only legal with scope=sku');
  });

  it('rejects absolute_units with scope=market', () => {
    const { errors } = parseOverrideCsv(
      csv(line({ scope: 'market', scope_value: '*', mode: 'absolute_units', value: '400' })),
      TODAY,
    );
    assertErrorMatching(errors, 'absolute_units is only legal with scope=sku');
  });

  it('rejects a month_from that is not the first of a month', () => {
    const { rows, errors } = parseOverrideCsv(csv(line({ month_from: '2026-10-15' })), TODAY);
    assert.equal(rows.length, 0);
    assertErrorMatching(errors, 'month_from "2026-10-15" must be the first day of a month');
  });

  it('rejects a month_to that is not the first of a month', () => {
    const { errors } = parseOverrideCsv(csv(line({ month_to: '2026-12-31' })), TODAY);
    assertErrorMatching(errors, 'month_to "2026-12-31" must be the first day of a month');
  });

  it('rejects an impossible calendar date', () => {
    const { errors } = parseOverrideCsv(csv(line({ month_from: '2026-13-01' })), TODAY);
    assertErrorMatching(errors, 'month_from "2026-13-01"');
  });

  it('rejects month_to before month_from', () => {
    const { rows, errors } = parseOverrideCsv(
      csv(line({ month_from: '2026-12-01', month_to: '2026-10-01' })), TODAY,
    );
    assert.equal(rows.length, 0);
    assertErrorMatching(errors, 'month_to 2026-10-01 is before month_from 2026-12-01');
  });

  it('rejects a negative value', () => {
    const { rows, errors } = parseOverrideCsv(csv(line({ value: '-1' })), TODAY);
    assert.equal(rows.length, 0);
    assertErrorMatching(errors, 'value -1 is negative');
  });

  it('rejects a non-numeric value rather than coercing it to 0', () => {
    const { errors } = parseOverrideCsv(csv(line({ value: '1.4x' })), TODAY);
    assertErrorMatching(errors, 'value "1.4x" is not a number');
  });

  it('rejects an empty reason', () => {
    const { errors } = parseOverrideCsv(csv(line({ reason: '' })), TODAY);
    assertErrorMatching(errors, 'reason is empty');
  });

  it('rejects an empty created_by', () => {
    const { errors } = parseOverrideCsv(csv(line({ created_by: '' })), TODAY);
    assertErrorMatching(errors, 'created_by is empty');
  });

  it('rejects an empty expires_on (every override must expire)', () => {
    const { errors } = parseOverrideCsv(csv(line({ expires_on: '' })), TODAY);
    assertErrorMatching(errors, 'expires_on is empty');
  });

  it('rejects an unparseable expires_on', () => {
    const { errors } = parseOverrideCsv(csv(line({ expires_on: '31/01/2027' })), TODAY);
    assertErrorMatching(errors, 'expires_on "31/01/2027" is not a valid');
  });

  it('rejects an empty scope_value', () => {
    const { errors } = parseOverrideCsv(csv(line({ scope_value: '' })), TODAY);
    assertErrorMatching(errors, 'scope_value is empty');
  });

  it('rejects scope=market with a scope_value other than "*"', () => {
    const { rows, errors } = parseOverrideCsv(
      csv(line({ scope: 'market', scope_value: 'uk' })), TODAY,
    );
    assert.equal(rows.length, 0);
    assertErrorMatching(errors, 'scope=market requires scope_value "*"');
  });

  it('rejects "*" on a sku or brand scope', () => {
    assertErrorMatching(
      parseOverrideCsv(csv(line({ scope: 'sku', scope_value: '*' })), TODAY).errors,
      'cannot use scope_value "*"',
    );
    assertErrorMatching(
      parseOverrideCsv(csv(line({ scope: 'brand', scope_value: '*' })), TODAY).errors,
      'cannot use scope_value "*"',
    );
  });
});

describe('parseOverrideCsv: the expiry boundary', () => {
  it('accepts expires_on equal to today (an override lives out its last day)', () => {
    const { rows, errors } = parseOverrideCsv(csv(line({ expires_on: TODAY })), TODAY);
    assert.deepEqual(errors, []);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.expires_on, TODAY);
  });

  it('rejects expires_on one day before today', () => {
    const yesterday = '2026-08-16';
    const { rows, errors } = parseOverrideCsv(csv(line({ expires_on: yesterday })), TODAY);
    assert.equal(rows.length, 0);
    assertErrorMatching(errors, 'expires_on 2026-08-16 is already in the past');
  });

  it('accepts expires_on tomorrow', () => {
    const { errors } = parseOverrideCsv(csv(line({ expires_on: '2026-08-18' })), TODAY);
    assert.deepEqual(errors, []);
  });
});

describe('parseOverrideCsv: errors are collected, not thrown one at a time', () => {
  it('reports every fault in a single row at once', () => {
    const { rows, errors } = parseOverrideCsv(
      csv(line({
        scope: 'category',
        market: 'fr',
        mode: 'percent',
        month_from: '2026-10-15',
        value: '-3',
        reason: '',
        created_by: '',
        expires_on: '2020-01-01',
      })),
      TODAY,
    );
    assert.equal(rows.length, 0);
    // Seven distinct rules broken, seven distinct complaints. A parser that
    // stopped at the first would need seven runs to surface the same list.
    assert.ok(errors.length >= 7, `expected at least 7 errors, got ${errors.length}: ${errors.join(' | ')}`);
    for (const fragment of ['scope', 'market', 'mode', 'month_from', 'value', 'reason', 'created_by', 'expires_on']) {
      assertErrorMatching(errors, fragment);
    }
  });

  it('reports faults from every bad row, and names each line', () => {
    const { rows, errors } = parseOverrideCsv(
      csv(
        line(),                                 // line 2, valid
        line({ market: 'fr' }),                 // line 3
        line({ mode: 'percent' }),              // line 4
        line({ value: 'abc' }),                 // line 5
      ),
      TODAY,
    );
    assertErrorMatching(errors, 'line 3');
    assertErrorMatching(errors, 'line 4');
    assertErrorMatching(errors, 'line 5');
    assert.equal(errors.some((e) => e.startsWith('line 2')), false);
    // The valid row is still returned, but the CLI refuses the whole import
    // while errors is non-empty. Nothing partial lands.
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.sourceLine, 2);
    assert.ok(errors.length >= 3);
  });

  it('never throws for a row-level problem', () => {
    assert.doesNotThrow(() => parseOverrideCsv(csv(line({ scope: '', market: '', mode: '' })), TODAY));
  });
});

describe('detectOverlaps', () => {
  it('finds two overrides claiming the same thing in overlapping months', () => {
    const { rows } = parseOverrideCsv(
      csv(
        line({ month_from: '2026-10-01', month_to: '2026-12-01' }),
        line({ month_from: '2026-11-01', month_to: '2027-01-01', value: '2.0' }),
      ),
      TODAY,
    );
    assert.equal(rows.length, 2);
    assert.equal(detectOverlaps(rows).length, 1);
  });

  it('does not flag adjacent, non-overlapping ranges', () => {
    const { rows } = parseOverrideCsv(
      csv(
        line({ month_from: '2026-10-01', month_to: '2026-11-01' }),
        line({ month_from: '2026-12-01', month_to: '2027-01-01' }),
      ),
      TODAY,
    );
    assert.deepEqual(detectOverlaps(rows), []);
  });

  it('does not flag the same months in different markets or scopes', () => {
    const { rows } = parseOverrideCsv(
      csv(
        line({ market: 'uk' }),
        line({ market: 'de' }),
        line({ scope: 'brand', scope_value: 'Wrenbury' }),
      ),
      TODAY,
    );
    assert.deepEqual(detectOverlaps(rows), []);
  });
});

// ----------------------------------------------------------------------------
// resolveOverride
// ----------------------------------------------------------------------------

let idCounter = 0;
function candidate(partial: Partial<ResolvableOverride> = {}): ResolvableOverride {
  idCounter++;
  return {
    override_id: `0000000${idCounter}-0000-0000-0000-000000000000`,
    scope: 'sku',
    scope_value: '5014765110831',
    market: 'uk',
    month_from: '2026-10-01',
    month_to: '2026-12-01',
    mode: 'multiplier',
    value: 1.4,
    expires_on: '2027-01-31',
    created_at: '2026-08-01T09:00:00.000Z',
    ...partial,
  };
}

const CELL: ForecastCell = {
  sku: '5014765110831',
  brand: 'Wrenbury',
  market: 'uk',
  month: '2026-11-01',
};

describe('resolveOverride: precedence', () => {
  it('sku beats brand beats market', () => {
    const sku = candidate({ scope: 'sku', scope_value: CELL.sku, value: 1.1 });
    const brand = candidate({ scope: 'brand', scope_value: 'Wrenbury', value: 1.2 });
    const market = candidate({ scope: 'market', scope_value: '*', value: 1.3 });

    assert.equal(resolveOverride([market, brand, sku], CELL, TODAY)?.override_id, sku.override_id);
    assert.equal(resolveOverride([sku, brand, market], CELL, TODAY)?.override_id, sku.override_id);
    assert.equal(resolveOverride([market, brand], CELL, TODAY)?.override_id, brand.override_id);
    assert.equal(resolveOverride([market], CELL, TODAY)?.override_id, market.override_id);
  });

  it('picks exactly one: overrides never stack', () => {
    const sku = candidate({ scope: 'sku', scope_value: CELL.sku, value: 2 });
    const brand = candidate({ scope: 'brand', scope_value: 'Wrenbury', value: 3 });
    const won = resolveOverride([sku, brand], CELL, TODAY);
    // 2, not 6. If these ever multiplied together the forecast would compound
    // every layer an operator added.
    assert.equal(won?.value, 2);
  });

  it('breaks a same-scope tie by created_at, most recent first', () => {
    const older = candidate({ created_at: '2026-08-01T09:00:00.000Z', value: 1.1 });
    const newer = candidate({ created_at: '2026-08-10T09:00:00.000Z', value: 1.9 });
    assert.equal(resolveOverride([older, newer], CELL, TODAY)?.value, 1.9);
    assert.equal(resolveOverride([newer, older], CELL, TODAY)?.value, 1.9);
  });

  it('accepts created_at as a Date as well as a string (pg returns Dates)', () => {
    const older = candidate({ created_at: new Date('2026-08-01T09:00:00.000Z'), value: 1.1 });
    const newer = candidate({ created_at: new Date('2026-08-10T09:00:00.000Z'), value: 1.9 });
    assert.equal(resolveOverride([older, newer], CELL, TODAY)?.value, 1.9);
  });

  it('breaks a created_at tie by the highest override_id', () => {
    const stamp = '2026-08-10T09:00:00.000Z';
    const low = candidate({ override_id: 'aaaaaaaa-0000-0000-0000-000000000000', created_at: stamp, value: 1.1 });
    const high = candidate({ override_id: 'ffffffff-0000-0000-0000-000000000000', created_at: stamp, value: 1.9 });
    assert.equal(resolveOverride([low, high], CELL, TODAY)?.override_id, high.override_id);
    assert.equal(resolveOverride([high, low], CELL, TODAY)?.override_id, high.override_id);
  });

  it('is deterministic across repeated calls and input orderings', () => {
    // The SQL view and this function must agree on the winner. "Whichever the
    // database happened to return first" is not agreement.
    const stamp = '2026-08-10T09:00:00.000Z';
    const a = candidate({ override_id: '11111111-0000-0000-0000-000000000000', created_at: stamp });
    const b = candidate({ override_id: '22222222-0000-0000-0000-000000000000', created_at: stamp });
    const c = candidate({ override_id: '33333333-0000-0000-0000-000000000000', created_at: stamp });
    const orderings = [[a, b, c], [c, b, a], [b, a, c], [c, a, b], [b, c, a], [a, c, b]];
    const winners = new Set<string>();
    for (let pass = 0; pass < 3; pass++) {
      for (const order of orderings) {
        winners.add(resolveOverride(order, CELL, TODAY)!.override_id);
      }
    }
    assert.deepEqual([...winners], ['33333333-0000-0000-0000-000000000000']);
  });
});

describe('resolveOverride: filtering', () => {
  it('ignores an expired override', () => {
    const expired = candidate({ expires_on: '2026-08-16' });
    assert.equal(resolveOverride([expired], CELL, TODAY), null);
  });

  it('applies an override expiring today, and drops it tomorrow', () => {
    const expiringToday = candidate({ expires_on: TODAY });
    assert.equal(resolveOverride([expiringToday], CELL, TODAY)?.override_id, expiringToday.override_id);
    assert.equal(resolveOverride([expiringToday], CELL, '2026-08-18'), null);
  });

  it('lets a live lower-specificity override win over an expired sku one', () => {
    // The expired row must not merely lose the tie-break; it must not be in
    // the running at all, or an old sku override would suppress a current
    // brand one and the cell would get no override.
    const expiredSku = candidate({ scope: 'sku', scope_value: CELL.sku, expires_on: '2026-01-01', value: 3 });
    const liveBrand = candidate({ scope: 'brand', scope_value: 'Wrenbury', value: 1.2 });
    assert.equal(resolveOverride([expiredSku, liveBrand], CELL, TODAY)?.value, 1.2);
  });

  it('returns null for a cell outside the month range, on both sides', () => {
    const c = candidate({ month_from: '2026-10-01', month_to: '2026-12-01' });
    assert.equal(resolveOverride([c], { ...CELL, month: '2026-09-01' }, TODAY), null);
    assert.equal(resolveOverride([c], { ...CELL, month: '2027-01-01' }, TODAY), null);
    // Both ends of the range are inclusive.
    assert.ok(resolveOverride([c], { ...CELL, month: '2026-10-01' }, TODAY));
    assert.ok(resolveOverride([c], { ...CELL, month: '2026-12-01' }, TODAY));
  });

  it('returns null when the market does not match', () => {
    const german = candidate({ market: 'de' });
    assert.equal(resolveOverride([german], CELL, TODAY), null);
    assert.ok(resolveOverride([german], { ...CELL, market: 'de' }, TODAY));
  });

  it('returns null when a sku or brand scope value does not match the cell', () => {
    assert.equal(resolveOverride([candidate({ scope: 'sku', scope_value: '5014765119999' })], CELL, TODAY), null);
    assert.equal(resolveOverride([candidate({ scope: 'brand', scope_value: 'Muldale' })], CELL, TODAY), null);
  });

  it('returns null for an empty candidate list', () => {
    assert.equal(resolveOverride([], CELL, TODAY), null);
  });

  it('ignores a superseded override, matching the view\'s superseded_by IS NULL', () => {
    // The table is append-only, so a corrected override still sits in it. If
    // the resolver counted it, the correction and the mistake would compete on
    // created_at and a same-second pair would be decided by override_id.
    const retired = candidate({ superseded_by: '99999999-0000-0000-0000-000000000000', value: 3 });
    const replacement = candidate({ value: 1.2 });
    assert.equal(resolveOverride([retired], CELL, TODAY), null);
    assert.equal(resolveOverride([retired, replacement], CELL, TODAY)?.value, 1.2);
  });

  it('treats an absent or null superseded_by as live', () => {
    assert.ok(resolveOverride([candidate()], CELL, TODAY));
    assert.ok(resolveOverride([candidate({ superseded_by: null })], CELL, TODAY));
  });
});

describe('resolveOverride: a multiplier of 0 is a value, not an absence', () => {
  it('resolves a 0 multiplier and reports it as present', () => {
    // A falsy check anywhere in the chain (`if (!override.value)`, `value ||
    // 1`) would drop this and quietly restore the model's own number.
    // "Zero this SKU in November" is a real, deliberate instruction.
    const zero = candidate({ mode: 'multiplier', value: 0 });
    const won = resolveOverride([zero], CELL, TODAY);
    assert.notEqual(won, null);
    assert.equal(won!.value, 0);
    assert.equal(won!.mode, 'multiplier');
  });

  it('a 0 multiplier still beats a less specific non-zero override', () => {
    const zeroSku = candidate({ scope: 'sku', scope_value: CELL.sku, value: 0 });
    const brand = candidate({ scope: 'brand', scope_value: 'Wrenbury', value: 1.5 });
    const won = resolveOverride([brand, zeroSku], CELL, TODAY);
    assert.equal(won?.override_id, zeroSku.override_id);
    assert.equal(won?.value, 0);
  });

  it('absolute_units of 0 resolves too', () => {
    const zero = candidate({ mode: 'absolute_units', value: 0 });
    const won = resolveOverride([zero], CELL, TODAY);
    assert.notEqual(won, null);
    assert.equal(won!.value, 0);
  });
});
