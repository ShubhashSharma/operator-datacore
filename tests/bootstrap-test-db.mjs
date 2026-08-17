#!/usr/bin/env node
// ============================================================================
// tests/bootstrap-test-db.mjs
// Build the whole schema, from migration 0001, on a throwaway Postgres, so the
// SQL model tests have a real database to assert against.
//
// WHY THIS EXISTS
//   The forecast model in 0079 is several hundred lines of window functions and
//   gated CTEs. Its failure mode is not an error, it is a plausible number that
//   is wrong, and no amount of `npm run check:migrations` catches that: that CLI
//   proves a migration PARSES, not that the arithmetic is right.
//
//   Asserting the arithmetic needs controlled inputs. Against the live lake the
//   answer depends on 351,712 rows of real history that change nightly, so there
//   is no expected value to compare with. Against a database seeded with twelve
//   flat months there is exactly one right answer, and if the seasonal index is
//   double-applied the December cell reads 9x instead of 3x and the test says so.
//
//   This is not "fixture data" in the sense the house rule forbids (see
//   tests/sql/README.md and supabase/seed/README.md). Nothing here is ever
//   committed to a real database, nothing ships, and no dashboard can read it.
//   It is a disposable cluster that exists for the length of one test run.
//
// WHAT IT SHIMS, AND WHY THAT IS HONEST
//   The migration chain needs pg_cron and pg_net. Supabase ships them; stock
//   Postgres does not, which is why .github/workflows/migration-integrity.yml
//   pins supabase/postgres rather than the postgres image. On a developer laptop
//   there is usually no such image, so this script creates a `cron` schema whose
//   schedule/unschedule are recording no-ops, and a `net` schema stub.
//
//   The shim records into cron.job, so a migration that schedules a job can still
//   be asserted on: tests/model/forecast-v2.test.ts checks that 0079 registered
//   'operator-datacore-forecast-v2'. What the shim does NOT prove is that pg_cron
//   accepts the schedule expression. CI does prove that, on the real image. The
//   two layers are deliberate: this one is fast and local, that one is faithful.
//
// USAGE
//   node tests/bootstrap-test-db.mjs postgresql://postgres@localhost:5464/postgres
//   ...then point FORECAST_TEST_DB_URL at the same URL and run `npm run test:model`.
// ============================================================================

import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'supabase', 'migrations');

// The roles the chain's RLS policies and GRANTs reference. Same list as the
// "Bootstrap Supabase roles" step in .github/workflows/migration-integrity.yml.
const ROLES = [
  ['anon', ''],
  ['authenticated', ''],
  ['service_role', 'BYPASSRLS'],
  ['operator_readwrite', ''],
  ['operator_readonly', ''],
];

const CRON_SHIM = `
CREATE SCHEMA IF NOT EXISTS cron;
CREATE TABLE IF NOT EXISTS cron.job (
  jobid    BIGSERIAL PRIMARY KEY,
  jobname  TEXT UNIQUE,
  schedule TEXT,
  command  TEXT
);
CREATE OR REPLACE FUNCTION cron.schedule(p_name TEXT, p_schedule TEXT, p_command TEXT)
RETURNS BIGINT LANGUAGE plpgsql AS $shim$
DECLARE v_id BIGINT;
BEGIN
  -- Real pg_cron RAISEs on a duplicate jobname. Reproduce that: it is the whole
  -- reason migration 0073 introduced the unschedule-first pattern, and a shim
  -- that quietly upserted would let a non-re-runnable migration pass here and
  -- fail on the real image.
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = p_name) THEN
    RAISE EXCEPTION 'Jobname already exists: %', p_name;
  END IF;
  INSERT INTO cron.job (jobname, schedule, command)
  VALUES (p_name, p_schedule, p_command) RETURNING jobid INTO v_id;
  RETURN v_id;
END $shim$;
CREATE OR REPLACE FUNCTION cron.unschedule(p_name TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql AS $shim$
BEGIN
  DELETE FROM cron.job WHERE jobname = p_name;
  RETURN TRUE;
END $shim$;
CREATE SCHEMA IF NOT EXISTS net;
`;

/**
 * Stock Postgres cannot CREATE EXTENSION pg_cron / pg_net. Comment those two
 * lines out and leave every other byte of the migration untouched, so what runs
 * here is as close to what runs in production as the host allows.
 */
function stripUnavailableExtensions(sql) {
  return sql.replace(
    /^\s*CREATE EXTENSION IF NOT EXISTS\s+(pg_cron|pg_net)\s*;/gim,
    '-- [test-bootstrap] $1 shimmed, see tests/bootstrap-test-db.mjs',
  );
}

async function main() {
  const url = process.argv[2] ?? process.env.FORECAST_TEST_DB_URL;
  if (!url) {
    console.error('Usage: node tests/bootstrap-test-db.mjs <postgres-url>');
    console.error('Refusing to guess a connection string. This script DROPs schemas.');
    process.exit(1);
  }
  if (!/localhost|127\.0\.0\.1/.test(url)) {
    console.error(`Refusing to bootstrap a non-local database: ${url}`);
    console.error('This script drops and rebuilds every schema. It is for throwaway clusters only.');
    process.exit(1);
  }

  const client = new pg.Client({ connectionString: url });
  await client.connect();

  for (const [role, opts] of ROLES) {
    await client.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${role}') THEN
        CREATE ROLE ${role} NOLOGIN ${opts};
      END IF;
    END $$;`);
  }
  console.log(`roles ready: ${ROLES.map((r) => r[0]).join(', ')}`);

  await client.query(CRON_SHIM);
  console.log('cron/net shim installed');

  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
  let applied = 0;
  for (const file of files) {
    const sql = stripUnavailableExtensions(readFileSync(join(MIGRATIONS, file), 'utf8'));
    try {
      await client.query(sql);
      applied += 1;
    } catch (err) {
      console.error(`\nFAILED on ${file}\n${err.message}`);
      await client.end();
      process.exit(1);
    }
  }
  console.log(`applied ${applied} migrations`);

  const { rows } = await client.query(
    `SELECT table_schema, count(*)::int AS n
       FROM information_schema.tables
      WHERE table_schema IN ('meta','raw','brain','ops','analytics')
      GROUP BY table_schema ORDER BY table_schema`,
  );
  for (const r of rows) console.log(`  ${r.table_schema}: ${r.n} tables/views`);

  await client.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
