#!/usr/bin/env tsx
// ============================================================================
// check-migrations.ts
// Validates that the migrations you have NOT yet applied will apply cleanly
// to this database, inside a single transaction it then rolls back. Leaves
// your database untouched.
//
// Skips gracefully if SUPABASE_DB_URL is not set so this is safe to run in CI.
//
// Usage:
//   npm run check:migrations
//   npm run check:migrations -- --all    (replay everything; see below)
//
// WHY IT ONLY REPLAYS THE UNAPPLIED ONES (2026-08-14)
//   It used to replay all of them against whatever database it was pointed
//   at, which meant pointing it at production and re-running history on top
//   of the present. That cannot pass, and it had been failing for a long time
//   for reasons that were never anybody's bug:
//
//     0003  cannot change name of view column "original_purchase_date"
//           to "posted_date_estimated"
//     0010  cannot drop columns from view
//
//   Both are the same shape. 0010 creates analytics.inventory_health; later
//   migrations widen it. Replaying 0010 asks Postgres to narrow the view back
//   to its 2026 shape, and CREATE OR REPLACE VIEW may not drop or rename a
//   column. That is not drift and not a defect in 0010. It is what a migration
//   chain is: a sequence applied once, in order, each step assuming the state
//   the previous one left. Any early view definition that a later migration
//   widened will fail this way, so the old behaviour could only ever go red.
//
//   The two questions actually worth asking are asked elsewhere and here:
//
//     "do all migrations still reproduce the schema from nothing?"
//         -> .github/workflows/migration-integrity.yml, which applies every
//            migration from 0001 to an empty database and diffs the result
//            against supabase/schema-snapshot.json. That is the real
//            regression check and it runs on every PR.
//
//     "will the migration I just wrote apply to the database I have?"
//         -> this file. It is the question you have before you commit, and
//            replaying already-applied history only ever obscured the answer.
//
//   --all restores the old replay for the one case where it is meaningful:
//   an empty or freshly-built database, where "already applied" is empty
//   anyway and the flag simply makes that explicit.
// ============================================================================

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client as PgClient } from 'pg';
import { stripOuterTransaction } from '../lib/migration-sql.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'supabase', 'migrations');

async function main(): Promise<void> {
  const dbUrl = process.env.SUPABASE_DB_URL;
  if (!dbUrl) {
    console.log('SUPABASE_DB_URL not set — skipping migration check (this is fine in CI).');
    return;
  }

  const allFiles = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .filter((f) => statSync(join(MIGRATIONS_DIR, f)).isFile())
    .sort();

  const replayAll = process.argv.includes('--all');

  const pg = new PgClient({
    connectionString: dbUrl,
    ssl: dbUrl.includes('localhost') ? undefined : { rejectUnauthorized: false },
  });
  await pg.connect();

  try {
    const applied = replayAll ? new Set<string>() : await appliedMigrations(pg);
    const files = allFiles.filter((f) => !applied.has(f));
    const skipped = allFiles.length - files.length;

    if (files.length === 0) {
      console.log(
        `All ${allFiles.length} migrations are already applied to ${maskUrl(dbUrl)}; ` +
          'nothing new to check.',
      );
      // The posture check still has something to say even with no new
      // migrations, so it runs before we leave.
      await pg.query('BEGIN');
      await verifyRlsPosture(pg);
      await pg.query('ROLLBACK');
      return;
    }

    console.log(
      `Checking ${files.length} unapplied migration(s) against ${maskUrl(dbUrl)}` +
        (skipped > 0 ? ` (${skipped} already applied, not replayed)` : '') +
        ' ...',
    );

    await pg.query('BEGIN');
    for (const file of files) {
      const sql = stripOuterTransaction(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
      const start = Date.now();
      try {
        await pg.query(sql);
        console.log(`  ✓ ${file}  (${Date.now() - start}ms)`);
      } catch (err) {
        const e = err as Error;
        console.error(`  ✗ ${file}`);
        console.error(`    ${e.message}`);
        await pg.query('ROLLBACK').catch(() => {});
        process.exit(1);
      }
    }
    // Post-apply state checks. These run INSIDE the rollback transaction so
    // they validate the state of the database AFTER the full migration set
    // has been applied. Catches drift introduced by a new migration (e.g. a
    // new table created without RLS) before the migration lands in main.
    await verifyRlsPosture(pg);

    // Always roll back. This is a check, not a real apply.
    await pg.query('ROLLBACK');
    console.log(
      `${files.length} unapplied migration(s) parsed cleanly. ` +
        'Rolled back; your database is untouched.',
    );
  } finally {
    await pg.end();
  }
}

function maskUrl(url: string): string {
  return url.replace(/\/\/[^:]+:[^@]+@/, '//***:***@');
}

/**
 * Filenames already recorded in meta.migration_history.
 *
 * A database that has never been migrated has no meta schema at all, and that
 * is the case where replaying everything is exactly right, so a missing table
 * returns the empty set rather than an error.
 */
async function appliedMigrations(pg: PgClient): Promise<Set<string>> {
  const { rows } = await pg.query<{ filename: string }>(
    `SELECT filename FROM meta.migration_history`,
  ).catch(() => ({ rows: [] as { filename: string }[] }));
  return new Set(rows.map((r) => r.filename));
}

/**
 * Every table in raw/brain/ops/meta must have RLS enabled after the full
 * migration set applies. Defense-in-depth — anon/authenticated are already
 * blocked at the schema-USAGE level today, but RLS adds the row-level
 * check so a future migration that accidentally grants schema USAGE
 * doesn't expose every row. See 0026_enable_rls_lockdown.sql.
 */
async function verifyRlsPosture(pg: PgClient): Promise<void> {
  const { rows } = await pg.query<{ schemaname: string; tablename: string }>(
    `SELECT t.schemaname, t.tablename
       FROM pg_tables t
       JOIN pg_class c   ON c.relname = t.tablename
       JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = t.schemaname
      WHERE t.schemaname IN ('raw', 'brain', 'ops', 'meta')
        AND NOT c.relrowsecurity
      ORDER BY t.schemaname, t.tablename`,
  );
  if (rows.length > 0) {
    console.error('');
    console.error(`✗ ${rows.length} table(s) without RLS in raw/brain/ops/meta:`);
    for (const r of rows) {
      console.error(`    ${r.schemaname}.${r.tablename}`);
    }
    console.error('');
    console.error('Every table in raw/brain/ops/meta must have RLS enabled. See ' +
      '0026_enable_rls_lockdown.sql for the pattern: ALTER TABLE x ENABLE ROW LEVEL ' +
      'SECURITY + CREATE POLICY operator_readwrite_all FOR ALL TO operator_readwrite.');
    await pg.query('ROLLBACK').catch(() => {});
    process.exit(1);
  }
  console.log(`  ✓ RLS posture: all tables in raw/brain/ops/meta have RLS enabled`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
