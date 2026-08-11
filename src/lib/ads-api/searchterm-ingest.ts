// ============================================================================
// Sponsored Products — daily search-term report → brain.ads_sp_searchterm_daily.
//
// Report type: spSearchTerm
// Granularity: campaign + ad group + keyword/target + customer search term + date
//
// What this fills: the actual queries customers typed, joined to the keyword
// that served them. This is the negative-keyword and harvest source — the
// n-gram analysis /ppc-audit runs cannot be done from targeting data alone,
// because targeting tells you what you BID on and this tells you what you
// actually MATCHED.
//
// Same ownership story as targeting-ingest.ts: the table was populated
// 2026-04-19 to 2026-06-17 by something outside this repo, then stopped, with
// no CLI or workflow writing it. This module is the owner.
//
// PK is (metric_date, campaign_id, ad_group_id, entity_key, search_term), so
// both entity_key and search_term must be non-null. entity_key is keywordId
// when present, else the targeting expression (auto campaigns).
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

const SP_SEARCH_TERM_COLUMNS = [
  'date',
  'campaignId',
  'adGroupId',
  'keywordId',
  'keyword',
  'matchType',
  'targeting',
  'searchTerm',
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

interface SpSearchTermRow {
  date: string;
  campaignId: string | number;
  adGroupId: string | number;
  keywordId?: string | number;
  keyword?: string;
  matchType?: string;
  targeting?: string;
  searchTerm?: string;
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

export interface IngestSpSearchTermOptions {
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

export interface IngestSpSearchTermResult {
  reportId: string;
  status: string;
  rowsFetched: number;
  rowsUpserted: number;
  /** Rows dropped for want of a usable primary key. Surfaced, never silent. */
  rowsSkipped: number;
}

/**
 * End-to-end SP search-term ingest: create → poll → download → upsert.
 * Idempotent for the same date range — re-running replaces rows for that window.
 */
export async function ingestSpSearchTermDaily(
  opts: IngestSpSearchTermOptions,
): Promise<IngestSpSearchTermResult> {
  const created = await createReport(opts.adsClient, {
    name: `operator-datacore SP search-term ${opts.startDate}_${opts.endDate}`,
    startDate: opts.startDate,
    endDate: opts.endDate,
    configuration: {
      adProduct: 'SPONSORED_PRODUCTS',
      groupBy: ['searchTerm'],
      columns: [...SP_SEARCH_TERM_COLUMNS],
      reportTypeId: 'spSearchTerm',
      timeUnit: 'DAILY',
      format: 'GZIP_JSON',
    },
  });

  const completed: GetReportResponse = await pollReport(
    opts.adsClient,
    created.reportId,
    opts.poll ?? {},
  );

  const rows = await downloadReport<SpSearchTermRow>(completed.url!);

  let upserted = 0;
  let skipped = 0;
  for (const r of rows) {
    const campaignId = String(r.campaignId);
    const adGroupId = String(r.adGroupId);
    const keywordId = r.keywordId !== undefined && r.keywordId !== null ? String(r.keywordId) : null;
    const targeting = r.targeting ?? null;
    const entityKey = keywordId ?? targeting;
    const searchTerm = r.searchTerm ?? null;
    // Both are PK components. A row missing either cannot be stored without
    // inventing a key, so count it and move on rather than fabricating one.
    if (!entityKey || !searchTerm) {
      skipped += 1;
      continue;
    }

    await opts.pg.query(
      `INSERT INTO brain.ads_sp_searchterm_daily (
        metric_date, profile_id, campaign_id, ad_group_id, entity_key,
        keyword_id, keyword_text, match_type, search_term,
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
      ON CONFLICT (metric_date, campaign_id, ad_group_id, entity_key, search_term)
      DO UPDATE SET
        profile_id        = EXCLUDED.profile_id,
        keyword_id        = EXCLUDED.keyword_id,
        keyword_text      = EXCLUDED.keyword_text,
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
        r.matchType ?? null,
        searchTerm,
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
    rowsSkipped: skipped,
  };
}
