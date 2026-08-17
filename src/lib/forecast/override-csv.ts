// ============================================================================
// Forecast override CSV: parser and precedence resolver.
//
// Pure functions only. No database, no clock, no filesystem, so the whole
// contract is unit-testable and the same rules can be asserted in CI as run in
// production. src/cli/import-forecast-override.ts is the only caller.
//
// Why this file is fussy: an override is a human overruling the model, and it
// lands in an append-only table that a SQL view reads to bend the forecast.
// A row that parses when it should not (a multiplier where units were meant, a
// mid-month date silently truncated, an expiry already in the past) changes a
// buy quantity with nobody noticing. So every rule refuses, every refusal
// names its line, and all refusals are reported together. An operator fixing
// a spreadsheet wants the whole list, not the first fault ten times running.
//
// "Today" is always an injected parameter. Nothing here calls Date.now(): a
// parser whose behaviour depends on the wall clock cannot be tested, and the
// expiry rule is exactly the rule most worth testing.
// ============================================================================

import { isMarket, type Market } from '../markets.js';

export type OverrideScope = 'sku' | 'brand' | 'market';
export type OverrideMode = 'multiplier' | 'absolute_units';

export const OVERRIDE_SCOPES: readonly OverrideScope[] = ['sku', 'brand', 'market'];
export const OVERRIDE_MODES: readonly OverrideMode[] = ['multiplier', 'absolute_units'];

/**
 * The header the CSV must carry. Names must match exactly (case and spelling);
 * column order is free, because a spreadsheet round-trip reorders columns far
 * more often than it renames them, and a reorder is not a data problem.
 */
export const OVERRIDE_CSV_COLUMNS = [
  'scope',
  'scope_value',
  'market',
  'month_from',
  'month_to',
  'mode',
  'value',
  'reason',
  'created_by',
  'expires_on',
] as const;

export type OverrideCsvColumn = (typeof OVERRIDE_CSV_COLUMNS)[number];

/** The shape the overlap check needs: what an override claims, and for when. */
export interface OverrideSpec {
  scope: OverrideScope;
  scope_value: string;
  market: string;
  /** YYYY-MM-01, inclusive. */
  month_from: string;
  /** YYYY-MM-01, inclusive. */
  month_to: string;
}

/** One validated CSV row, ready to insert into brain.forecast_override. */
export interface OverrideRow extends OverrideSpec {
  market: Market;
  mode: OverrideMode;
  value: number;
  reason: string;
  created_by: string;
  /** YYYY-MM-DD, inclusive. The override stops applying the day after. */
  expires_on: string;
  /** 1-based line number in the source file, header included. For error text. */
  sourceLine: number;
}

export interface ParseOverrideResult {
  /** Only rows that passed every rule. A row with any error is not here. */
  rows: OverrideRow[];
  /** Any entry refuses the whole import. Nothing partial should land. */
  errors: string[];
}

// ----------------------------------------------------------------------------
// CSV reading. Hand-rolled, the same shape as
// src/lib/warehouse/stock-sheet.ts: quoted fields with embedded commas and
// doubled quotes, no external dependency.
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

// ----------------------------------------------------------------------------
// Date helpers. ISO dates compare correctly as strings, so ordering never
// needs a Date object; validity does.
// ----------------------------------------------------------------------------

/** True for a real calendar date in YYYY-MM-DD form (rejects 2026-02-30). */
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year
    && d.getUTCMonth() === month - 1
    && d.getUTCDate() === day;
}

/**
 * True for the first day of a month. Forecast overrides address whole months,
 * so a mid-month date is a misunderstanding of the contract rather than a
 * value to round: refusing is cheaper than guessing which month was meant.
 */
export function isFirstOfMonth(value: string): boolean {
  return isIsoDate(value) && value.endsWith('-01');
}

// ----------------------------------------------------------------------------
// Parsing
// ----------------------------------------------------------------------------

export class OverrideCsvHeaderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OverrideCsvHeaderError';
  }
}

/**
 * Map the header row to column positions.
 *
 * Throws OverrideCsvHeaderError when a column is missing, duplicated, or
 * unrecognised. There is nothing row-level left to say once the columns are
 * wrong, and guessing which unnamed column held `value` is how a multiplier
 * gets read as a unit count.
 */
export function mapOverrideHeader(header: string[]): Record<OverrideCsvColumn, number> {
  const seen = new Map<string, number>();
  const unknown: string[] = [];
  const duplicated: string[] = [];

  header.forEach((raw, i) => {
    const name = raw.trim();
    if (name === '') return;
    if (!(OVERRIDE_CSV_COLUMNS as readonly string[]).includes(name)) {
      unknown.push(name);
      return;
    }
    if (seen.has(name)) { duplicated.push(name); return; }
    seen.set(name, i);
  });

  const missing = OVERRIDE_CSV_COLUMNS.filter((c) => !seen.has(c));
  if (missing.length > 0 || unknown.length > 0 || duplicated.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`  missing column(s):     ${missing.join(', ')}`);
    if (unknown.length > 0) parts.push(`  unrecognised column(s): ${unknown.join(', ')}`);
    if (duplicated.length > 0) parts.push(`  duplicated column(s):  ${duplicated.join(', ')}`);
    throw new OverrideCsvHeaderError(
      'Forecast override CSV header is wrong, refusing to guess:\n' +
      parts.join('\n') +
      `\n  headers found:  ${header.map((h) => h.trim()).join(', ')}` +
      `\n  headers wanted: ${OVERRIDE_CSV_COLUMNS.join(', ')}` +
      '\n  Column order does not matter; the names do.',
    );
  }

  const mapping = {} as Record<OverrideCsvColumn, number>;
  for (const c of OVERRIDE_CSV_COLUMNS) mapping[c] = seen.get(c)!;
  return mapping;
}

/**
 * Parse and validate a whole override CSV.
 *
 * Never throws for row-level problems: every fault lands in `errors`, and a
 * row can contribute several, so one pass over the file tells the operator
 * everything that needs fixing. Only a broken header throws.
 *
 * @param content raw CSV text
 * @param today   YYYY-MM-DD, injected. Used only for the expiry rule.
 */
export function parseOverrideCsv(content: string, today: string): ParseOverrideResult {
  if (!isIsoDate(today)) {
    throw new Error(`parseOverrideCsv: today "${today}" must be a valid YYYY-MM-DD date.`);
  }

  const stripped = content.charCodeAt(0) === 0xFEFF ? content.slice(1) : content;
  const lines = stripped.split(/\r?\n/);
  const dataLines: { text: string; line: number }[] = [];
  let header: string[] | undefined;
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!;
    if (text.trim() === '') continue;
    if (header === undefined) { header = parseCsvLine(text); continue; }
    dataLines.push({ text, line: i + 1 });
  }
  if (header === undefined) {
    throw new OverrideCsvHeaderError('Forecast override CSV is empty: no header row.');
  }

  const mapping = mapOverrideHeader(header);
  const errors: string[] = [];
  const rows: OverrideRow[] = [];

  for (const { text, line } of dataLines) {
    const cells = parseCsvLine(text);
    const at = (col: OverrideCsvColumn): string => (cells[mapping[col]] ?? '').trim();
    const rowErrors: string[] = [];
    const fail = (msg: string): void => { rowErrors.push(`line ${line}: ${msg}`); };

    // --- scope -------------------------------------------------------------
    const scopeRaw = at('scope');
    const scope = (OVERRIDE_SCOPES as readonly string[]).includes(scopeRaw)
      ? (scopeRaw as OverrideScope)
      : null;
    if (scope === null) {
      fail(`scope "${scopeRaw}" is not one of ${OVERRIDE_SCOPES.join(' | ')}`);
    }

    // --- scope_value -------------------------------------------------------
    const scopeValue = at('scope_value');
    if (scopeValue === '') {
      fail('scope_value is empty');
    } else if (scope === 'market' && scopeValue !== '*') {
      // A market-scope override applies to the whole market by definition;
      // a named value there means the author thought it filtered something.
      fail(`scope=market requires scope_value "*", got "${scopeValue}"`);
    } else if (scope !== 'market' && scopeValue === '*') {
      fail(`scope=${scope} cannot use scope_value "*" (only scope=market may)`);
    }

    // --- market ------------------------------------------------------------
    const marketRaw = at('market');
    const market = isMarket(marketRaw) ? marketRaw : null;
    if (market === null) {
      fail(`market "${marketRaw}" is not one of uk | usa | de | eu_rest`);
    }

    // --- month_from / month_to --------------------------------------------
    const monthFrom = at('month_from');
    const monthTo = at('month_to');
    const monthFromOk = isFirstOfMonth(monthFrom);
    const monthToOk = isFirstOfMonth(monthTo);
    if (!monthFromOk) {
      fail(`month_from "${monthFrom}" must be the first day of a month (YYYY-MM-01)`);
    }
    if (!monthToOk) {
      fail(`month_to "${monthTo}" must be the first day of a month (YYYY-MM-01)`);
    }
    if (monthFromOk && monthToOk && monthTo < monthFrom) {
      fail(`month_to ${monthTo} is before month_from ${monthFrom}`);
    }

    // --- mode --------------------------------------------------------------
    const modeRaw = at('mode');
    const mode = (OVERRIDE_MODES as readonly string[]).includes(modeRaw)
      ? (modeRaw as OverrideMode)
      : null;
    if (mode === null) {
      fail(`mode "${modeRaw}" is not one of ${OVERRIDE_MODES.join(' | ')}`);
    } else if (mode === 'absolute_units' && scope !== null && scope !== 'sku') {
      // A unit count only means something for one sellable thing. "Set brand
      // Wrenbury to 400 units in March" has no defensible split across SKUs,
      // so the importer refuses rather than inventing one.
      fail(`mode=absolute_units is only legal with scope=sku, got scope=${scope}`);
    }

    // --- value -------------------------------------------------------------
    const valueRaw = at('value');
    let value: number | null = null;
    if (valueRaw === '') {
      fail('value is empty');
    } else if (!/^-?\d+(\.\d+)?$/.test(valueRaw)) {
      fail(`value "${valueRaw}" is not a number`);
    } else {
      const parsed = Number(valueRaw);
      if (!Number.isFinite(parsed)) fail(`value "${valueRaw}" is not a finite number`);
      else if (parsed < 0) fail(`value ${parsed} is negative`);
      else value = parsed;
    }

    // --- reason / created_by ----------------------------------------------
    const reason = at('reason');
    if (reason === '') {
      // The reason is the only thing that makes an override auditable six
      // months later, when the person who wrote it has forgotten.
      fail('reason is empty (an override with no stated reason cannot be reviewed)');
    }
    const createdBy = at('created_by');
    if (createdBy === '') fail('created_by is empty');

    // --- expires_on --------------------------------------------------------
    const expiresOn = at('expires_on');
    if (expiresOn === '') {
      // Overrides expire on purpose. A permanent override is a model change,
      // and it belongs in the model, not in this table.
      fail('expires_on is empty (every override must expire)');
    } else if (!isIsoDate(expiresOn)) {
      fail(`expires_on "${expiresOn}" is not a valid YYYY-MM-DD date`);
    } else if (expiresOn < today) {
      fail(`expires_on ${expiresOn} is already in the past (today is ${today})`);
    }

    if (rowErrors.length > 0) {
      errors.push(...rowErrors);
      continue;
    }

    rows.push({
      scope: scope!,
      scope_value: scopeValue,
      market: market!,
      month_from: monthFrom,
      month_to: monthTo,
      mode: mode!,
      value: value!,
      reason,
      created_by: createdBy,
      expires_on: expiresOn,
      sourceLine: line,
    });
  }

  if (rows.length === 0 && errors.length === 0) {
    errors.push('Forecast override CSV has a valid header but no data rows.');
  }

  return { rows, errors };
}

/**
 * Pairs of overrides that claim the same scope, scope value and market over
 * overlapping months. Not an error: overrides never stack, so the resolver
 * picks exactly one and the other silently does nothing. That is worth saying
 * out loud, because "I set it and nothing changed" is otherwise unexplainable.
 */
export function detectOverlaps<T extends OverrideSpec>(specs: T[]): { a: T; b: T }[] {
  const clashes: { a: T; b: T }[] = [];
  for (let i = 0; i < specs.length; i++) {
    for (let j = i + 1; j < specs.length; j++) {
      const a = specs[i]!;
      const b = specs[j]!;
      if (a.scope !== b.scope) continue;
      if (a.scope_value !== b.scope_value) continue;
      if (a.market !== b.market) continue;
      if (a.month_from <= b.month_to && b.month_from <= a.month_to) clashes.push({ a, b });
    }
  }
  return clashes;
}

// ----------------------------------------------------------------------------
// Precedence
// ----------------------------------------------------------------------------

/**
 * An override as stored, i.e. what the SQL view has to choose between. Mirrors
 * brain.forecast_override; created_at arrives as a Date from pg and as a
 * string from a fixture, so both are accepted.
 */
export interface ResolvableOverride extends OverrideSpec {
  override_id: string;
  mode: OverrideMode;
  value: number;
  expires_on: string;
  created_at: string | Date;
  /**
   * Set when a later override replaced this one. The view filters on
   * `superseded_by IS NULL`, so this does too. Absent means live.
   */
  superseded_by?: string | null;
}

/** One forecast cell the override might apply to. */
export interface ForecastCell {
  /** The SKU identity a scope=sku override matches on (EAN in the lake). */
  sku: string;
  /** The brand a scope=brand override matches on. */
  brand: string;
  market: string;
  /** YYYY-MM-01. */
  month: string;
}

/** sku beats brand beats market. Higher wins. */
const SCOPE_RANK: Record<OverrideScope, number> = { sku: 3, brand: 2, market: 1 };

function createdAtKey(v: string | Date): number {
  const t = v instanceof Date ? v.getTime() : Date.parse(v);
  return Number.isNaN(t) ? 0 : t;
}

/**
 * Pick the single override that applies to a cell, or null.
 *
 * This is the TypeScript twin of the precedence the SQL view implements. Both
 * exist so the rule can be asserted without a database, and so a change to one
 * that is not made to the other shows up as a failing test rather than as two
 * systems quietly disagreeing about next month's buy.
 *
 * The rule, in order:
 *   1. filter to overrides that are not superseded, whose scope value matches
 *      the cell, whose market matches, whose month range contains the cell
 *      month, and whose expires_on is today or later;
 *   2. most specific scope wins (sku > brand > market);
 *   3. then the most recently created;
 *   4. then the highest override_id.
 *
 * One deliberate difference from the view in migration 0080: a scope=market
 * row is required here to carry scope_value '*', where the view ignores
 * scope_value for that scope. The importer refuses anything else, so on real
 * data the two agree; this is the stricter of the two readings, not a second
 * rule.
 *
 * Steps 3 and 4 exist only to make ties deterministic. Overrides NEVER stack:
 * exactly one wins and its value is used whole. A multiplier of 0 is a real
 * answer (zero the forecast), so callers must test the returned object for
 * null, never the returned value for truthiness.
 */
export function resolveOverride<T extends ResolvableOverride>(
  candidates: readonly T[],
  cell: ForecastCell,
  today: string,
): T | null {
  let best: T | null = null;

  for (const c of candidates) {
    if (c.superseded_by) continue;
    if (c.market !== cell.market) continue;
    if (cell.month < c.month_from || cell.month > c.month_to) continue;
    if (c.expires_on < today) continue;
    if (c.scope === 'sku' && c.scope_value !== cell.sku) continue;
    if (c.scope === 'brand' && c.scope_value !== cell.brand) continue;
    if (c.scope === 'market' && c.scope_value !== '*') continue;

    if (best === null) { best = c; continue; }

    const rank = SCOPE_RANK[c.scope] - SCOPE_RANK[best.scope];
    if (rank !== 0) { if (rank > 0) best = c; continue; }

    const created = createdAtKey(c.created_at) - createdAtKey(best.created_at);
    if (created !== 0) { if (created > 0) best = c; continue; }

    if (c.override_id > best.override_id) best = c;
  }

  return best;
}
