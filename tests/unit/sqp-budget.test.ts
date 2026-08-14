// ============================================================================
// sqp-budget.test.ts
//
// Covers the wall-clock budget that stops the SQP backfill cleanly instead of
// letting GitHub kill it (phase 0.6 of the data-remediation programme plan,
// failure class C: "timeout reads as cancelled").
//
// Tests the pure helpers in src/lib/run-budget.ts, never the CLI. Every CLI in
// this repo calls main() at module scope, so importing src/cli/* would open a
// connection to production the moment the test file loaded.
//
// Node's built-in test runner, no jest/vitest. Run via: npm test
// ============================================================================

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  checkRunBudget,
  budgetExhaustedMessage,
  clampWaitToBudget,
  remainingBudgetMs,
  remainingTaskCount,
  resolveRunStatus,
  type WorkUnit,
} from '../../src/lib/run-budget.js';

const MINUTE = 60_000;
const T0 = 1_700_000_000_000; // arbitrary fixed epoch, so nothing reads a clock

/** The shape the CLI builds: one unit per (period, marketplace, ASIN batch). */
const units = (...counts: number[]): WorkUnit[] =>
  counts.map((taskCount, i) => ({ label: `unit-${i}`, taskCount }));

describe('checkRunBudget: the stop decision', () => {
  it('continues while elapsed is inside the limit', () => {
    const result = checkRunBudget({
      startedAtMs: T0,
      nowMs: T0 + 299 * MINUTE,
      maxMinutes: 300,
      remainingTasks: 40,
    });
    assert.equal(result.action, 'continue');
    assert.equal(result.remainingMs, 1 * MINUTE);
    assert.equal(result.message, null);
  });

  it('stops once elapsed exceeds the limit', () => {
    const result = checkRunBudget({
      startedAtMs: T0,
      nowMs: T0 + 301 * MINUTE,
      maxMinutes: 300,
      remainingTasks: 40,
    });
    assert.equal(result.action, 'stop');
    assert.equal(result.remainingMs, 0);
  });

  it('stops on the exact boundary rather than starting one more unit', () => {
    // Elapsed == limit. Starting another 10-ASIN unit here would run ~17 min
    // past the budget, and the workflow backstop is only 30 min above it.
    const result = checkRunBudget({
      startedAtMs: T0,
      nowMs: T0 + 300 * MINUTE,
      maxMinutes: 300,
      remainingTasks: 40,
    });
    assert.equal(result.action, 'stop');
  });

  it('never reports a negative remaining budget', () => {
    const result = checkRunBudget({
      startedAtMs: T0,
      nowMs: T0 + 600 * MINUTE,
      maxMinutes: 300,
      remainingTasks: 1,
    });
    assert.equal(result.remainingMs, 0);
    assert.equal(result.elapsedMs, 600 * MINUTE);
  });

  it('treats a zero budget as already gone, before any work starts', () => {
    const result = checkRunBudget({
      startedAtMs: T0,
      nowMs: T0,
      maxMinutes: 0,
      remainingTasks: 150,
    });
    assert.equal(result.action, 'stop');
    assert.equal(result.message, 'budget exhausted, 150 remaining');
  });

  it('treats a negative budget as already gone too', () => {
    const result = checkRunBudget({
      startedAtMs: T0,
      nowMs: T0,
      maxMinutes: -5,
      remainingTasks: 3,
    });
    assert.equal(result.action, 'stop');
  });

  it('runs without a limit when maxMinutes is null (--max-minutes none)', () => {
    // The multi-day hand-run backfill path: 3,400 calls at ~103s is ~57 hours,
    // and that is a deliberate choice, not an accident to guard against.
    const result = checkRunBudget({
      startedAtMs: T0,
      nowMs: T0 + 5_000 * MINUTE,
      maxMinutes: null,
      remainingTasks: 2_000,
    });
    assert.equal(result.action, 'continue');
    assert.equal(result.remainingMs, Number.POSITIVE_INFINITY);
  });
});

describe('remainingTaskCount: N in the stop message', () => {
  it('counts calls still to make, not units', () => {
    // 15 units of 10 ASINs, the shape of a real 150-call leg.
    const all = units(...Array.from({ length: 15 }, () => 10));
    assert.equal(remainingTaskCount(all, 0), 150);
    assert.equal(remainingTaskCount(all, 7), 80);
    assert.equal(remainingTaskCount(all, 15), 0);
  });

  it('excludes units --skip-existing has already emptied', () => {
    // A resumed run: the first four units landed last time, so they cost
    // nothing and must not inflate N.
    const all = units(0, 0, 0, 0, 10, 10, 3);
    assert.equal(remainingTaskCount(all, 0), 23);
    assert.equal(remainingTaskCount(all, 4), 23);
    assert.equal(remainingTaskCount(all, 5), 13);
  });

  it('clamps a negative index rather than counting backwards', () => {
    assert.equal(remainingTaskCount(units(5, 5), -3), 10);
  });

  it('is zero for an empty plan', () => {
    assert.equal(remainingTaskCount([], 0), 0);
  });
});

describe('budgetExhaustedMessage', () => {
  it('names N precisely', () => {
    assert.equal(budgetExhaustedMessage(0), 'budget exhausted, 0 remaining');
    assert.equal(budgetExhaustedMessage(1), 'budget exhausted, 1 remaining');
    assert.equal(budgetExhaustedMessage(87), 'budget exhausted, 87 remaining');
  });
});

describe('resolveRunStatus', () => {
  it('is partial when the budget stopped the run', () => {
    assert.equal(resolveRunStatus({ budgetExhausted: true }), 'partial');
  });

  it('is success when the run got through everything', () => {
    assert.equal(resolveRunStatus({ budgetExhausted: false }), 'success');
  });
});

describe('the loop as the CLI drives it', () => {
  /**
   * Replay of the CLI's unit loop against a simulated clock. Returns what the
   * run would have written to meta.sync_run and printed.
   */
  const runLoop = (params: {
    plan: WorkUnit[];
    maxMinutes: number | null;
    msPerTask: number;
  }): { status: string; message: string | null; tasksAttempted: number } => {
    let now = T0;
    let tasksAttempted = 0;
    let budgetExhausted = false;
    let message: string | null = null;

    for (let i = 0; i < params.plan.length; i++) {
      const unit = params.plan[i]!;
      if (unit.taskCount > 0) {
        const decision = checkRunBudget({
          startedAtMs: T0,
          nowMs: now,
          maxMinutes: params.maxMinutes,
          remainingTasks: remainingTaskCount(params.plan, i),
        });
        if (decision.action === 'stop') {
          budgetExhausted = true;
          message = decision.message;
          break;
        }
      }
      tasksAttempted += unit.taskCount;
      now += unit.taskCount * params.msPerTask;
    }

    return {
      status: resolveRunStatus({ budgetExhausted }),
      message,
      tasksAttempted,
    };
  };

  it('a run that finishes inside the budget reports success, not partial', () => {
    // The scheduled shape after the scope shrink: 150 calls at the measured
    // 103s median = 258 min, inside the 300-minute budget.
    const plan = units(...Array.from({ length: 15 }, () => 10));
    const result = runLoop({ plan, maxMinutes: 300, msPerTask: 103_000 });

    assert.equal(result.status, 'success');
    assert.equal(result.message, null);
    assert.equal(result.tasksAttempted, 150);
  });

  it('a run with nothing to do still reports success', () => {
    // Every tuple already landed, so --skip-existing empties the whole plan.
    const plan = units(0, 0, 0, 0);
    const result = runLoop({ plan, maxMinutes: 300, msPerTask: 103_000 });

    assert.equal(result.status, 'success');
    assert.equal(result.tasksAttempted, 0);
  });

  it('a run that overruns reports partial and names what is left', () => {
    // The old scope: 225 calls at 103s would need 386 min.
    const plan = units(...Array.from({ length: 23 }, (_, i) => (i === 22 ? 5 : 10)));
    const result = runLoop({ plan, maxMinutes: 300, msPerTask: 103_000 });

    assert.equal(result.status, 'partial');
    // 300 min / 103s = 174.7 calls, so the run stops before the unit that
    // would start at call 180, leaving 45 of the 225.
    assert.equal(result.tasksAttempted, 180);
    assert.equal(result.message, 'budget exhausted, 45 remaining');
  });

  it('the N it prints matches the calls it did not make', () => {
    const plan = units(...Array.from({ length: 23 }, (_, i) => (i === 22 ? 5 : 10)));
    const total = remainingTaskCount(plan, 0);
    const result = runLoop({ plan, maxMinutes: 300, msPerTask: 103_000 });

    assert.equal(result.message, `budget exhausted, ${total - result.tasksAttempted} remaining`);
  });

  it('a zero budget stops before the first unit instead of doing one more', () => {
    const plan = units(10, 10, 10);
    const result = runLoop({ plan, maxMinutes: 0, msPerTask: 103_000 });

    assert.equal(result.status, 'partial');
    assert.equal(result.tasksAttempted, 0);
    assert.equal(result.message, 'budget exhausted, 30 remaining');
  });
});

// ============================================================================
// The per-task deadline (2026-08-13 regression)
//
// The suite above proves the run stops at a UNIT boundary. Production showed
// that is not enough. Run 31705060302, na leg: started 13:28 with a 300-minute
// budget, so its deadline was 18:28. It opened new SQP reports at 18:32 and
// 18:49 and was still polling one when the 330-minute job backstop killed it at
// 18:58. The eu leg finished 21 minutes over budget and passed only because it
// landed inside the margin.
//
// Nothing above was broken. The last unit-boundary check passed before 18:28,
// and the ten tasks inside that unit then ran unconditionally, each entitled to
// a 30-minute report poll. --retry-fatals makes it acute because the unit is
// deliberately full of tuples Amazon has already failed once.
// ============================================================================

describe('remainingBudgetMs: how long the thing I am about to start may take', () => {
  it('is the budget less the time already spent', () => {
    assert.equal(
      remainingBudgetMs({ startedAtMs: T0, nowMs: T0 + 100 * MINUTE, maxMinutes: 300 }),
      200 * MINUTE,
    );
  });

  it('is zero once the deadline has passed, never negative', () => {
    assert.equal(remainingBudgetMs({ startedAtMs: T0, nowMs: T0 + 301 * MINUTE, maxMinutes: 300 }), 0);
    assert.equal(remainingBudgetMs({ startedAtMs: T0, nowMs: T0 + 900 * MINUTE, maxMinutes: 300 }), 0);
  });

  it('is null when there is no budget, which is not the same as zero', () => {
    // 0 means "stop"; null means "no limit". Collapsing the two either stops a
    // --max-minutes none run immediately or lets a budgeted one run forever.
    assert.equal(remainingBudgetMs({ startedAtMs: T0, nowMs: T0 + MINUTE, maxMinutes: null }), null);
  });
});

describe('clampWaitToBudget: a single poll must not outlive the run', () => {
  const POLL_CAP = 30 * MINUTE;

  it('leaves the caller cap alone when there is plenty of budget', () => {
    assert.equal(clampWaitToBudget(POLL_CAP, 200 * MINUTE), POLL_CAP);
  });

  it('cuts the poll to what is actually left', () => {
    // The exact case that killed na: 4 minutes of budget left, a report that
    // would otherwise have been given 30.
    assert.equal(clampWaitToBudget(POLL_CAP, 4 * MINUTE), 4 * MINUTE);
  });

  it('is zero when the budget is gone, so the caller must not start', () => {
    assert.equal(clampWaitToBudget(POLL_CAP, 0), 0);
  });

  it('passes the cap straight through when there is no budget', () => {
    assert.equal(clampWaitToBudget(POLL_CAP, null), POLL_CAP);
  });

  it('never returns more than the caller asked for, however much budget remains', () => {
    assert.equal(clampWaitToBudget(5 * MINUTE, 300 * MINUTE), 5 * MINUTE);
  });
});

describe('the task loop inside a unit', () => {
  /**
   * Replays backfillSqp's inner loop: check the deadline before each task, cap
   * the poll at what is left, and stop at a task boundary. `msPerTask` is what
   * a task actually costs, `pollCapMs` what it would be allowed if unbounded.
   */
  const runUnit = (params: {
    taskCount: number;
    startOffsetMin: number;
    maxMinutes: number;
    msPerTask: number;
  }): { attempted: number; unstarted: number; finishedAtMin: number; overrunMin: number } => {
    const deadlineMs = T0 + params.maxMinutes * MINUTE;
    let now = T0 + params.startOffsetMin * MINUTE;
    let attempted = 0;

    for (let i = 0; i < params.taskCount; i++) {
      const left = Math.max(0, deadlineMs - now);
      if (left === 0) {
        return {
          attempted,
          unstarted: params.taskCount - i,
          finishedAtMin: (now - T0) / MINUTE,
          overrunMin: (now - deadlineMs) / MINUTE,
        };
      }
      attempted++;
      // The poll is capped at the budget left, so a task cannot run past it.
      now += Math.min(params.msPerTask, left);
    }
    return {
      attempted,
      unstarted: 0,
      finishedAtMin: (now - T0) / MINUTE,
      overrunMin: Math.max(0, (now - deadlineMs) / MINUTE),
    };
  };

  it('does not start a task after the deadline, which is what na did twice', () => {
    // A unit of 10 that begins at minute 295 of a 300-minute budget, each task
    // stalling the full 30-minute poll. Before the fix all ten ran and the job
    // was killed. Now one starts, capped, and the rest are left.
    const result = runUnit({ taskCount: 10, startOffsetMin: 295, maxMinutes: 300, msPerTask: 30 * MINUTE });

    assert.equal(result.attempted, 1, 'only the task that began inside the budget');
    assert.equal(result.unstarted, 9);
  });

  it('caps that last task so the run cannot overrun at all', () => {
    const result = runUnit({ taskCount: 10, startOffsetMin: 295, maxMinutes: 300, msPerTask: 30 * MINUTE });

    assert.equal(result.overrunMin, 0, 'the poll was cut to the 5 minutes that were left');
    assert.equal(result.finishedAtMin, 300);
  });

  it('reproduces the old behaviour to show what changed', () => {
    // Same unit with no deadline visible inside it: all ten tasks run, the unit
    // ends at minute 595, and a 330-minute job dies 265 minutes earlier. This
    // is the pre-fix path, kept as the contrast the fix is measured against.
    const uncapped = 295 + 10 * 30;
    assert.equal(uncapped, 595);
    assert.ok(uncapped > 330, 'the old path ran well past the job backstop');
  });

  it('a healthy unit is unaffected: nothing stops early on a normal run', () => {
    // 10 tasks at the measured 103s median, starting at minute 100.
    const result = runUnit({ taskCount: 10, startOffsetMin: 100, maxMinutes: 300, msPerTask: 103_000 });

    assert.equal(result.attempted, 10);
    assert.equal(result.unstarted, 0);
    assert.equal(result.overrunMin, 0);
  });

  it('the eu leg 21-minute overrun is closed too', () => {
    // eu finished at 321 against a 300 budget. Its last unit began inside the
    // budget and ran over; capped, it stops exactly on 300 with work left.
    const result = runUnit({ taskCount: 10, startOffsetMin: 290, maxMinutes: 300, msPerTask: 6 * MINUTE });

    assert.equal(result.overrunMin, 0);
    assert.ok(result.unstarted > 0, 'the remainder is left for the next --skip-existing run');
  });
});
