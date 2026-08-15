# Runbook — outcome-check (moved)

**The CLI this runbook described has been deleted from this repository.** It now lives in the
command centre, at `apps/command-center/scripts/outcome-check.ts` in the RW-AI-OS superproject:

```bash
cd apps/command-center
npm run outcome-check              # print the verdicts, write nothing
npm run outcome-check -- --write   # write outcome_status / outcome_note / outcome_checked_at
```

## Why there is only one

Two programs were writing `ops.decision_log.outcome_status`, `outcome_note` and
`outcome_checked_at`. This one used 14-day windows and a 21-day minimum age; the command
centre's uses 28-day windows and a 35-day maturation window, and both only touch rows whose
outcome is still `pending`. Whichever ran first would take the row, flip it off `pending`, and
the other would skip it for ever. The verdict is written once and never revised, so the number
on the dashboard would have depended on which cron fired first that week. One writer, one set of
thresholds, one answer.

The command centre's version was kept because that is where the decisions are recorded and where
the verdicts are read back. `.github/workflows/outcome-check-weekly.yml` has gone with it; the
replacement is `.github/workflows/command-center-outcome-check.yml` in the superproject.

## The operator flow is unchanged, and still matters

1. A skill (restock-memo, price-test, scale-audit, ppc-audit) drafts an action and emits an
   INSERT-ready `ops.decision_log` snippet. The command centre's Accept button writes the same
   table.
2. At sign-off the row is inserted with `outcome_status` unset (or `pending`).
3. **When the action actually goes live, set `shipped_at = now()`.** This is the step that still
   needs a human. The checker measures around `shipped_at` where it is set and falls back to
   `decided_at` where it is not, and says which basis it used, because the gap between agreeing
   to an action and doing it is time in which nothing had changed.
4. Read the results:
   ```sql
   SELECT skill, asin, subject, outcome_status, outcome_note, outcome_checked_at
     FROM ops.decision_log WHERE outcome_status IS DISTINCT FROM 'pending'
     ORDER BY outcome_checked_at DESC;
   ```

## What still lives in this repository

- `supabase/migrations/0052_skill_support_layer.sql` — the table, its `outcome_status` CHECK
  constraint (`pending` / `improved` / `no_change` / `worsened` / `n/a`) and the partial index
  `idx_decision_log_outcome_pending` on `(shipped_at) WHERE outcome_status = 'pending' AND
  shipped_at IS NOT NULL`. Its comments still say "the outcome-check CLI"; they now mean the
  command centre's.
- `analytics.system_health` — its `decisions_awaiting_outcome` signal counts decisions shipped
  over 21 days ago whose outcome is still `pending`. Note the 21 days is this view's own number
  and no longer matches the checker's 35-day maturation window, so the signal will flag rows the
  checker has not yet reached. Worth reconciling.

**Observed movement, not causal attribution** — the framing this runbook carried is preserved in
the replacement, in code and in the note written onto every row. Season, price, stock and
competitors all move too. Contribution (CM3) is still deliberately not used:
`product_profitability_30d` is a current-state 30-day snapshot with no history, so a pre/post CM3
read is impossible; units, revenue and ACoS have true daily history.
