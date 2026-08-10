-- ============================================================================
-- 0050_fix_de_marketplace_id_revert.sql
-- AS-APPLIED RECONSTRUCTION (2026-08-10). The original migration file was
-- applied to prod (meta.migration_history) and later deleted from the repo.
-- Regenerated from the live prod catalog so a fresh database build reaches
-- prod's actual state. Content = the revert of 0049. As-applied it also left ops.refresh_amazon_daily WITHOUT the 0025 brand-insert leg (cause of the stale brand rollup; a forward migration restores it). Function captured exactly as live in prod.
-- Idempotent; prod skips it via migration_history (same filename).
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION ops.refresh_amazon_daily(p_from_date date DEFAULT NULL::date, p_to_date date DEFAULT NULL::date)
 RETURNS TABLE(rollup_table text, rows_affected bigint)
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_from DATE;
    v_to   DATE;
    v_summary_rows BIGINT;
    v_asin_rows    BIGINT;
BEGIN
    -- Default window: last 60 completed days. Caller can override.
    v_from := COALESCE(p_from_date, CURRENT_DATE - INTERVAL '60 days');
    v_to   := COALESCE(p_to_date,   CURRENT_DATE - INTERVAL '1 day');

    -- HARD GUARD: never roll up CURRENT_DATE.
    IF v_to >= CURRENT_DATE THEN
        v_to := CURRENT_DATE - INTERVAL '1 day';
    END IF;

    -- Marketplace summary
    INSERT INTO ops.amazon_daily_summary (
        marketplace_id, metric_date, currency_code,
        ordered_product_sales, ordered_product_sales_b2b,
        units_ordered, units_ordered_b2b,
        sessions, sessions_b2b,
        page_views, page_views_b2b,
        weighted_unit_session_pct,
        distinct_asins, distinct_skus,
        computed_at
    )
    SELECT
        marketplace_id,
        metric_date,
        currency_code,
        SUM(ordered_product_sales),
        SUM(ordered_product_sales_b2b),
        SUM(units_ordered),
        SUM(units_ordered_b2b),
        SUM(sessions),
        SUM(sessions_b2b),
        SUM(page_views),
        SUM(page_views_b2b),
        CASE WHEN SUM(sessions) > 0
             THEN SUM(units_ordered)::NUMERIC / NULLIF(SUM(sessions), 0)
             ELSE NULL END,
        COUNT(DISTINCT child_asin),
        COUNT(DISTINCT sku),
        NOW()
    FROM brain.sales_traffic_daily
    WHERE metric_date BETWEEN v_from AND v_to
      AND metric_date < CURRENT_DATE
    GROUP BY marketplace_id, metric_date, currency_code
    ON CONFLICT (marketplace_id, metric_date) DO UPDATE SET
        currency_code              = EXCLUDED.currency_code,
        ordered_product_sales      = EXCLUDED.ordered_product_sales,
        ordered_product_sales_b2b  = EXCLUDED.ordered_product_sales_b2b,
        units_ordered              = EXCLUDED.units_ordered,
        units_ordered_b2b          = EXCLUDED.units_ordered_b2b,
        sessions                   = EXCLUDED.sessions,
        sessions_b2b               = EXCLUDED.sessions_b2b,
        page_views                 = EXCLUDED.page_views,
        page_views_b2b             = EXCLUDED.page_views_b2b,
        weighted_unit_session_pct  = EXCLUDED.weighted_unit_session_pct,
        distinct_asins             = EXCLUDED.distinct_asins,
        distinct_skus              = EXCLUDED.distinct_skus,
        computed_at                = NOW();

    GET DIAGNOSTICS v_summary_rows = ROW_COUNT;

    -- ASIN-level
    INSERT INTO ops.amazon_daily_by_asin (
        marketplace_id, metric_date, parent_asin, child_asin, currency_code,
        ordered_product_sales, units_ordered, sessions, page_views,
        unit_session_percentage, buy_box_percentage, computed_at
    )
    SELECT
        marketplace_id, metric_date, parent_asin, child_asin, currency_code,
        SUM(ordered_product_sales),
        SUM(units_ordered),
        SUM(sessions),
        SUM(page_views),
        AVG(unit_session_percentage),
        AVG(buy_box_percentage),
        NOW()
    FROM brain.sales_traffic_daily
    WHERE metric_date BETWEEN v_from AND v_to
      AND metric_date < CURRENT_DATE
    GROUP BY marketplace_id, metric_date, parent_asin, child_asin, currency_code
    ON CONFLICT (marketplace_id, metric_date, child_asin) DO UPDATE SET
        parent_asin              = EXCLUDED.parent_asin,
        currency_code            = EXCLUDED.currency_code,
        ordered_product_sales    = EXCLUDED.ordered_product_sales,
        units_ordered            = EXCLUDED.units_ordered,
        sessions                 = EXCLUDED.sessions,
        page_views               = EXCLUDED.page_views,
        unit_session_percentage  = EXCLUDED.unit_session_percentage,
        buy_box_percentage       = EXCLUDED.buy_box_percentage,
        computed_at              = NOW();

    GET DIAGNOSTICS v_asin_rows = ROW_COUNT;

    RETURN QUERY VALUES
        ('ops.amazon_daily_summary'::TEXT, v_summary_rows),
        ('ops.amazon_daily_by_asin'::TEXT, v_asin_rows);
END;
$function$
;

INSERT INTO meta.migration_history (filename) VALUES ('0050_fix_de_marketplace_id_revert.sql') ON CONFLICT (filename) DO NOTHING;

COMMIT;
