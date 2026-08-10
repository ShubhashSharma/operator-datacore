-- ============================================================================
-- 0059_analytics_financial_events_attributed.sql
-- Corrective attribution layer for brain.financial_events.marketplace_id.
--
-- THE BUG THIS FIXES
--   The Finances API (listFinancialEvents) is ACCOUNT-WIDE: one call returns
--   every marketplace's events. ingest-finances.ts does not read a per-event
--   marketplace — it stamps every row with a single request-level tag
--   (regionConfig.marketplaceIds[0]). So financial_events.marketplace_id has
--   never been per-marketplace; it is one constant per ingest region.
--
--   Around 2026-07-03, Amazon tightened region enforcement and SP_API_MARKETPLACE_IDS
--   was edited in response (see .github/workflows/daily-sync.yml). That flipped
--   the EU tag from UK (A1F83G8C2ARO7P) to US (ATVPDKIKX0DER). Result: ~43k EU
--   (GBP/EUR) events are stamped US. A GROUP BY marketplace_id then reads as
--   "UK frozen since 2026-07-03; DE/IT/ES/FR never existed" — an artifact, not a
--   gap. The underlying data is complete and current (verified: EUR/GBP events
--   land every day, posted through the latest sync).
--
--   Worse than mislabeling: six downstream views INNER JOIN on
--   financial_events.marketplace_id (product_pnl_daily, product_profitability_30d,
--   product_profitability_reconciliation, sku_us_duty_layer_open,
--   storage_settled_by_asin, storage_cost_by_asin). A wrong marketplace_id makes
--   those joins miss, silently DROPPING EU rows from P&L / storage / duty.
--
-- THE FIX (view-layer, chosen deliberately)
--   Leave brain.financial_events exactly as ingested (honest to how the
--   account-wide feed works; the raw tag is preserved as marketplace_id_raw).
--   This view re-derives the TRUE marketplace per event:
--     1. order join  — amazon_order_id -> brain.orders.marketplace_id, which is
--        authoritative post-#116 (stamped from sales-channel; migrations
--        0054/0057). Precise, and splits EUR into real DE/FR/IT/ES/NL/BE/IE.
--     2. currency fallback — for order-less fees (ServiceFeeEvent, adjustments,
--        ProductAdsPaymentEvent) whose currency maps to exactly one marketplace.
--   EUR is deliberately NOT currency-mapped: it spans DE/FR/IT/ES/NL/BE/IE and
--   cannot be disambiguated without an order, so order-less EUR fees resolve to
--   NULL (marketplace_id_source = 'eur_unresolved'; ~3.6% of rows). That is the
--   honest answer — an "EU-unallocated" bucket rather than a wrong marketplace.
--
--   Coverage over the full table at authoring time: ~87% resolved via order
--   join (all EU marketplaces reappear), the rest via unambiguous currency,
--   leaving only order-less EUR unresolved.
--
--   Downstream consumers repoint FROM brain.financial_events TO this view in a
--   follow-up migration; because marketplace_id here is the resolved value and
--   every other column is passed through unchanged, the repoint is a one-token
--   swap per consumer.
--
-- CROSS-REGION DUPLICATE COLLAPSE
--   marketplace_id is part of the base UNIQUE key
--   (marketplace_id, event_type, posted_date, event_hash). During 2026-05-31..
--   06-20, CI (US tag) and local operator runs (UK tag) ingested in parallel, so
--   the SAME event landed twice under two tags — 15,873 pairs (31,746 rows).
--   Once we re-resolve marketplace per event, both copies collapse to the same
--   true marketplace and would DOUBLE-COUNT. Verified: every such pair resolves
--   to exactly one marketplace (0 ambiguous), so DISTINCT ON
--   (event_type, posted_date, event_hash) safely keeps one row per real event.
--   Within a single marketplace that triple is already unique, so the DISTINCT
--   ON only ever merges cross-region duplicates. The dup set is static (parallel
--   local runs stopped 2026-07-03; CI is now the only writer) — a later cleanup
--   could DELETE it and drop this DISTINCT ON for perf, but the base table is
--   left untouched here by design.
-- ============================================================================

BEGIN;

CREATE OR REPLACE VIEW analytics.financial_events_attributed AS
WITH order_mkt AS (
    -- One marketplace per order. brain.orders PK is (marketplace_id,
    -- amazon_order_id); a small number of order_ids map to >1 marketplace
    -- (pre-#116 residue) — MIN() picks one deterministically.
    SELECT amazon_order_id, MIN(marketplace_id) AS marketplace_id
    FROM brain.orders
    GROUP BY amazon_order_id
)
SELECT DISTINCT ON (fe.event_type, fe.posted_date, fe.event_hash)
    fe.event_id,
    -- Resolved TRUE marketplace: order join first (precise; splits EUR), then
    -- unambiguous-currency fallback. EUR omitted on purpose -> NULL.
    COALESCE(
        om.marketplace_id,
        CASE fe.currency_code
            WHEN 'GBP' THEN 'A1F83G8C2ARO7P'  -- UK (only GBP marketplace)
            WHEN 'USD' THEN 'ATVPDKIKX0DER'   -- US
            WHEN 'CAD' THEN 'A2EUQ1WTGCTBG2'  -- CA
            WHEN 'SEK' THEN 'A2NODRKZP88ZB9'  -- SE
            WHEN 'PLN' THEN 'A1C3SOZRARQ6R3'  -- PL
            WHEN 'TRY' THEN 'A33AVAJ2PDY3EV'  -- TR
            WHEN 'JPY' THEN 'A1VC38T7YXB528'  -- JP
            WHEN 'MXN' THEN 'A1AM78C64UM0Y8'  -- MX
            -- EUR omitted: ambiguous (DE/FR/IT/ES/NL/BE/IE) -> NULL
        END
    ) AS marketplace_id,
    fe.marketplace_id AS marketplace_id_raw,       -- the as-ingested account tag
    CASE
        WHEN om.marketplace_id IS NOT NULL THEN 'order'
        WHEN fe.currency_code = 'EUR'       THEN 'eur_unresolved'
        WHEN fe.currency_code IN ('GBP','USD','CAD','SEK','PLN','TRY','JPY','MXN') THEN 'currency'
        ELSE 'unresolved'
    END AS marketplace_id_source,
    fe.event_type,
    fe.event_subtype,
    fe.posted_date,
    fe.amazon_order_id,
    fe.seller_order_id,
    fe.sku,
    fe.asin,
    fe.amount,
    fe.direction,
    fe.original_amount,
    fe.currency_code,
    fe.fee_description,
    fe.event_hash,
    fe.raw_id,
    fe.ingested_at
FROM brain.financial_events fe
LEFT JOIN order_mkt om ON om.amazon_order_id = fe.amazon_order_id
-- DISTINCT ON keys must lead the ORDER BY; the trailing marketplace_id_raw
-- tie-breaks a cross-region dup pair deterministically (both copies carry the
-- same resolved marketplace_id and identical amounts, so the choice is cosmetic).
ORDER BY fe.event_type, fe.posted_date, fe.event_hash, fe.marketplace_id;

COMMENT ON VIEW analytics.financial_events_attributed IS
'brain.financial_events with a CORRECTED per-event marketplace_id. The Finances API is account-wide and ingest stamps one request-level tag, so brain.financial_events.marketplace_id is not per-marketplace (and flipped UK->US ~2026-07-03 when SP_API_MARKETPLACE_IDS changed). Here marketplace_id is re-resolved: order join (amazon_order_id -> brain.orders, authoritative post-#116) then unambiguous-currency fallback; EUR order-less fees resolve to NULL (marketplace_id_source=''eur_unresolved''). marketplace_id_raw preserves the as-ingested tag. Analytics MUST read marketplace-level finances from this view, never brain.financial_events.marketplace_id directly. See migration 0059 header for full rationale.';

INSERT INTO meta.migration_history (filename)
VALUES ('0059_analytics_financial_events_attributed.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
