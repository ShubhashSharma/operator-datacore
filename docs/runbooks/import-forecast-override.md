# Runbook: import forecast overrides

Load human forecast overrides from a CSV into `brain.forecast_override` (schema added in
migration 0080). An override is a person overruling the model for a named market and a
range of months, with a reason and an expiry attached.

> **An override is a correction, not a model.** If the same override is being re-entered
> every quarter, the model is wrong and should be fixed instead. Every override expires
> on purpose, so a permanent one is impossible by construction.

## When to run

- After a buy meeting where someone has agreed a number the model does not know about
  (a confirmed retail order, a launch, a promotion, a supply gap).
- Before a restock cycle, so the plan reads the current overrides.

## What you need

A CSV with this header row. The names must match exactly; the column order does not
matter.

```
scope,scope_value,market,month_from,month_to,mode,value,reason,created_by,expires_on
```

| Column | Meaning |
|---|---|
| `scope` | `sku`, `brand` or `market` |
| `scope_value` | the EAN, the brand name, or `*` when `scope=market` |
| `market` | `uk`, `usa`, `de` or `eu_rest` |
| `month_from` | first day of the first month covered, `YYYY-MM-01` |
| `month_to` | first day of the last month covered, inclusive |
| `mode` | `multiplier` or `absolute_units` |
| `value` | the multiplier (1.4 = plus 40 per cent) or the unit count. Zero or more |
| `reason` | why. Free text, required |
| `created_by` | who agreed it. Required |
| `expires_on` | last day the override applies, `YYYY-MM-DD`. Required |

### Worked example

```csv
scope,scope_value,market,month_from,month_to,mode,value,reason,created_by,expires_on
sku,5014765110831,uk,2026-11-01,2026-12-01,multiplier,1.4,"Christmas uplift, agreed at the 12 Aug buy meeting",Jo,2027-01-31
sku,5014765110831,usa,2027-03-01,2027-03-01,absolute_units,400,Confirmed retail order from the Q1 trade call,Miia,2027-04-30
brand,Wrenbury,de,2026-10-01,2027-01-01,multiplier,1.15,DE ad budget doubled from October,Jo,2027-02-28
market,*,eu_rest,2026-09-01,2026-11-01,multiplier,0.8,"FR/IT/ES stock is short until the November container lands",Jo,2026-12-31
```

Note the second row: `absolute_units` is legal **only** with `scope=sku`. "Set the whole
brand to 400 units" has no defensible split across SKUs, so the importer refuses it.

## How to run

Dry-run first. It parses, validates and reports counts and warnings without writing:

```
cd infrastructure/operator-datacore
npm run import-forecast-override -- --csv /path/to/overrides.csv --dry-run
```

If the dry-run looks right, run for real:

```
npm run import-forecast-override -- --csv /path/to/overrides.csv
```

`--created-by "<name>"` stamps every row with that author, overriding the CSV column.
The CSV column stays mandatory either way, so a file passed around without the flag is
still attributable.

## What the importer does

- Reads the CSV, applies every rule below, and **refuses the whole file** if any row
  fails. Nothing partial lands.
- INSERTs the surviving rows into `brain.forecast_override` with `source_ref` set to the
  CSV's filename.
- Records the run in `meta.sync_run` (`object='forecast_override'`) and writes warnings
  to `meta.sync_log`.

The table is **append-only**. This CLI only ever INSERTs: nothing is updated, nothing is
deleted. An override that turned out to be wrong is retired by writing a new row and
setting `superseded_by` on the old one, so the record of what was believed and when
survives. That history is the only way to tell later whether an override helped.

## Precedence: exactly one override wins

Overrides never stack. For each forecast cell (SKU, market, month) the resolver:

1. keeps overrides that are not superseded, whose scope value matches the cell, whose
   market matches, whose month range contains the cell month, and whose `expires_on` is
   today or later;
2. takes the most specific scope: `sku` beats `brand` beats `market`;
3. then the most recently created;
4. then the highest `override_id`.

Steps 3 and 4 exist only to make ties deterministic. If two overrides could both apply,
one of them does nothing at all, which is why the importer warns about overlaps.

The same rule is implemented twice on purpose: in SQL for the view, and in
`src/lib/forecast/override-csv.ts` (`resolveOverride`) for the tests. They must agree. A
change to one that is not made to the other shows up as a failing unit test rather than
as two systems quietly disagreeing about next month's buy.

A `multiplier` of `0` is a real instruction ("zero this SKU in November"), not an absent
override. Anything reading the resolver must test the returned override for null, never
the returned value for truthiness.

## Hard errors vs warnings

**Hard errors stop the import** (nothing is written), and every one of them is reported
in a single pass with its line number, so one run gives the whole list to fix:

- the header is missing, duplicated or carries an unrecognised column
- `scope` outside `sku | brand | market`; `market` outside `uk | usa | de | eu_rest`;
  `mode` outside `multiplier | absolute_units`
- `mode=absolute_units` on anything other than `scope=sku`
- `scope=market` without `scope_value='*'`, or `*` used on a sku or brand scope
- `month_from` or `month_to` that is not the first day of a real month, or `month_to`
  before `month_from`
- a negative or non-numeric `value`
- an empty `reason`, `created_by` or `expires_on`
- an `expires_on` that is not a real date, or that is already in the past

The legacy market keys `eu` and `ukw` are rejected. They exist in
`brain.demand_forecast` from the manual forecasting tool, but they are a different axis:
`eu` is the whole-EU pool (Germany included), so mixing it with `de` or `eu_rest`
double-counts. See `LEGACY_MARKETS` in `src/lib/markets.ts`.

**Warnings do not stop the import.** A `warn` row is written to `meta.sync_log`:

- two rows in the file overlap on the same scope, scope value and market, so only one
  will ever apply
- a row overlaps an override already live in the table
- a `multiplier` of `0` (zeroes the forecast; if "no override" was meant, delete the row)
- a `multiplier` of 10 or more (usually a unit count typed into a multiplier row)

After a run, review warnings:

```sql
SELECT message, payload FROM meta.sync_log
WHERE level = 'warn'
  AND sync_run_id = (SELECT sync_run_id FROM meta.sync_run
                     WHERE object = 'forecast_override' ORDER BY started_at DESC LIMIT 1);
```

## After importing

Check what is live:

```sql
SELECT scope, scope_value, market, month_from, month_to, mode, value, created_by, expires_on
FROM brain.forecast_override
WHERE superseded_by IS NULL AND expires_on >= CURRENT_DATE
ORDER BY market, scope, month_from;
```

To retire an override before its expiry, insert the replacement and then point the old
row at it (`UPDATE brain.forecast_override SET superseded_by = <new id> WHERE
override_id = <old id>`). Do not delete rows: the audit trail is the point.
