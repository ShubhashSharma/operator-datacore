#!/usr/bin/env tsx
// ============================================================================
// schema-fingerprint.ts
// Emit a normalised, deterministic fingerprint of the lake's schema (tables,
// columns, primary keys, indexes, views, functions, RLS policies) as JSON.
//
// Why: migrations 0043-0050 were applied to prod and then deleted from the
// repo, so `npm run migrate` on a fresh database no longer reproduced prod.
// Nobody noticed for weeks because nothing ever built from clean. This CLI is
// the comparison primitive for the migration-integrity CI job: build a fresh
// database from 0001, fingerprint it, and diff against the committed prod
// snapshot (supabase/schema-snapshot.json).
//
// Usage:
//   npm run schema-fingerprint                    # print to stdout
//   npm run schema-fingerprint -- --out FILE      # write to FILE
//   npm run schema-fingerprint -- --compare FILE  # diff vs FILE, exit 1 on drift
//
// Connection comes from SUPABASE_DB_URL (same as every other CLI). Only the
// five lake schemas are covered; `public`, `cron`, `extensions` and Supabase's
// internal schemas are deliberately out of scope.
//
// Normalisation rules (so cosmetic differences never fail CI):
//   - whitespace in defaults / view bodies / function bodies is collapsed
//   - everything is sorted deterministically
//   - grants, ownership, extension versions and sequence values are EXCLUDED
//     (they legitimately differ between prod and a throwaway CI container)
// ============================================================================

import { parseArgs } from 'node:util';
import { readFileSync, writeFileSync } from 'node:fs';
import { getPgClient } from '../lib/supabase.js';
import {
  SCHEMAS,
  norm,
  diffFingerprints,
  type SchemaFingerprint,
} from '../lib/schema-fingerprint.js';

async function buildFingerprint(): Promise<SchemaFingerprint> {
  const pg = await getPgClient();
  try {
    const fp: SchemaFingerprint = { schemas: SCHEMAS, tables: {}, views: {}, functions: {} };

    const { rows: tables } = await pg.query<{ sch: string; tbl: string; rls: boolean }>(
      `SELECT n.nspname sch, c.relname tbl, c.relrowsecurity rls
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY($1) AND c.relkind = 'r'
        ORDER BY 1, 2`,
      [SCHEMAS],
    );

    const { rows: cols } = await pg.query<{
      sch: string; tbl: string; col: string; typ: string; nullable: string; def: string | null;
    }>(
      `SELECT table_schema sch, table_name tbl, column_name col,
              COALESCE(
                CASE WHEN data_type = 'USER-DEFINED' THEN udt_name
                     WHEN data_type = 'ARRAY' THEN ltrim(udt_name, '_') || '[]'
                     ELSE data_type END, '?') typ,
              is_nullable nullable, column_default def
         FROM information_schema.columns
        WHERE table_schema = ANY($1)
        ORDER BY table_schema, table_name, ordinal_position`,
      [SCHEMAS],
    );

    const { rows: pks } = await pg.query<{ sch: string; tbl: string; col: string; pos: number }>(
      `SELECT n.nspname sch, c.relname tbl, a.attname col,
              array_position(i.indkey, a.attnum) pos
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
        WHERE i.indisprimary AND n.nspname = ANY($1)
        ORDER BY 1, 2, 4`,
      [SCHEMAS],
    );

    const { rows: idxs } = await pg.query<{ sch: string; tbl: string; def: string }>(
      `SELECT schemaname sch, tablename tbl, indexdef def
         FROM pg_indexes WHERE schemaname = ANY($1) ORDER BY 1, 2, 3`,
      [SCHEMAS],
    );

    const { rows: pols } = await pg.query<{ sch: string; tbl: string; pol: string }>(
      `SELECT schemaname sch, tablename tbl, policyname pol
         FROM pg_policies WHERE schemaname = ANY($1) ORDER BY 1, 2, 3`,
      [SCHEMAS],
    );

    for (const t of tables) {
      const key = `${t.sch}.${t.tbl}`;
      fp.tables[key] = {
        columns: cols
          .filter((c) => c.sch === t.sch && c.tbl === t.tbl)
          .map((c) => `${c.col} ${c.typ}${c.nullable === 'NO' ? ' NOT NULL' : ''}${c.def ? ` DEFAULT ${norm(c.def)}` : ''}`),
        primaryKey: pks.filter((p) => p.sch === t.sch && p.tbl === t.tbl).map((p) => p.col),
        indexes: idxs
          .filter((i) => i.sch === t.sch && i.tbl === t.tbl)
          .map((i) => norm(i.def))
          .sort(),
        policies: pols.filter((p) => p.sch === t.sch && p.tbl === t.tbl).map((p) => p.pol).sort(),
        rlsEnabled: t.rls,
      };
    }

    const { rows: views } = await pg.query<{ sch: string; nm: string; def: string }>(
      `SELECT n.nspname sch, c.relname nm, pg_get_viewdef(c.oid, true) def
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY($1) AND c.relkind IN ('v', 'm')
        ORDER BY 1, 2`,
      [SCHEMAS],
    );
    for (const v of views) fp.views[`${v.sch}.${v.nm}`] = norm(v.def);

    const { rows: fns } = await pg.query<{ sch: string; nm: string; args: string; def: string }>(
      `SELECT n.nspname sch, p.proname nm, pg_get_function_identity_arguments(p.oid) args,
              pg_get_functiondef(p.oid) def
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = ANY($1)
        ORDER BY 1, 2, 3`,
      [SCHEMAS],
    );
    for (const f of fns) fp.functions[`${f.sch}.${f.nm}(${f.args})`] = norm(f.def);

    return fp;
  } finally {
    try { await pg.end(); } catch { /* already closed */ }
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { out: { type: 'string' }, compare: { type: 'string' } },
  });

  const fp = await buildFingerprint();
  const json = JSON.stringify(fp, null, 2) + '\n';

  if (values.compare) {
    const expected = JSON.parse(readFileSync(values.compare, 'utf8')) as SchemaFingerprint;
    const drift = diffFingerprints(expected, fp);
    const counts = `${Object.keys(fp.tables).length} tables, ${Object.keys(fp.views).length} views, ${Object.keys(fp.functions).length} functions`;
    if (drift.length === 0) {
      console.log(`OK: built schema matches ${values.compare} (${counts}).`);
      return;
    }
    console.error(`SCHEMA DRIFT: ${drift.length} difference(s) vs ${values.compare} (built: ${counts})`);
    console.error('');
    for (const d of drift) console.error(`  ${d}`);
    console.error('');
    console.error('A migration was applied to prod without being committed, or a committed');
    console.error('migration does not reproduce prod. Fix the chain, or regenerate the');
    console.error('snapshot with:  npm run schema-fingerprint -- --out supabase/schema-snapshot.json');
    process.exit(1);
  }

  if (values.out) {
    writeFileSync(values.out, json);
    console.log(`Wrote ${values.out} (${Object.keys(fp.tables).length} tables, ${Object.keys(fp.views).length} views, ${Object.keys(fp.functions).length} functions).`);
    return;
  }

  process.stdout.write(json);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
