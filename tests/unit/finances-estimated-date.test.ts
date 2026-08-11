import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFinancialEvents } from '../../src/lib/sp-api/finances.js';

// The window-replace deletes estimated order-less rows inside
// [postedAfter, postedBefore]. If a fabricated posted_date falls OUTSIDE that
// range, the delete matches nothing, the replace silently becomes a no-op, and
// an accruing charge duplicates again under a new hash. That is not
// hypothetical: migration 0066 dated these rows to the start of the month,
// which put them outside the window for 27 days out of 30 and disabled the
// replace entirely. These tests pin the invariant that broke.

const windowStart = new Date('2026-08-08T00:00:00.000Z');
const windowEnd = new Date('2026-08-10T23:59:59.000Z');

/** A storage fee exactly as Amazon sends it: no PostedDate, no order, no sku. */
const storagePayload = {
  FinancialEvents: {
    ServiceFeeEventList: [
      {
        FeeList: [
          { FeeType: 'FBAStorageFee', FeeAmount: { CurrencyCode: 'GBP', CurrencyAmount: -2769.75 } },
        ],
        FeeDescription: 'FBA Inventory Storage Fee',
      },
    ],
  },
};

test('an order-less fee with no PostedDate is dated INSIDE the request window', () => {
  const rows = parseFinancialEvents(storagePayload, 'A1F83G8C2ARO7P', windowEnd);
  assert.equal(rows.length, 1);
  const posted = new Date(rows[0]!.postedDate).getTime();
  assert.ok(
    posted >= windowStart.getTime() && posted <= windowEnd.getTime(),
    `fabricated posted_date ${rows[0]!.postedDate} fell outside the window ` +
    `[${windowStart.toISOString()}, ${windowEnd.toISOString()}] — the window-replace ` +
    `would not match it and duplicates would resume`,
  );
});

test('the fabricated date is exactly the window end, so a same-day re-run replaces it', () => {
  const rows = parseFinancialEvents(storagePayload, 'A1F83G8C2ARO7P', windowEnd);
  assert.equal(rows[0]!.postedDate, windowEnd.toISOString());
});

test('an order-less fee is flagged as estimated so the replace can target it', () => {
  const rows = parseFinancialEvents(storagePayload, 'A1F83G8C2ARO7P', windowEnd);
  assert.equal(rows[0]!.postedDateEstimated, true);
});

test('an event carrying a real PostedDate keeps it and is NOT flagged estimated', () => {
  const withDate = {
    FinancialEvents: {
      ServiceFeeEventList: [
        {
          PostedDate: '2026-08-09T12:34:56.000Z',
          FeeList: [
            { FeeType: 'FBAStorageFee', FeeAmount: { CurrencyCode: 'GBP', CurrencyAmount: -10.5 } },
          ],
        },
      ],
    },
  };
  const rows = parseFinancialEvents(withDate, 'A1F83G8C2ARO7P', windowEnd);
  assert.equal(rows[0]!.postedDate, '2026-08-09T12:34:56.000Z');
  // This is the row the window-replace must never delete: it is a fact about a
  // specific day, not something we invented, so it is excluded by the
  // posted_date_estimated predicate.
  assert.equal(rows[0]!.postedDateEstimated, false);
});

test('consecutive overlapping windows can replace each other', () => {
  // Today's fabricated date must fall inside tomorrow's window, or the row
  // survives untouched and tomorrow's pull appends beside it.
  const today = new Date('2026-08-10T23:59:59.000Z');
  const tomorrowStart = new Date('2026-08-09T00:00:00.000Z');
  const tomorrowEnd = new Date('2026-08-11T23:59:59.000Z');
  const rows = parseFinancialEvents(storagePayload, 'A1F83G8C2ARO7P', today);
  const posted = new Date(rows[0]!.postedDate).getTime();
  assert.ok(
    posted >= tomorrowStart.getTime() && posted <= tomorrowEnd.getTime(),
    'a row dated at one window end must fall inside the next overlapping window',
  );
});
