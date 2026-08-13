// ============================================================================
// A FATAL from Amazon means "no data". It does not mean "no data ever", and
// the difference is whether the period has closed and been published yet.
//
// Getting that wrong wrote permanent skip markers over live periods three times
// in a month, and each one cost most of a period's coverage:
//
//   MONTH 2026-07-01  75 UK / 78 US markers written 15-16 July, mid-month.
//                     July holds 10 UK and 6 US ASINs against June's 74 and 72.
//   MONTH 2026-08-01  52 UK / 43 US markers written on the 8th.
//   WEEK  2026-07-26  80 UK / 79 US markers written on the 31st, four days
//                     before that week closed.
//
// Every case below is one of those dates. They are the regression.
// ============================================================================
import { strict as assert } from 'node:assert';
import test from 'node:test';
import {
  isPeriodPublishable,
  SQP_PUBLISH_LAG_DAYS,
} from '../../src/lib/sp-api/search-query.js';

const d = (iso: string) => new Date(`${iso}T12:00:00Z`);

test('a month still running is never publishable', () => {
  // The exact call that emptied July: asked on the 15th and 16th for a month
  // with a fortnight left to run.
  assert.equal(isPeriodPublishable('MONTH', d('2026-07-01'), d('2026-07-15')), false);
  assert.equal(isPeriodPublishable('MONTH', d('2026-07-01'), d('2026-07-16')), false);
  // And August, which was still being poisoned when this was found.
  assert.equal(isPeriodPublishable('MONTH', d('2026-08-01'), d('2026-08-08')), false);
  assert.equal(isPeriodPublishable('MONTH', d('2026-08-01'), d('2026-08-13')), false);
});

test('a week still running is never publishable', () => {
  // WEEK 2026-07-26 runs Sun 26 July to Sat 1 August. Asked on the 31st.
  assert.equal(isPeriodPublishable('WEEK', d('2026-07-26'), d('2026-07-31')), false);
});

test('a closed period is not publishable until the lag has passed', () => {
  // July closes on the 31st. The day after is too early: Amazon has not
  // published. Marking here would be the same mistake one day later.
  assert.equal(isPeriodPublishable('MONTH', d('2026-07-01'), d('2026-08-01')), false);
  assert.equal(isPeriodPublishable('MONTH', d('2026-07-01'), d('2026-08-03')), false);
});

test('a closed period past the lag is publishable, so a FATAL is believable', () => {
  // Once Amazon has had its window, a FATAL genuinely means this ASIN has no
  // search data for the period, and a permanent marker saves a minute a run.
  assert.equal(isPeriodPublishable('MONTH', d('2026-07-01'), d('2026-08-05')), true);
  assert.equal(isPeriodPublishable('MONTH', d('2026-06-01'), d('2026-07-16')), true);
  assert.equal(isPeriodPublishable('WEEK', d('2026-07-26'), d('2026-08-06')), true);
});

test('the boundary is the lag past the END of the period, not past its last date', () => {
  // Periods end at 23:59:59 on their final day, so June's lag runs from
  // 30 June 23:59:59 and expires on 4 July 23:59:59, not at midnight on the
  // 4th. Worth pinning: the near-miss version of this guard waits a day less
  // than it reads as waiting, and a day is the whole margin on a WEEK period.
  assert.equal(SQP_PUBLISH_LAG_DAYS, 4, 'the instants below are derived from this');
  const junePlusLag = Date.UTC(2026, 5, 30, 23, 59, 59) + SQP_PUBLISH_LAG_DAYS * 86_400_000;
  assert.equal(isPeriodPublishable('MONTH', d('2026-06-01'), new Date(junePlusLag - 1)), false);
  assert.equal(isPeriodPublishable('MONTH', d('2026-06-01'), new Date(junePlusLag)), true);
});

test('an old period stays publishable, so genuine no-data tuples stay skipped', () => {
  // The marker exists to stop re-asking for tuples Amazon will never have.
  // That behaviour must survive this guard, or every run pays a minute per
  // dead ASIN again.
  assert.equal(isPeriodPublishable('MONTH', d('2026-01-01'), d('2026-08-13')), true);
  assert.equal(isPeriodPublishable('WEEK', d('2025-11-02'), d('2026-08-13')), true);
});
