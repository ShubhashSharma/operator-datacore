# Import UK 3PL stock

Loads the 3PL's weekly stock count into `brain.warehouse_inventory_snapshot`,
which is the UK warehouse layer the restock engine reads before it proposes
purchase orders.

Since 2026-08-19 the sheet is fetched from Google Drive by file ID. Before
that it had to be exported to CSV by hand every week, and that was the step
that got skipped.

---

## Normal weekly run

```
npm run import-warehouse-stock -- --dry-run   # read it, write nothing
npm run import-warehouse-stock                # write the snapshot
```

The dry run prints the column mapping, the totals, and every warning without
touching the database. Read it before the real run, especially the mapping
block: that is where a changed export shows up.

The import is idempotent on `(snapshot_date, warehouse_code, ean)`, so
re-running the same file changes nothing.

### Where the file comes from

`WAREHOUSE_STOCK_DRIVE_FILE_ID` in `.env` holds the Drive file ID, taken from
the share URL:

```
https://drive.google.com/file/d/<THIS PART>/view
```

It reads through `GOOGLE_OAUTH_REFRESH_TOKEN` (scope `drive.readonly`). Drive
permissions are per-user, so a file you can open in your own browser stays
invisible to the import until it is shared with the account that granted that
token. A 404 from the import means "not shared", not "not there".

### Other ways to run it

| Command | When |
|---|---|
| `--drive-file-id <id>` | A one-off different file, without editing `.env`. |
| `--csv /path/to/stock.csv` | Offline, or re-importing an archived export. |
| `--snapshot-date YYYY-MM-DD` | Backdating a count that was taken earlier. |
| `--warehouse-code <code>` | A warehouse other than the default `lemonpath_uk`. |

---

## The snapshot date is the file's date, not today

The default snapshot date is the Drive file's `modifiedTime`, not the day you
run the import. Dating a Thursday import "today" would make a Monday count
look fresh, and the restock planner treats anything older than 7 days as
modelled rather than measured. If the file is older than 7 days the import
still runs and says so in a warning.

---

## The 3PL's column layout

Their export ("Stock SKU Summary.csv") maps like this:

| Sheet column | Lands in | Why |
|---|---|---|
| `Product` | `ean` | Their item code. A barcode for sellable stock. |
| `Description` | `product_name` | |
| `Qty` | `on_hand_quantity` | The physical count. |
| `Due Out` | `reserved_quantity` | Everything committed out. |
| `Net` | `available_quantity` | `Qty` minus `Due Out`, so what is free to ship to FBA. |
| `Due In` | `inbound_quantity` | |

`Allocated` is deliberately ignored. `Due Out` is the figure the 3PL's own
arithmetic uses (`Net` = `Qty` minus `Due Out` held on all 96 lines of the
2026-08-19 export), and `Allocated` is only a subset of it, usually
`Due Out` = `Allocated` + `Assigned` on 92 of those 96 lines. Reserving on
`Allocated` alone would have overstated what was free to ship on 26 lines.
On the 4 lines where even the subset rule breaks, `Allocated` and `Assigned`
both read 0 against several hundred units of `Due Out`, so `Allocated` would
have claimed nothing was committed while stock was owed.

`Gross`, `Assigned`, `Order In`, `Order Out`, `Warehouse`, `Owner`, `Status`,
`Unit`, `Stock Level` and the two `Group` columns are ignored, and listed back
to you on every run.

Accepted header spellings live in `COLUMN_ALIASES` in
`src/lib/warehouse/stock-sheet.ts`. If the 3PL renames a column the import
refuses and names both the headers found and the headers wanted. Add the new
spelling there rather than editing the spreadsheet by hand each week.

---

## Warnings you should expect, and what they mean

**Skipped N lines whose item code is not a barcode.** The 3PL counts packaging
and consumables on the same sheet (cartons, bubblewrap, labels) under codes
like `14X14X14` or `RUTHERF-LABEL`. Real stock, but not sellable units and not
barcodes, so they are named and dropped rather than forced into an `ean`
column where they would pollute inventory analytics. Eight of these were in
the 2026-08-19 export. If the count jumps, check whether a real product lost
its barcode.

**Available is -N, so N units are committed out beyond what is on hand.** The
3PL has promised more than it holds. Recorded as 0 available, because nothing
is shippable, and reported so the shortfall is visible.

**N EANs not in `brain.sku_master`, imported with asin NULL.** The stock is
kept, because dropping stock that physically exists is worse than holding it
un-joined, but it will not reach `analytics.inventory_health_by_asin` until
the EAN is mapped.

**Rows already on this date are absent from this file.** They are left in
place, never deleted. If the new file is a full recount, use a fresh
`--snapshot-date`.

Everything above is a warning. Errors (a malformed barcode, a non-numeric
quantity, a duplicate EAN, layout drift) refuse the whole import and nothing
partial lands.

---

## Verify

```sql
SELECT snapshot_date,
       COUNT(*)                        AS lines,
       SUM(on_hand_quantity)           AS on_hand,
       SUM(available_quantity)         AS available,
       COUNT(*) FILTER (WHERE asin IS NULL) AS unmapped
FROM brain.warehouse_inventory_snapshot
WHERE warehouse_code = 'lemonpath_uk'
GROUP BY snapshot_date
ORDER BY snapshot_date DESC
LIMIT 5;
```

Warnings from the run are also in `meta.sync_log`, joined to the run via
`sync_run_id`.

---

## Scheduling it (not yet wired)

`.github/workflows/restock-engine-weekly.yml` runs Mondays at 06:00 UTC and
reads this table. Running the import just before it would close the loop. That
needs three repository secrets first, because the workflow has no `.env`:

- `GOOGLE_OAUTH_CLIENT_ID`
- `GOOGLE_OAUTH_CLIENT_SECRET`
- `GOOGLE_OAUTH_REFRESH_TOKEN`

plus `WAREHOUSE_STOCK_DRIVE_FILE_ID` as a secret or a plain workflow env value.

Until those exist, keep running it locally on Monday morning before the
restock report is actioned. An import that fails for a missing secret inside
the restock workflow would take the restock run down with it, so wire the
secrets first and add the step second.
