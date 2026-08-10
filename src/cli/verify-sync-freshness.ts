#!/usr/bin/env tsx
// ============================================================================
// verify-sync-freshness.ts
// Dead-man's-switch alert for the daily-sync pipeline.
//
// Reads meta.sync_freshness (migration 0037) and exits non-zero if any
// alertable object's hours_since_last_success exceeds the inline per-object
// cadence baked into the view. Runs as the final step of daily-sync.yml so
// the GitHub Actions email-on-failure becomes the single high-signal alert
// replacing the previous noisy per-step failures.
//
// Usage:
//   npm run verify-sync-freshness                  # reap orphans, alert on stale rows
//   npm run verify-sync-freshness -- --dry-run     # report-only, never exits 1
//   npm run verify-sync-freshness -- --no-reap     # skip the orphan sweep
//
// Before reading the view it calls meta.reap_orphaned_sync_runs (migration
// 0063), which closes sync_run rows abandoned at status='running' by a process
// that died before its closing UPDATE. Without the sweep those orphans make an
// object read as permanently "in progress", which is how SQP sat ~29 days
// stale while looking busy rather than broken. --dry-run implies --no-reap:
// a report-only invocation must not write.
//
// Output is JSON-ish stderr lines + a summary banner. Designed to be readable
// in the GH Actions log without parsing.
// ============================================================================

import { parseArgs } from 'node:util';
import { getPgClient } from '../lib/supabase.js';
import {
  settlementMarketplaceStale,
  type SettlementStaleVerdict,
} from '../lib/settlement-freshness.js';

interface FreshnessRow {
  object: string;
  source: string | null;
  last_success_at: string | null;
  last_run_started_at: string | null;
  last_run_status: string | null;
  failures_last_24h: number;
  successes_last_7d: number;
  expected_max_hours_since_success: number | null;
  hours_since_last_success: string | null;  // pg returns numeric as string
}

interface SettlementMktQueryRow {
  marketplace_id: string;
  latest_end: string | null;
  prior_end: string | null;
  n: string; // count(*) comes back as string
}

/**
 * Query the two most-recent settlement_end_dates per marketplace and apply the
 * self-calibrating staleness rule. Returns one verdict per stale region.
 */
async function checkSettlementMarketplaces(
  pg: Awaited<ReturnType<typeof getPgClient>>,
): Promise<SettlementStaleVerdict[]> {
  const { rows } = await pg.query<SettlementMktQueryRow>(`
    SELECT marketplace_id,
           (array_agg(settlement_end_date ORDER BY settlement_end_date DESC))[1]::text AS latest_end,
           (array_agg(settlement_end_date ORDER BY settlement_end_date DESC))[2]::text AS prior_end,
           count(*) AS n
      FROM brain.settlements
     GROUP BY marketplace_id
  `);
  const now = Date.now();
  const verdicts: SettlementStaleVerdict[] = [];
  for (const r of rows) {
    const v = settlementMarketplaceStale(
      {
        marketplaceId: r.marketplace_id,
        latestEndMs: r.latest_end ? Date.parse(r.latest_end) : null,
        priorEndMs: r.prior_end ? Date.parse(r.prior_end) : null,
        count: parseInt(r.n, 10),
      },
      now,
    );
    if (v) verdicts.push(v);
  }
  return verdicts;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
      'no-reap': { type: 'boolean', default: false },
    },
  });
  const dryRun = !!values['dry-run'];
  // --dry-run is a read-only contract, so it implies --no-reap.
  const reap = !values['no-reap'] && !dryRun;

  const pg = await getPgClient();
  try {
    if (reap) {
      const { rows: reaped } = await pg.query<{ object: string; source: string | null; reaped: string }>(
        'SELECT object, source, reaped::text FROM meta.reap_orphaned_sync_runs()',
      );
      if (reaped.length > 0) {
        const total = reaped.reduce((n, r) => n + parseInt(r.reaped, 10), 0);
        console.log(`Reaped ${total} orphaned 'running' sync_run row(s):`);
        for (const r of reaped) {
          console.log(`  · ${r.object.padEnd(38)} ${String(r.reaped).padStart(4)} row(s)`);
        }
        console.log('');
      }
    }

    const { rows } = await pg.query<FreshnessRow>(`
      SELECT object, source, last_success_at::text, last_run_started_at::text,
             last_run_status, failures_last_24h, successes_last_7d,
             expected_max_hours_since_success, hours_since_last_success::text
        FROM meta.sync_freshness
       ORDER BY
         (expected_max_hours_since_success IS NULL),
         hours_since_last_success DESC NULLS FIRST
    `);

    console.log('operator-datacore — sync-freshness check');
    console.log('----------------------------------------');
    console.log(`  Objects tracked: ${rows.length}`);
    console.log('');

    const stale: FreshnessRow[] = [];
    const fresh: FreshnessRow[] = [];
    const unalertable: FreshnessRow[] = [];

    for (const r of rows) {
      const cap = r.expected_max_hours_since_success;
      if (cap === null) { unalertable.push(r); continue; }
      const hrs = r.hours_since_last_success === null ? Infinity : parseFloat(r.hours_since_last_success);
      if (!isFinite(hrs) || hrs > cap) stale.push(r);
      else fresh.push(r);
    }

    if (stale.length > 0) {
      console.log(`STALE — ${stale.length} object(s) over their cadence:`);
      for (const r of stale) {
        const hrs = r.hours_since_last_success ?? '(never)';
        const last = r.last_success_at ?? '(never)';
        console.log(`  ✗ ${r.object.padEnd(38)} ${String(hrs).padStart(8)}h since last success (cap ${r.expected_max_hours_since_success}h) — last ok ${last}, last run ${r.last_run_status ?? '?'}, ${r.failures_last_24h} failure(s) in 24h`);
      }
      console.log('');
    }

    if (fresh.length > 0) {
      console.log(`FRESH — ${fresh.length} object(s) within their cadence:`);
      for (const r of fresh) {
        console.log(`  ✓ ${r.object.padEnd(38)} ${String(r.hours_since_last_success).padStart(8)}h since last success (cap ${r.expected_max_hours_since_success}h)`);
      }
      console.log('');
    }

    if (unalertable.length > 0) {
      console.log(`UNALERTED — ${unalertable.length} object(s) with no cadence configured (operator-driven or intermittent):`);
      for (const r of unalertable) {
        console.log(`  · ${r.object.padEnd(38)} last ok ${r.last_success_at ?? '(never)'}`);
      }
      console.log('');
    }

    // Per-marketplace settlement recency. The object-level check above only
    // sees the settlement SYNC RUN; this catches a single region going dark
    // while the run keeps succeeding (see settlement-freshness.ts).
    const staleMarkets = await checkSettlementMarketplaces(pg);
    if (staleMarkets.length > 0) {
      console.log(`STALE (settlements, per marketplace) — ${staleMarkets.length} region(s) overdue:`);
      for (const v of staleMarkets) {
        console.log(`  ✗ settlements ${v.code.padEnd(4)} (${v.marketplaceId})  ${v.daysSinceLatest}d since last settlement (cadence ~${v.priorGapDays}d, cap ${v.thresholdDays}d)`);
      }
      console.log('');
    }

    const failures = stale.length + staleMarkets.length;
    if (failures > 0 && !dryRun) {
      console.error(`FAIL: ${stale.length} sync object(s) over cadence, ${staleMarkets.length} settlement region(s) stale. See above for details.`);
      process.exit(1);
    }
    if (failures > 0 && dryRun) {
      console.log(`--dry-run set — would exit 1 (${stale.length} stale object(s), ${staleMarkets.length} stale settlement region(s)). Returning 0 anyway.`);
    } else {
      console.log('OK: all alertable sync objects and settlement regions are within cadence.');
    }
  } finally {
    try { await pg.end(); } catch { /* */ }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
