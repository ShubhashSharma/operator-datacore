// ============================================================================
// schema-fingerprint.ts (lib)
// Pure types + comparison logic for the schema fingerprint. Split out of the
// CLI so tests can import it without executing the CLI's main().
// ============================================================================

export const SCHEMAS = ['raw', 'brain', 'ops', 'analytics', 'meta'];

export interface SchemaFingerprint {
  schemas: string[];
  tables: Record<string, {
    columns: string[];
    primaryKey: string[];
    indexes: string[];
    policies: string[];
    rlsEnabled: boolean;
  }>;
  views: Record<string, string>;
  functions: Record<string, string>;
}

/** Collapse all whitespace runs so formatting never registers as drift. */
export function norm(sql: string | null | undefined): string {
  if (!sql) return '';
  return sql.replace(/\s+/g, ' ').trim();
}

/**
 * Diff two fingerprints into a flat list of human-readable drift lines.
 * Empty array == the schemas match. Pure, so it is unit-testable.
 */
export function diffFingerprints(
  expected: SchemaFingerprint,
  actual: SchemaFingerprint,
): string[] {
  const drift: string[] = [];
  const cmpKeys = (kind: string, a: Record<string, unknown>, b: Record<string, unknown>) => {
    for (const k of Object.keys(a).sort()) {
      if (!(k in b)) drift.push(`MISSING ${kind}: ${k} (in snapshot, not in built schema)`);
    }
    for (const k of Object.keys(b).sort()) {
      if (!(k in a)) drift.push(`EXTRA ${kind}: ${k} (in built schema, not in snapshot)`);
    }
  };

  cmpKeys('table', expected.tables, actual.tables);
  cmpKeys('view', expected.views, actual.views);
  cmpKeys('function', expected.functions, actual.functions);

  for (const t of Object.keys(expected.tables).sort()) {
    const e = expected.tables[t];
    const a = actual.tables[t];
    if (!e || !a) continue;
    const listCmp = (label: string, ev: string[], av: string[]) => {
      const missing = ev.filter((x) => !av.includes(x));
      const extra = av.filter((x) => !ev.includes(x));
      for (const m of missing) drift.push(`${t}: missing ${label}: ${m}`);
      for (const x of extra) drift.push(`${t}: unexpected ${label}: ${x}`);
    };
    listCmp('column', e.columns, a.columns);
    listCmp('index', e.indexes, a.indexes);
    listCmp('policy', e.policies, a.policies);
    if (e.primaryKey.join(',') !== a.primaryKey.join(',')) {
      drift.push(`${t}: primary key ${JSON.stringify(e.primaryKey)} != ${JSON.stringify(a.primaryKey)}`);
    }
    if (e.rlsEnabled !== a.rlsEnabled) {
      drift.push(`${t}: RLS enabled ${e.rlsEnabled} != ${a.rlsEnabled}`);
    }
  }
  for (const v of Object.keys(expected.views).sort()) {
    if (v in actual.views && expected.views[v] !== actual.views[v]) {
      drift.push(`${v}: view definition differs`);
    }
  }
  for (const f of Object.keys(expected.functions).sort()) {
    if (f in actual.functions && expected.functions[f] !== actual.functions[f]) {
      drift.push(`${f}: function body differs`);
    }
  }
  return drift;
}

