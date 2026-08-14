// ============================================================================
// migration-sql.ts
// Text handling for migration files, kept out of the CLI so it can be tested.
// ============================================================================

/**
 * Remove a migration's own BEGIN; / COMMIT; so it can be replayed inside
 * another transaction.
 *
 * Without this, a checker that wraps migrations in its own transaction does
 * the opposite of what it says. Every migration here opens with BEGIN; and
 * closes with COMMIT;, and Postgres has no nested transactions: a COMMIT
 * inside the checker's transaction commits the checker's transaction. So each
 * file that got as far as its COMMIT was applied for real, against whatever
 * database SUPABASE_DB_URL pointed at, while the tool went on to print "your
 * database is untouched". Caught on 2026-08-14 by feeding check-migrations a
 * migration that creates a table: the table was still there afterwards.
 *
 * Only whole-line BEGIN; and COMMIT; outside a dollar-quoted body are removed.
 * plpgsql's own BEGIN never carries a semicolon, so the block structure of a
 * DO $$ ... $$ body is left alone, and the dollar-quote tracking means a
 * BEGIN; sitting inside a function body is left alone too.
 */
export function stripOuterTransaction(sql: string): string {
  const out: string[] = [];
  let openTag: string | null = null;

  for (const line of sql.split('\n')) {
    const startedInsideBody = openTag !== null;

    // Walk the dollar-quote markers on this line so the next line knows
    // whether it sits inside a body.
    const markers = line.match(/\$[A-Za-z_][A-Za-z0-9_]*\$|\$\$/g) ?? [];
    for (const marker of markers) {
      if (openTag === null) openTag = marker;
      else if (marker === openTag) openTag = null;
    }

    if (!startedInsideBody && /^\s*(BEGIN|COMMIT)\s*;\s*$/i.test(line)) continue;
    out.push(line);
  }

  return out.join('\n');
}
