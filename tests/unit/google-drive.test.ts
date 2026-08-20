// ============================================================================
// google-drive.test.ts
//
// Covers the pure helpers in src/lib/google/drive.ts. The two network calls
// (token exchange, files.get) are not tested here: they need real credentials
// and are exercised by running the importer.
//
// What is worth pinning is the staleness arithmetic, because it decides
// whether the weekly restock plan is treated as measured or modelled.
//
// Node's built-in test runner, no jest/vitest dep. Run via:
//   npm test
// ============================================================================

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  isReadableAsCsv,
  ageInDays,
  modifiedDateIso,
} from '../../src/lib/google/drive.js';

describe('isReadableAsCsv', () => {
  it('accepts the types the parser can actually read rows out of', () => {
    assert.equal(isReadableAsCsv('text/csv'), true);
    assert.equal(isReadableAsCsv('text/plain'), true);
    assert.equal(isReadableAsCsv('application/vnd.google-apps.spreadsheet'), true);
  });

  it('rejects an xlsx, which is the likely wrong file to point at', () => {
    // There is a "Stock Action.xlsx" sitting in the same drive. Pointing at it
    // must fail with a message, not download bytes the CSV parser will mangle.
    assert.equal(
      isReadableAsCsv('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
      false,
    );
    assert.equal(isReadableAsCsv('application/pdf'), false);
    assert.equal(isReadableAsCsv('application/vnd.google-apps.folder'), false);
  });
});

describe('ageInDays', () => {
  const now = new Date('2026-08-19T12:00:00.000Z');

  it('counts whole days since the file was last edited', () => {
    assert.equal(ageInDays('2026-08-19T11:00:00.000Z', now), 0);
    assert.equal(ageInDays('2026-08-18T11:00:00.000Z', now), 1);
    assert.equal(ageInDays('2026-08-12T12:00:00.000Z', now), 7);
  });

  it('puts the real 2026-06-11 gap well past the 7 day staleness line', () => {
    // The snapshot this replaced was over nine weeks old. The warning has to
    // fire on that, not shrug at it.
    assert.ok(ageInDays('2026-06-11T09:00:00.000Z', now) > 7);
    assert.equal(ageInDays('2026-06-11T12:00:00.000Z', now), 69);
  });

  it('clamps a future modifiedTime to zero rather than going negative', () => {
    // Clock skew between Google and this machine must not read as "fresh by
    // minus two days" and it must not trip the staleness warning either.
    assert.equal(ageInDays('2026-08-21T12:00:00.000Z', now), 0);
  });

  it('returns NaN for an unparseable timestamp so the caller can skip the check', () => {
    assert.ok(Number.isNaN(ageInDays('not-a-date', now)));
    assert.equal(Number.isFinite(ageInDays('not-a-date', now)), false);
  });
});

describe('modifiedDateIso', () => {
  it('takes the UTC date, which is what the snapshot is keyed on', () => {
    assert.equal(modifiedDateIso('2026-08-19T12:01:34.776Z'), '2026-08-19');
  });

  it('does not roll the date forward on a late-evening UTC edit', () => {
    // A sheet saved at 23:30 UTC still belongs to that day's count, whatever
    // local timezone the importer happens to run in.
    assert.equal(modifiedDateIso('2026-08-19T23:30:00.000Z'), '2026-08-19');
    assert.equal(modifiedDateIso('2026-08-19T00:00:00.000Z'), '2026-08-19');
  });

  it('produces the YYYY-MM-DD shape the CLI then validates', () => {
    assert.match(modifiedDateIso('2026-06-11T09:15:00.000Z'), /^\d{4}-\d{2}-\d{2}$/);
  });
});
