// ============================================================================
// run-budget.ts
// Wall-clock budget for the long backfill CLIs, so a run that cannot finish
// inside its CI time box stops itself cleanly instead of waiting to be killed.
//
// WHY: GitHub Actions reports a job killed by timeout-minutes as `cancelled`,
// not `failure`. Nothing alerts on `cancelled`, so the run looks like somebody
// pressed stop. Worse, the killed process never closes its meta.sync_run row,
// which sits at 'running' until the 24-hour orphan reaper picks it up, and
// meta.sync_freshness therefore reads a dead feed as merely busy. That pairing
// is how the SQP outage stayed hidden for weeks. It is failure class C in the
// data-remediation programme plan, and phase 0.6 is this fix.
//
// The remedy is for the process to own its own deadline. Check the budget
// before each unit of work; when the budget is gone, stop starting new units,
// mark the run 'partial', print how much is left and exit 0. A clean stop then
// reads differently from a crash, and a process that was killed rather than
// choosing to stop stays a failure for alerting purposes.
//
// Pure functions only: no pg, no network, and no clock reads of its own.
// `nowMs` is passed in so the caller (and the unit tests) control time.
// ============================================================================

import type { SyncRunStatus } from './sync-run.js';

/** One schedulable chunk of a run: whatever the caller's loop is keyed on. */
export interface WorkUnit {
  /** Human-readable label, for logs. */
  readonly label: string;
  /** Tasks this unit will actually attempt, already net of any skip set. */
  readonly taskCount: number;
}

/**
 * Tasks not yet attempted, counting from `nextIndex` (the unit about to start)
 * to the end of the list.
 *
 * This is the N in "budget exhausted, N remaining", so it counts tasks the run
 * would still have made a call for. Tuples a --skip-existing sweep already
 * discounted are not in the count, because the run was never going to do them.
 */
export function remainingTaskCount(units: readonly WorkUnit[], nextIndex: number): number {
  let total = 0;
  for (let i = Math.max(0, nextIndex); i < units.length; i++) {
    total += units[i]!.taskCount;
  }
  return total;
}

export interface BudgetCheckInput {
  /** Epoch ms when the run's clock started. */
  startedAtMs: number;
  /** Epoch ms now. Passed in rather than read, so this stays pure. */
  nowMs: number;
  /** Budget in minutes. null disables the budget entirely. */
  maxMinutes: number | null;
  /** Tasks not yet attempted, including the unit about to start. */
  remainingTasks: number;
}

export interface BudgetCheckResult {
  action: 'continue' | 'stop';
  elapsedMs: number;
  /** Budget left. Never negative; 0 once the budget is gone. */
  remainingMs: number;
  remainingTasks: number;
  /** Set only when action is 'stop'. */
  message: string | null;
}

/** The exact line phase 0.6 asks a budget-stopped run to print. */
export function budgetExhaustedMessage(remainingTasks: number): string {
  return `budget exhausted, ${remainingTasks} remaining`;
}

/**
 * Decide whether to start the next unit of work.
 *
 * Called BEFORE the unit, never after, so the run stops at a boundary it chose
 * rather than part-way through a call it cannot finish. A budget that is
 * already gone (zero, negative, or fully elapsed) stops immediately instead of
 * letting one more unit start on the house.
 */
export function checkRunBudget(input: BudgetCheckInput): BudgetCheckResult {
  const { startedAtMs, nowMs, maxMinutes, remainingTasks } = input;
  const elapsedMs = nowMs - startedAtMs;

  if (maxMinutes === null) {
    return {
      action: 'continue',
      elapsedMs,
      remainingMs: Number.POSITIVE_INFINITY,
      remainingTasks,
      message: null,
    };
  }

  const remainingMs = Math.max(0, maxMinutes * 60_000 - elapsedMs);
  if (remainingMs <= 0) {
    return {
      action: 'stop',
      elapsedMs,
      remainingMs: 0,
      remainingTasks,
      message: budgetExhaustedMessage(remainingTasks),
    };
  }
  return { action: 'continue', elapsedMs, remainingMs, remainingTasks, message: null };
}

/**
 * Milliseconds of budget left, or null when there is no budget.
 *
 * checkRunBudget answers "may I start another unit". This answers "how long
 * may the thing I am about to start take", which is a different question and
 * the one the 2026-08-13 SQP run needed and could not ask.
 *
 * That run showed a between-units check is not enough on its own. The na leg
 * started at 13:28 with a 300-minute budget, so its deadline was 18:28. It
 * opened new SQP reports at 18:32 and 18:49 and was still polling one when the
 * 330-minute job backstop killed it at 18:58. Nothing was broken: the last
 * budget check passed at a unit boundary before 18:28, and the ten tasks inside
 * that unit then ran unconditionally, each entitled to a 30-minute report poll.
 * A budget only holds if the work inside a unit can see the deadline too.
 */
export function remainingBudgetMs(input: {
  startedAtMs: number;
  nowMs: number;
  maxMinutes: number | null;
}): number | null {
  if (input.maxMinutes === null) return null;
  return Math.max(0, input.maxMinutes * 60_000 - (input.nowMs - input.startedAtMs));
}

/**
 * How long a single blocking call may wait, given the budget left.
 *
 * Never longer than the caller's own cap, and never past the deadline. Returns
 * 0 when the budget is gone, which callers must treat as "do not start", not as
 * "wait forever": a 0 handed to a poller that reads it as "no limit" is how
 * this class of bug comes back.
 */
export function clampWaitToBudget(defaultWaitMs: number, remainingMs: number | null): number {
  if (remainingMs === null) return defaultWaitMs;
  return Math.max(0, Math.min(defaultWaitMs, remainingMs));
}

/**
 * Status for the meta.sync_run row on the non-throwing path.
 *
 * A run that stopped itself on the budget has left work behind, so it is
 * 'partial': not 'success', because the freshness gate must not treat a
 * half-pull as a full one, and not 'failed', because nothing went wrong and it
 * must not page anyone. Anything that throws is the caller's catch branch and
 * stays 'failed'.
 */
export function resolveRunStatus(params: { budgetExhausted: boolean }): SyncRunStatus {
  return params.budgetExhausted ? 'partial' : 'success';
}
