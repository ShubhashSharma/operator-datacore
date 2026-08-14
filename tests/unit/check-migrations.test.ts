// ============================================================================
// check-migrations.test.ts
//
// stripOuterTransaction is what stops `npm run check:migrations` writing to
// the database it claims to leave untouched. Every migration opens BEGIN; and
// closes COMMIT;, Postgres has no nested transactions, so a COMMIT inside the
// checker's transaction commits the checker's transaction and the migration
// lands for real. These tests hold the two properties that matter: the outer
// pair is removed, and nothing inside a dollar-quoted body is.
// ============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripOuterTransaction } from '../../src/lib/migration-sql.js';

test('removes the migration\'s own outer BEGIN and COMMIT', () => {
  const out = stripOuterTransaction(
    ['BEGIN;', 'CREATE TABLE brain.t (id INT);', 'COMMIT;'].join('\n'),
  );
  assert.equal(out.includes('BEGIN;'), false);
  assert.equal(out.includes('COMMIT;'), false);
  assert.equal(out.includes('CREATE TABLE brain.t (id INT);'), true);
});

test('is case and whitespace insensitive', () => {
  const out = stripOuterTransaction(['  begin ; ', 'SELECT 1;', '\tCommit;\t'].join('\n'));
  assert.equal(out.trim(), 'SELECT 1;');
});

test('leaves a plpgsql BEGIN inside a DO block alone', () => {
  const sql = [
    'BEGIN;',
    'DO $$',
    'BEGIN',
    '  RAISE NOTICE \'hello\';',
    'END $$;',
    'COMMIT;',
  ].join('\n');
  const out = stripOuterTransaction(sql);
  // The block's own BEGIN carries no semicolon, so it must survive whole.
  assert.equal(out.includes('\nBEGIN\n'), true);
  assert.equal(out.includes('END $$;'), true);
  // ...while the transaction control around it is gone.
  assert.equal(/^\s*BEGIN;\s*$/m.test(out), false);
  assert.equal(/^\s*COMMIT;\s*$/m.test(out), false);
});

test('leaves a semicolon-terminated BEGIN; inside a dollar-quoted body alone', () => {
  // Contrived, but this is the case the dollar-quote tracking exists for: a
  // function body that happens to contain the literal text BEGIN; on its own
  // line must not be rewritten.
  const sql = ['BEGIN;', 'CREATE FUNCTION f() RETURNS void AS $body$', 'BEGIN;', '$body$ LANGUAGE sql;', 'COMMIT;'].join('\n');
  const out = stripOuterTransaction(sql);
  const lines = out.split('\n');
  assert.equal(lines.filter((l) => /^\s*BEGIN;\s*$/.test(l)).length, 1, 'the body\'s BEGIN; survives');
  assert.equal(lines[0], 'CREATE FUNCTION f() RETURNS void AS $body$');
});

test('handles a migration with no transaction control at all', () => {
  const sql = 'SELECT 1;\nSELECT 2;';
  assert.equal(stripOuterTransaction(sql), sql);
});

test('does not touch COMMIT appearing as part of a longer statement', () => {
  const sql = "BEGIN;\nSELECT 'COMMIT;' AS literal;\nCOMMIT;";
  const out = stripOuterTransaction(sql);
  assert.equal(out.trim(), "SELECT 'COMMIT;' AS literal;");
});
