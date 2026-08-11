// ============================================================================
// Sponsored Products — daily targeting report → brain.ads_sp_targeting_daily.
//
// Report type: spTargeting
// Granularity: campaign + ad group + keyword/target + date
//
// What this fills: keyword- and target-level spend, clicks and attributed
// sales — the level /ppc-audit needs to raise or cut a bid, and the level
// spAdvertisedProduct (brain.ads_sp_daily) cannot answer because it groups by
// advertised ASIN.
//
// Why it exists: brain.ads_sp_targeting_daily was populated between
// 2026-04-19 and 2026-06-17 by something outside this repo and then stopped.
// Nothing here wrote it — no CLI, no workflow, no npm script; the only mention
// was a comment in import-ads-entity-names.ts. So it was never "stale", it was
// unowned, and it could not self-heal. This module is the owner.
//
// entity_key: keywordId when Amazon supplies one (manual keyword targeting),
// else the targeting expression (auto campaigns, product/category targets).
// The table's PK is (metric_date, campaign_id, ad_group_id, entity_key), so a
// stable non-null key matters — an auto campaign has no keywordId but always
// has a targeting expression.
// ============================================================================

import type { Client as PgClient } from 'pg';
import type { AdsApiClient } from './client.js';
import {
  createReport,
  downloadReport,
  pollReport,
  type GetReportResponse,
  type PollOptions,
} from './reports.js';

const SP_TARGETING_COLUMNS = [
  'date',
  'campaignId',
  'adGroupId',
  'keywordId',
  'keyword',
  'keywordType',
  'matchType',
  'targeting',
  'impressions',
  'clicks',
  'cost',
  'sales1d',
  'sales7d',
  'sales14d',
  'sales30d',
  'unitsSoldClicks1d',
  'unitsSoldClicks7d',
  'unitsSoldClicks14d',
  'unitsSoldClicks30d',
] as const;

interface SpTargetingRow {
  date: string;
  campaignId: string | number;
  adGroupId: string | number;
  keywordId?: string | number;
  keyword?: string;
  keywordType?: string;
  matchType?: string;
  targeting?: string;
  impressions?: number;
  clicks?: number;
  cost?: number;
  sales1d?: number;
  sales7d?: number;
  sales14d?: number;
  sales30d?: number;
  unitsSoldClicks1d?: number;
  unitsSoldClicks7d?: number;
  unitsSoldClicks14d?: number;
  unitsSoldClicks30d?: number;
}

export interface IngestSpTargetingOptions {
  adsClient: AdsApiClient;
  pg: PgClient;
  profileId: string;
  /** Inclusive. Format YYYY-MM-DD. */
  startDate: string;
  /** Inclusive. Format YYYY-MM-DD. */
  endDate: string;
  /** Currency code to stamp on rows (the Ads report does not include it). */
  currencyCode: string;
  poll?: PollOptions;
}

export interface IngestSpTargetingResult {
  reportId: string;
  status: string;
  rowsFetched: number;
  rowsUpserted: number;
}

/**
 * End-to-end SP targeting ingest: create → poll → download → upsert.
 * Idempotent for the same date range — re-running replaces rows for that window.
 */
export async function ingestSpTargetingDaily(
  opts: IngestSpTargetingOptions,
): Promise<IngestSpTargetingResult> {
  const created = await createReport(opts.adsClient, {
    name: `operator-datacore SP targeting ${opts.startDate}_${opts.endDate}`,
    startDate: opts.startDate,
    endDate: opts.endDate,
    configuration: {
      adProduct: 'SPONSORED_PRODUCTS',
      groupBy: ['targeting'],
      columns: [...SP_TARGETING_COLUMNS],
      reportTypeId: 'spTargeting',
      timeUnit: 'DAILY',
      format: 'GZIP_JSON',
    },
  });

  const completed: GetReportResponse = await pollReport(
    opts.adsClient,
    created.reportId,
    opts.poll ?? {},
  );

  const rows = await downloadReport<SpTargetingRow>(completed.url!);

  let upserted = 0;
  for (const r of rows) {
    const campaignId = String(r.campaignId);
    const adGroupId = String(r.adGroupId);
    const keywordId = r.keywordId !== undefined && r.keywordId !== null ? String(r.keywordId) : null;
    const targeting = r.targeting ?? null;
    // Auto campaigns and product/category targets carry no keywordId, so fall
    // back to the targeting expression. Skipping the row would silently drop
    // all auto-campaign spend from keyword analysis.
    const entityKey = keywordId ?? targeting;
    if (!entityKey) continue;

    await opts.pg.query(
      `INSERT INTO brain.ads_sp_targeting_daily (
        metric_date, profile_id, campaign_id, ad_group_id, entity_key,
        keyword_id, keyword_text, targeting_expr, match_type,
        impressions, clicks, cost,
        sales_1d, sales_7d, sales_14d, sales_30d,
        units_sold_1d, units_sold_7d, units_sold_14d, units_sold_30d,
        currency_code, source_report_id, raw_id, ingested_at
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8, $9,
        $10, $11, $12,
        $13, $14, $15, $16,
        $17, $18, $19, $20,
        $21, $22, NULL, NOW()
      )
      ON CONFLICT (metric_date, campaign_id, ad_group_id, entity_key) DO UPDATE SET
        profile_id        = EXCLUDED.profile_id,
        keyword_id        = EXCLUDED.keyword_id,
        keyword_text      = EXCLUDED.keyword_text,
        targeting_expr    = EXCLUDED.targeting_expr,
        match_type        = EXCLUDED.match_type,
        impressions       = EXCLUDED.impressions,
        clicks            = EXCLUDED.clicks,
        cost              = EXCLUDED.cost,
        sales_1d          = EXCLUDED.sales_1d,
        sales_7d          = EXCLUDED.sales_7d,
        sales_14d         = EXCLUDED.sales_14d,
        sales_30d         = EXCLUDED.sales_30d,
        units_sold_1d     = EXCLUDED.units_sold_1d,
        units_sold_7d     = EXCLUDED.units_sold_7d,
        units_sold_14d    = EXCLUDED.units_sold_14d,
        units_sold_30d    = EXCLUDED.units_sold_30d,
        currency_code     = EXCLUDED.currency_code,
        source_report_id  = EXCLUDED.source_report_id,
        ingested_at       = NOW()`,
      [
        r.date,
        opts.profileId,
        campaignId,
        adGroupId,
        entityKey,
        keywordId,
        r.keyword ?? null,
        targeting,
        r.matchType ?? r.keywordType ?? null,
        r.impressions ?? 0,
        r.clicks ?? 0,
        r.cost ?? 0,
        r.sales1d ?? 0,
        r.sales7d ?? 0,
        r.sales14d ?? 0,
        r.sales30d ?? 0,
        r.unitsSoldClicks1d ?? 0,
        r.unitsSoldClicks7d ?? 0,
        r.unitsSoldClicks14d ?? 0,
        r.unitsSoldClicks30d ?? 0,
        opts.currencyCode,
        created.reportId,
      ],
    );
    upserted += 1;
  }

  return {
    reportId: created.reportId,
    status: completed.status,
    rowsFetched: rows.length,
    rowsUpserted: upserted,
  };
}
