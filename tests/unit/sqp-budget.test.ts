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
