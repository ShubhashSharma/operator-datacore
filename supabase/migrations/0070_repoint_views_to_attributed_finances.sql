-- ============================================================================
-- 0065 — phase 2: repoint every financial_events consumer at true attribution
--
-- Phase 1 (migration 0059, analytics.financial_events_attributed) established
-- that brain.financial_events.marketplace_id records the INGESTING REQUEST's
-- marketplace, not the event's, and built a view that re-derives the real one
-- (order join -> brain.orders, then unambiguous-currency fallback, EUR
-- order-less left NULL as 'eur_unresolved'). It deliberately stopped short of
-- touching the consumers.
--
-- This is that follow-up, and the consumers turned out to be in a worse state
-- than "mislabelled". Measured live before this change,
-- analytics.product_profitability_30d returned exactly ONE marketplace:
--
--   ATVPDKIKX0DER   GBP   108 ASINs   revenue 76,230   cm3 14,177
--
-- Note the currency. That is not a US view with UK missing — it is UK
-- economics wearing a US label, because the trailing-30d window
-- (2026-07-11 -> 2026-08-10) sits entirely past the 2026-07-04 tag flip. UK
-- had no margin rows at all despite ~198,758 of trailing-90d revenue and full
-- cost-crosswalk coverage.
--
-- Validated in a rolled-back transaction, the same view after this migration:
--
--   A1F83G8C2ARO7P  UK   139 ASINs   revenue 44,009   cm3 -22,339
--   ATVPDKIKX0DER   US   107 ASINs   revenue 69,838   cm3  11,931
--   A1PA6795UKMFR9  DE    29 ASINs   revenue  8,775   cm3   4,304
--   A13V1IB3VIYZZH  IT    16 ASINs   revenue  1,467   cm3     510
--   APJ6JRA9NG5V4   ES     9 ASINs   revenue    634   cm3     183
--   A1RKKUPIHCS9HS  FR     7 ASINs   revenue    328   cm3     153
--
-- Two things in that table matter more than the repoint itself.
--
-- Total revenue rises 76,230 -> 125,051. The old views were not merely
-- mislabelling rows; six of them INNER JOIN on the marketplace tag, so ASINs
-- whose events carried the wrong tag failed to match their cost-crosswalk rows
-- and were DROPPED from the join entirely. ~49k of revenue was invisible to
-- margin analysis, not merely misfiled.
--
-- UK CM3 reads NEGATIVE at -22,339 in that table. DO NOT ACT ON THAT NUMBER.
-- It is dominated by a storage figure that is itself wrong, for reasons that
-- have nothing to do with this migration:
--
--   brain.financial_events reports GBP storage of 26,080 (posted June) and
--   51,271 (posted July). Amazon's own FBA monthly storage fee report gives
--   GB June = 2,890.76, and the single storage line in brain.settlement_lines
--   is April = 3,517.27. Real UK storage is ~3k/month; the lake is inflated
--   roughly 10-18x.
--
--   Demonstrable mechanism (part of it): the same event_hash is stored up to
--   six times with different posted_date values. hashRow() deliberately
--   excludes postedDate, but posted_date IS part of the unique key, so an
--   event re-returned by the overlapping 3-day daily windows (x2 regions)
--   inserts a fresh row each time. One June charge of 2,769.75 appears 6
--   times across 4 posted dates under 1 hash. Collapsing exact-duplicate
--   amounts still leaves June at 9,090, so repetition is not the whole story
--   and the remainder is not yet explained.
--
--   Correcting storage to ~3k would move UK CM3 from -22,339 to roughly
--   +9k. UK is most likely PROFITABLE.
--
-- This migration does not cause, fix, or worsen that: the same inflated
-- storage was previously landing in the US bucket instead. Repointing makes
-- it visible against the right marketplace, which is how the discrepancy was
-- caught. The storage over-count needs its own fix before ANY per-marketplace
-- CM3 is trusted -- and note it inflates every marketplace, not just UK.
--
-- Mechanically this migration is one substitution repeated 12 times across 9
-- views: FROM brain.financial_events -> FROM analytics.financial_events_attributed.
-- Nothing else changes. Phase 1's view passes through every base column
-- (including raw_id and ingested_at, which four of these views use for
-- lake_age_hours) and exposes the corrected marketplace_id, so it is a drop-in.
-- Un-aliased references are aliased as `financial_events` to keep unqualified
-- column references inside those subqueries resolving.
--
-- The definitions below were generated from pg_get_viewdef of the live views
-- and mechanically transformed rather than hand-copied, so no clause is
-- silently altered in transcription. Output column lists are unchanged, which
-- is why CREATE OR REPLACE (not DROP/CREATE) is safe and dependent views need
-- no recreation.
--
-- NUMBERING: authored as 0060, renumbered to 0065. main has gained 0057-0061
-- since, and 0064 is left free for phase 1 (currently numbered 0059, which
-- collides with main's 0059_ads_pull_marker and needs renumbering before
-- merge). This migration MUST apply after phase 1's view exists.
--
-- KNOWN BEHAVIOUR CHANGE — read before deploying:
--   Rows phase 1 cannot place (EUR with no matching order) carry a NULL
--   marketplace_id and will group into a NULL bucket here rather than silently
--   joining a wrong marketplace's totals. Intended: visibly unattributed beats
--   quietly wrong. No such bucket appears in the trailing-30d margin window —
--   the unresolved rows are almost entirely historical — but a long-window
--   analysis will see one. If that is unacceptable in a given view, fix it by
--   improving attribution (settlement_lines or the raw payload), NEVER by
--   coalescing back to the raw tag: that column is uniformly ATVPDKIKX0DER
--   post-cutover and would re-attribute European cost to the US.
-- ============================================================================

BEGIN;

SET LOCAL statement_timeout = 0;

-- ---------------------------------------------------------------------------
-- analytics.cash_position_current
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.cash_position_current AS
 WITH upcoming AS (
         SELECT settlements.marketplace_id,
            settlements.currency_code,
            sum(settlements.total_amount) AS arriving_14d,
            count(*) AS arriving_count,
            min(settlements.deposit_date)::date AS next_settlement_date
           FROM brain.settlements
          WHERE settlements.deposit_date >= CURRENT_DATE AND settlements.deposit_date < (CURRENT_DATE + '14 days'::interval)
          GROUP BY settlements.marketplace_id, settlements.currency_code
        ), last_paid AS (
         SELECT DISTINCT ON (settlements.marketplace_id, settlements.currency_code) settlements.marketplace_id,
            settlements.currency_code,
            settlements.deposit_date::date AS last_settlement_date,
            settlements.total_amount AS last_settlement_amount,
            settlements.settlement_end_date AS last_settlement_window_end
           FROM brain.settlements
          WHERE settlements.deposit_date < CURRENT_DATE
          ORDER BY settlements.marketplace_id, settlements.currency_code, settlements.deposit_date DESC
        ), unsettled_events AS (
         SELECT fe.marketplace_id,
            fe.currency_code,
            fe.event_type,
            fe.direction,
            fe.amount,
            fe.posted_date,
                CASE
                    WHEN fe.event_type = ANY (ARRAY['ServiceFeeEvent'::text, 'ProductAdsPaymentEvent'::text]) THEN 'fees'::text
                    ELSE 'sales'::text
                END AS bucket
           FROM analytics.financial_events_attributed fe
             LEFT JOIN last_paid ls ON ls.marketplace_id = fe.marketplace_id AND ls.currency_code = fe.currency_code
          WHERE fe.posted_date > COALESCE(ls.last_settlement_window_end, '2000-01-01 00:00:00+00'::timestamp with time zone)
        ), earned_unsettled AS (
         SELECT unsettled_events.marketplace_id,
            unsettled_events.currency_code,
            sum(
                CASE
                    WHEN unsettled_events.direction = 'credit'::text THEN unsettled_events.amount
                    ELSE - unsettled_events.amount
                END) AS earned_unsettled,
            sum(
                CASE
                    WHEN unsettled_events.bucket = 'sales'::text AND unsettled_events.direction = 'credit'::text THEN unsettled_events.amount
                    WHEN unsettled_events.bucket = 'sales'::text AND unsettled_events.direction = 'debit'::text THEN - unsettled_events.amount
                    ELSE 0::numeric
                END) AS earned_unsettled_from_sales,
            sum(
                CASE
                    WHEN unsettled_events.bucket = 'fees'::text AND unsettled_events.direction = 'credit'::text THEN unsettled_events.amount
                    WHEN unsettled_events.bucket = 'fees'::text AND unsettled_events.direction = 'debit'::text THEN - unsettled_events.amount
                    ELSE 0::numeric
                END) AS earned_unsettled_from_fees,
            count(*) AS unsettled_event_count,
            min(unsettled_events.posted_date)::date AS oldest_unsettled_date
           FROM unsettled_events
          GROUP BY unsettled_events.marketplace_id, unsettled_events.currency_code
        )
 SELECT COALESCE(up.marketplace_id, lp.marketplace_id, eu.marketplace_id) AS marketplace_id,
    COALESCE(up.currency_code, lp.currency_code, eu.currency_code) AS currency_code,
    COALESCE(up.arriving_14d, 0::numeric) AS arriving_14d,
    COALESCE(up.arriving_count, 0::bigint) AS arriving_count,
    up.next_settlement_date,
    lp.last_settlement_date,
    lp.last_settlement_amount,
        CASE
            WHEN lp.last_settlement_date IS NOT NULL THEN CURRENT_DATE - lp.last_settlement_date
            ELSE NULL::integer
        END AS days_since_last_settlement,
    COALESCE(eu.earned_unsettled, 0::numeric) AS earned_unsettled,
    COALESCE(eu.unsettled_event_count, 0::bigint) AS unsettled_event_count,
    eu.oldest_unsettled_date,
    GREATEST(( SELECT max(settlements.ingested_at) AS max
           FROM brain.settlements), ( SELECT max(financial_events.ingested_at) AS max
           FROM analytics.financial_events_attributed financial_events)) AS as_of,
    EXTRACT(epoch FROM now() - GREATEST(( SELECT max(settlements.ingested_at) AS max
           FROM brain.settlements), ( SELECT max(financial_events.ingested_at) AS max
           FROM analytics.financial_events_attributed financial_events))) / 3600.0 AS lake_age_hours,
    COALESCE(eu.earned_unsettled_from_sales, 0::numeric) AS earned_unsettled_from_sales,
    COALESCE(eu.earned_unsettled_from_fees, 0::numeric) AS earned_unsettled_from_fees
   FROM upcoming up
     FULL JOIN last_paid lp USING (marketplace_id, currency_code)
     FULL JOIN earned_unsettled eu USING (marketplace_id, currency_code);

-- ---------------------------------------------------------------------------
-- analytics.product_pnl_daily
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.product_pnl_daily AS
 WITH sku_asin AS (
         SELECT DISTINCT product_cost_crosswalk.marketplace_id,
            product_cost_crosswalk.seller_sku,
            product_cost_crosswalk.asin
           FROM analytics.product_cost_crosswalk
        )
 SELECT cw.marketplace_id,
    cw.asin,
    f.posted_date::date AS metric_date,
    f.currency_code,
    sum(f.amount) FILTER (WHERE f.event_type = 'ShipmentEvent'::text AND (f.fee_description = ANY (ARRAY['Principal'::text, 'ShippingCharge'::text]))) AS revenue_ex_vat,
    count(*) FILTER (WHERE f.event_type = 'ShipmentEvent'::text AND f.fee_description = 'Principal'::text) AS units_settled,
    sum(f.amount) FILTER (WHERE f.event_type = 'ShipmentEvent'::text AND f.fee_description = 'Commission'::text) AS referral_fees,
    sum(f.amount) FILTER (WHERE f.event_type = 'ShipmentEvent'::text AND f.fee_description = 'FBAPerUnitFulfillmentFee'::text) AS fba_fulfilment,
    sum(f.amount) FILTER (WHERE f.event_type = 'ShipmentEvent'::text AND f.fee_description ~~* '%ClosingFee%'::text) AS closing_fees,
    sum(f.amount) FILTER (WHERE f.event_type = 'ShipmentEvent'::text AND (f.fee_description = ANY (ARRAY['DigitalServicesFee'::text, 'DigitalServicesFeeFBA'::text, 'ShippingChargeback'::text]))) AS other_amazon_fees,
    sum(f.amount) FILTER (WHERE f.event_type = 'ShipmentEvent'::text AND f.fee_description = 'PromotionMetaDataDefinitionValue'::text) AS promo_total,
    sum(f.amount) FILTER (WHERE f.event_type = 'ShipmentEvent'::text AND (f.fee_description = ANY (ARRAY['Tax'::text, 'ShippingTax'::text]))) AS output_vat_passthrough,
    sum(
        CASE
            WHEN f.event_type = 'RefundEvent'::text AND (f.fee_description <> ALL (ARRAY['Tax'::text, 'ShippingTax'::text])) THEN
            CASE
                WHEN f.direction = 'credit'::text THEN f.amount
                ELSE - f.amount
            END
            ELSE 0::numeric
        END) AS refund_net
   FROM analytics.financial_events_attributed f
     JOIN sku_asin cw ON cw.marketplace_id = f.marketplace_id AND cw.seller_sku = f.sku
  WHERE f.event_type = ANY (ARRAY['ShipmentEvent'::text, 'RefundEvent'::text])
  GROUP BY cw.marketplace_id, cw.asin, (f.posted_date::date), f.currency_code;

-- ---------------------------------------------------------------------------
-- analytics.product_profitability_30d
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.product_profitability_30d AS
 WITH params AS (
         SELECT (CURRENT_DATE - '30 days'::interval)::date AS win_start,
            CURRENT_DATE AS win_end,
            'GBP'::character(3) AS reporting_ccy
        ), fx_map AS (
         SELECT 'GBP'::text AS ccy,
            1.0 AS rate
        UNION ALL
         SELECT l.base_currency,
            l.rate
           FROM ( SELECT DISTINCT ON (fx_rates.base_currency) fx_rates.base_currency,
                    fx_rates.rate
                   FROM meta.fx_rates
                  WHERE fx_rates.quote_currency = 'GBP'::bpchar AND fx_rates.rate_date <= CURRENT_DATE
                  ORDER BY fx_rates.base_currency, fx_rates.rate_date DESC) l
        ), sku_asin AS (
         SELECT DISTINCT product_cost_crosswalk.marketplace_id,
            product_cost_crosswalk.seller_sku,
            product_cost_crosswalk.asin
           FROM analytics.product_cost_crosswalk
        ), attrs AS (
         SELECT product_cost_crosswalk.marketplace_id,
            product_cost_crosswalk.asin,
            max(product_cost_crosswalk.cogs_landed) AS cogs_landed,
            max(product_cost_crosswalk.cogs_currency) AS cogs_currency,
            max(product_cost_crosswalk.brand) AS brand,
            max(product_cost_crosswalk.units_per_case) AS units_per_case,
            max(product_cost_crosswalk.units_per_case_source) AS units_per_case_source,
            max(product_cost_crosswalk.us_inbound_box_cost_gbp) AS us_inbound_box_cost_gbp,
            max(product_cost_crosswalk.us_inbound_per_unit_gbp) AS us_inbound_per_unit_gbp,
            max(product_cost_crosswalk.us_inbound_method) AS us_inbound_method,
            bool_or(product_cost_crosswalk.fnsku_fanout) AS fnsku_fanout
           FROM analytics.product_cost_crosswalk
          GROUP BY product_cost_crosswalk.marketplace_id, product_cost_crosswalk.asin
        ), unitvol AS (
         SELECT COALESCE(cw.asin, sf.asin) AS asin,
            sum(sf.storage_volume *
                CASE
                    WHEN sf.marketplace_id = ANY (ARRAY['ATVPDKIKX0DER'::text, 'A2EUQ1WTGCTBG2'::text, 'A1AM78C64UM0Y8'::text]) THEN 0.0283168
                    ELSE 1::numeric
                END) / NULLIF(sum(sf.average_quantity_on_hand), 0::numeric) AS unit_vol_m3
           FROM brain.fba_storage_fees sf
             LEFT JOIN ( SELECT DISTINCT product_cost_crosswalk.marketplace_id,
                    product_cost_crosswalk.fnsku,
                    product_cost_crosswalk.asin
                   FROM analytics.product_cost_crosswalk) cw ON cw.marketplace_id = sf.marketplace_id AND cw.fnsku = sf.fnsku
          WHERE sf.fee_type = 'monthly_storage'::text AND sf.average_quantity_on_hand > 0::numeric AND sf.storage_volume > 0::numeric
          GROUP BY (COALESCE(cw.asin, sf.asin))
        ), fe AS (
         SELECT cw.marketplace_id,
            cw.asin,
            count(*) FILTER (WHERE f.event_type = 'ShipmentEvent'::text AND f.fee_description = 'Principal'::text) AS units_settled,
            COALESCE(sum(f.amount * fx.rate) FILTER (WHERE f.event_type = 'ShipmentEvent'::text AND (f.fee_description = ANY (ARRAY['Principal'::text, 'ShippingCharge'::text]))), 0::numeric) AS revenue_ex_vat,
            COALESCE(sum(f.amount * fx.rate) FILTER (WHERE f.event_type = 'ShipmentEvent'::text AND f.fee_description = 'Commission'::text), 0::numeric) AS referral_fees,
            COALESCE(sum(f.amount * fx.rate) FILTER (WHERE f.event_type = 'ShipmentEvent'::text AND f.fee_description = 'FBAPerUnitFulfillmentFee'::text), 0::numeric) AS fba_fulfilment,
            COALESCE(sum(f.amount * fx.rate) FILTER (WHERE f.event_type = 'ShipmentEvent'::text AND f.fee_description ~~* '%ClosingFee%'::text), 0::numeric) AS closing_fees,
            COALESCE(sum(f.amount * fx.rate) FILTER (WHERE f.event_type = 'ShipmentEvent'::text AND (f.fee_description = ANY (ARRAY['DigitalServicesFee'::text, 'DigitalServicesFeeFBA'::text, 'ShippingChargeback'::text]))), 0::numeric) AS other_amazon_fees,
            COALESCE(sum(f.amount * fx.rate) FILTER (WHERE f.event_type = 'ShipmentEvent'::text AND f.fee_description = 'PromotionMetaDataDefinitionValue'::text), 0::numeric) AS promo_total,
            COALESCE(sum(
                CASE
                    WHEN f.direction = 'credit'::text THEN f.amount
                    ELSE - f.amount
                END * fx.rate) FILTER (WHERE f.event_type = 'RefundEvent'::text AND (f.fee_description <> ALL (ARRAY['Tax'::text, 'ShippingTax'::text]))), 0::numeric) AS refund_net,
            bool_or(fx.rate IS NULL) AS any_unconverted
           FROM analytics.financial_events_attributed f
             JOIN sku_asin cw ON cw.marketplace_id = f.marketplace_id AND cw.seller_sku = f.sku
             LEFT JOIN fx_map fx ON fx.ccy = TRIM(BOTH FROM f.currency_code)
          WHERE (f.event_type = ANY (ARRAY['ShipmentEvent'::text, 'RefundEvent'::text])) AND f.posted_date >= (( SELECT params.win_start
                   FROM params)) AND f.posted_date < (( SELECT params.win_end
                   FROM params))
          GROUP BY cw.marketplace_id, cw.asin
        ), ads AS (
         SELECT a.marketplace_id,
            a.child_asin AS asin,
            COALESCE(sum(a.total_cost * fx.rate), 0::numeric) AS ads_total
           FROM analytics.ads_per_asin_daily a
             LEFT JOIN fx_map fx ON fx.ccy = TRIM(BOTH FROM a.currency_code)
          WHERE a.metric_date >= (( SELECT params.win_start
                   FROM params)) AND a.metric_date < (( SELECT params.win_end
                   FROM params))
          GROUP BY a.marketplace_id, a.child_asin
        ), ret AS (
         SELECT cw.marketplace_id,
            COALESCE(cw.asin, r.asin) AS asin,
            sum(r.quantity) FILTER (WHERE r.detailed_disposition !~* 'sellable'::text) AS nonsellable_units
           FROM brain.fba_returns r
             LEFT JOIN ( SELECT DISTINCT product_cost_crosswalk.marketplace_id,
                    product_cost_crosswalk.fnsku,
                    product_cost_crosswalk.asin
                   FROM analytics.product_cost_crosswalk) cw ON cw.fnsku = r.fnsku
          WHERE r.return_date >= (( SELECT params.win_start
                   FROM params)) AND r.return_date < (( SELECT params.win_end
                   FROM params)) AND cw.marketplace_id IS NOT NULL AND COALESCE(cw.asin, r.asin) IS NOT NULL
          GROUP BY cw.marketplace_id, (COALESCE(cw.asin, r.asin))
        ), storage_monthly AS (
         SELECT s.asin,
            s.marketplace_id,
            s.charge_month,
            COALESCE(s.storage_base_allocated * fx.rate, 0::numeric) AS storage_base,
            0::numeric AS aged_surcharge
           FROM analytics.storage_settled_by_asin s
             LEFT JOIN fx_map fx ON fx.ccy = TRIM(BOTH FROM s.currency_code)
        ), storage_latest AS (
         SELECT DISTINCT ON (storage_monthly.marketplace_id, storage_monthly.asin) storage_monthly.marketplace_id,
            storage_monthly.asin,
            storage_monthly.charge_month,
            storage_monthly.storage_base,
            storage_monthly.aged_surcharge,
                CASE
                    WHEN storage_monthly.charge_month >= (date_trunc('month'::text, CURRENT_DATE::timestamp with time zone) - '1 mon'::interval)::date THEN 'account_allocated'::text
                    ELSE 'modelled_from_prev_month'::text
                END AS storage_source
           FROM storage_monthly
          WHERE storage_monthly.asin IS NOT NULL
          ORDER BY storage_monthly.marketplace_id, storage_monthly.asin, storage_monthly.charge_month DESC
        ), st AS (
         SELECT sales_traffic_daily.marketplace_id,
            sales_traffic_daily.child_asin AS asin,
            sum(sales_traffic_daily.units_ordered) AS units_ordered_st
           FROM brain.sales_traffic_daily
          WHERE sales_traffic_daily.metric_date >= (( SELECT params.win_start
                   FROM params)) AND sales_traffic_daily.metric_date < (( SELECT params.win_end
                   FROM params))
          GROUP BY sales_traffic_daily.marketplace_id, sales_traffic_daily.child_asin
        ), fob AS (
         SELECT DISTINCT ON (sm.asin) sm.asin,
            COALESCE(pol.comp_fob * COALESCE(fxf.rate, 1::numeric), sm.cogs_landed) AS us_fob_gbp,
                CASE
                    WHEN pol.comp_fob IS NOT NULL THEN 'po_fob'::text
                    ELSE 'cogs_proxy'::text
                END AS fob_source
           FROM brain.sku_master sm
             LEFT JOIN brain.purchase_order_lines pol ON pol.ean = sm.ean AND pol.comp_fob IS NOT NULL
             LEFT JOIN fx_map fxf ON fxf.ccy = TRIM(BOTH FROM pol.landed_cost_currency)
          WHERE sm.asin IS NOT NULL
          ORDER BY sm.asin, (pol.comp_fob IS NOT NULL) DESC, pol.updated_at DESC NULLS LAST
        ), route AS (
         SELECT DISTINCT sm.asin,
            true AS is_direct_awd
           FROM brain.sku_master sm
             JOIN brain.purchase_order_lines pol ON pol.ean = sm.ean AND pol.destination = 'usa_awd'::text
          WHERE sm.asin IS NOT NULL
        ), calc AS (
         SELECT fe.marketplace_id,
            fe.asin,
            fe.units_settled,
            fe.revenue_ex_vat,
            fe.referral_fees,
            fe.fba_fulfilment,
            fe.closing_fees,
            fe.other_amazon_fees,
            fe.promo_total,
            fe.refund_net,
            fe.any_unconverted,
            a.brand,
            a.cogs_landed,
            a.cogs_currency,
            a.units_per_case,
            a.units_per_case_source,
            a.fnsku_fanout,
            ads.ads_total,
            ret.nonsellable_units,
            sl.storage_base,
            sl.aged_surcharge,
            sl.storage_source,
            st.units_ordered_st,
            uv.unit_vol_m3,
            ifr.cost_per_box,
            ifr.max_box_volume_m3,
            a.us_inbound_per_unit_gbp,
            a.us_inbound_method,
            ifr.cost_per_box * COALESCE(bfx.rate, 1::numeric) AS box_cost_gbp,
            COALESCE(cfx.rate, 1::numeric) AS cogs_rate,
            d.duty_pct,
            d.duty_per_unit_gbp,
            d.duty_source,
            fb.us_fob_gbp,
            fb.fob_source,
            COALESCE(rt.is_direct_awd, false) AS is_direct_awd,
            m.country_code,
            m.country_name
           FROM fe
             LEFT JOIN attrs a ON a.marketplace_id = fe.marketplace_id AND a.asin = fe.asin
             LEFT JOIN ads ON ads.marketplace_id = fe.marketplace_id AND ads.asin = fe.asin
             LEFT JOIN ret ON ret.marketplace_id = fe.marketplace_id AND ret.asin = fe.asin
             LEFT JOIN storage_latest sl ON sl.marketplace_id = fe.marketplace_id AND sl.asin = fe.asin
             LEFT JOIN st ON st.marketplace_id = fe.marketplace_id AND st.asin = fe.asin
             LEFT JOIN unitvol uv ON uv.asin = fe.asin
             LEFT JOIN analytics.sku_us_duty d ON d.asin = fe.asin
             LEFT JOIN fob fb ON fb.asin = fe.asin
             LEFT JOIN route rt ON rt.asin = fe.asin
             LEFT JOIN meta.marketplace m ON m.marketplace_id = fe.marketplace_id
             LEFT JOIN brain.inbound_freight_rate ifr ON ifr.marketplace_id = fe.marketplace_id
             LEFT JOIN fx_map bfx ON bfx.ccy = TRIM(BOTH FROM ifr.currency_code)
             LEFT JOIN fx_map cfx ON cfx.ccy = TRIM(BOTH FROM a.cogs_currency)
        ), final AS (
         SELECT calc.marketplace_id,
            calc.asin,
            calc.units_settled,
            calc.revenue_ex_vat,
            calc.referral_fees,
            calc.fba_fulfilment,
            calc.closing_fees,
            calc.other_amazon_fees,
            calc.promo_total,
            calc.refund_net,
            calc.any_unconverted,
            calc.brand,
            calc.cogs_landed,
            calc.cogs_currency,
            calc.units_per_case,
            calc.units_per_case_source,
            calc.fnsku_fanout,
            calc.ads_total,
            calc.nonsellable_units,
            calc.storage_base,
            calc.aged_surcharge,
            calc.storage_source,
            calc.units_ordered_st,
            calc.unit_vol_m3,
            calc.cost_per_box,
            calc.max_box_volume_m3,
            calc.us_inbound_per_unit_gbp,
            calc.us_inbound_method,
            calc.box_cost_gbp,
            calc.cogs_rate,
            calc.duty_pct,
            calc.duty_per_unit_gbp,
            calc.duty_source,
            calc.us_fob_gbp,
            calc.fob_source,
            calc.is_direct_awd,
            calc.country_code,
            calc.country_name,
            calc.units_settled::numeric * calc.cogs_landed * calc.cogs_rate AS cogs_total_calc,
                CASE
                    WHEN calc.marketplace_id = 'ATVPDKIKX0DER'::text THEN COALESCE(calc.duty_per_unit_gbp, 0::numeric)
                    ELSE 0::numeric
                END AS import_duty_per_unit,
                CASE
                    WHEN calc.marketplace_id = 'ATVPDKIKX0DER'::text AND calc.is_direct_awd THEN 0::numeric
                    WHEN calc.marketplace_id = 'ATVPDKIKX0DER'::text THEN calc.us_inbound_per_unit_gbp
                    WHEN calc.units_per_case > 0 THEN calc.box_cost_gbp / calc.units_per_case::numeric
                    WHEN calc.unit_vol_m3 > 0::numeric AND calc.max_box_volume_m3 > 0::numeric THEN calc.box_cost_gbp / GREATEST(floor(calc.max_box_volume_m3 * 0.75 / calc.unit_vol_m3), 1::numeric)
                    ELSE NULL::numeric
                END AS inbound_per_unit,
                CASE
                    WHEN calc.marketplace_id = 'ATVPDKIKX0DER'::text AND calc.is_direct_awd THEN 'in_landed'::text
                    WHEN calc.marketplace_id = 'ATVPDKIKX0DER'::text THEN
                    CASE
                        WHEN calc.us_inbound_method = ANY (ARRAY['carton'::text, 'item_x_case'::text]) THEN 'case_qty'::text
                        WHEN calc.us_inbound_method = 'volumetric_item'::text THEN 'volumetric_fallback'::text
                        ELSE 'missing'::text
                    END
                    WHEN calc.units_per_case > 0 THEN 'case_qty'::text
                    WHEN calc.unit_vol_m3 > 0::numeric THEN 'volumetric_fallback'::text
                    ELSE 'missing'::text
                END AS inbound_source
           FROM calc
        )
 SELECT marketplace_id,
    country_code,
    country_name,
    asin,
    brand,
    ( SELECT params.win_start
           FROM params) AS period_start,
    ( SELECT params.win_end
           FROM params) AS period_end,
    'GBP'::character(3) AS currency,
    units_settled,
    units_ordered_st,
    units_per_case,
    units_per_case_source,
    round(revenue_ex_vat, 2) AS revenue_ex_vat,
    round(COALESCE(cogs_total_calc, 0::numeric), 2) AS cogs_total,
    round(COALESCE(units_settled::numeric * inbound_per_unit, 0::numeric), 2) AS inbound_total,
    inbound_source,
    round(COALESCE(units_settled::numeric * import_duty_per_unit, 0::numeric), 2) AS import_duty,
        CASE
            WHEN marketplace_id = 'ATVPDKIKX0DER'::text THEN round(COALESCE(duty_pct, 0::numeric), 4)
            ELSE 0::numeric
        END AS import_duty_pct,
        CASE
            WHEN marketplace_id = 'ATVPDKIKX0DER'::text THEN COALESCE(duty_source, 'default'::text)
            ELSE 'na'::text
        END AS duty_source,
    round(referral_fees, 2) AS referral_fees,
    round(fba_fulfilment, 2) AS fba_fulfilment,
    round(closing_fees, 2) AS closing_fees,
    round(other_amazon_fees, 2) AS other_amazon_fees,
    round(promo_total, 2) AS promo_total,
    round(COALESCE(ads_total, 0::numeric), 2) AS ads_total,
    round(refund_net, 2) AS refund_net,
    round(COALESCE(storage_base, 0::numeric), 2) AS storage_base,
    round(COALESCE(aged_surcharge, 0::numeric), 2) AS aged_surcharge,
    round(COALESCE(nonsellable_units, 0::bigint)::numeric * COALESCE(cogs_landed, 0::numeric) * cogs_rate, 2) AS returns_cogs_clawback,
    round(revenue_ex_vat - COALESCE(cogs_total_calc, 0::numeric) - COALESCE(units_settled::numeric * inbound_per_unit, 0::numeric) - COALESCE(units_settled::numeric * import_duty_per_unit, 0::numeric), 2) AS cm1,
    round(revenue_ex_vat - COALESCE(cogs_total_calc, 0::numeric) - COALESCE(units_settled::numeric * inbound_per_unit, 0::numeric) - COALESCE(units_settled::numeric * import_duty_per_unit, 0::numeric) - referral_fees - fba_fulfilment - closing_fees - other_amazon_fees - promo_total, 2) AS cm2,
    round(revenue_ex_vat - COALESCE(cogs_total_calc, 0::numeric) - COALESCE(units_settled::numeric * inbound_per_unit, 0::numeric) - COALESCE(units_settled::numeric * import_duty_per_unit, 0::numeric) - referral_fees - fba_fulfilment - closing_fees - other_amazon_fees - promo_total - COALESCE(ads_total, 0::numeric) + refund_net - COALESCE(storage_base, 0::numeric) - COALESCE(aged_surcharge, 0::numeric) - COALESCE(nonsellable_units, 0::bigint)::numeric * COALESCE(cogs_landed, 0::numeric) * cogs_rate, 2) AS cm3,
        CASE
            WHEN revenue_ex_vat > 0::numeric THEN round(100.0 * (revenue_ex_vat - COALESCE(cogs_total_calc, 0::numeric) - COALESCE(units_settled::numeric * inbound_per_unit, 0::numeric) - COALESCE(units_settled::numeric * import_duty_per_unit, 0::numeric) - referral_fees - fba_fulfilment - closing_fees - other_amazon_fees - promo_total - COALESCE(ads_total, 0::numeric) + refund_net - COALESCE(storage_base, 0::numeric) - COALESCE(aged_surcharge, 0::numeric) - COALESCE(nonsellable_units, 0::bigint)::numeric * COALESCE(cogs_landed, 0::numeric) * cogs_rate) / revenue_ex_vat, 1)
            ELSE NULL::numeric
        END AS cm3_margin_pct,
    COALESCE(storage_source, 'missing'::text) AS storage_source,
    fnsku_fanout,
    ((((((((((
        CASE
            WHEN cogs_landed IS NULL THEN 'cogs:missing'::text
            ELSE 'cogs:ok'::text
        END || ';inbound:'::text) || inbound_source) || ';duty:'::text) ||
        CASE
            WHEN marketplace_id = 'ATVPDKIKX0DER'::text THEN COALESCE(duty_source, 'default'::text)
            ELSE 'na'::text
        END) ||
        CASE
            WHEN marketplace_id = 'ATVPDKIKX0DER'::text AND is_direct_awd THEN ';freight:awd_pending'::text
            ELSE ''::text
        END) || ';storage:'::text) || COALESCE(storage_source, 'missing'::text)) || ';coverage:'::text) ||
        CASE
            WHEN units_ordered_st > 0 AND units_settled::numeric < (0.7 * units_ordered_st::numeric) THEN 'partial'::text
            ELSE 'ok'::text
        END) || ';fx:'::text) ||
        CASE
            WHEN any_unconverted THEN 'partial'::text
            ELSE 'ok'::text
        END AS cost_completeness,
        CASE
            WHEN cogs_landed IS NULL OR COALESCE(storage_source, 'missing'::text) = 'missing'::text OR inbound_source = 'missing'::text OR any_unconverted THEN 'low'::text
            WHEN units_ordered_st > 0 AND units_settled::numeric < (0.7 * units_ordered_st::numeric) THEN 'low'::text
            WHEN inbound_source = 'case_qty'::text AND storage_source = 'per_fnsku'::text AND NOT (marketplace_id = 'ATVPDKIKX0DER'::text AND COALESCE(duty_source, 'default'::text) = 'default'::text) THEN 'high'::text
            ELSE 'medium'::text
        END AS confidence,
    EXTRACT(epoch FROM now() - (( SELECT max(financial_events.ingested_at) AS max
           FROM analytics.financial_events_attributed financial_events))) / 3600.0 AS lake_age_hours
   FROM final;

-- ---------------------------------------------------------------------------
-- analytics.product_profitability_reconciliation
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.product_profitability_reconciliation AS
 WITH win AS (
         SELECT (CURRENT_DATE - '90 days'::interval)::date AS s,
            CURRENT_DATE AS e
        ), fx_map AS (
         SELECT 'GBP'::text AS ccy,
            1.0 AS rate
        UNION ALL
         SELECT l.base_currency,
            l.rate
           FROM ( SELECT DISTINCT ON (fx_rates.base_currency) fx_rates.base_currency,
                    fx_rates.rate
                   FROM meta.fx_rates
                  WHERE fx_rates.quote_currency = 'GBP'::bpchar AND fx_rates.rate_date <= CURRENT_DATE
                  ORDER BY fx_rates.base_currency, fx_rates.rate_date DESC) l
        ), sku_asin AS (
         SELECT DISTINCT product_cost_crosswalk.marketplace_id,
            product_cost_crosswalk.seller_sku,
            product_cost_crosswalk.asin
           FROM analytics.product_cost_crosswalk
        ), computed AS (
         SELECT cw.marketplace_id,
            cw.asin,
            sum(
                CASE
                    WHEN f.direction = 'credit'::text THEN f.amount
                    ELSE - f.amount
                END * COALESCE(fx.rate, 1::numeric)) AS computed_net
           FROM analytics.financial_events_attributed f
             JOIN sku_asin cw ON cw.marketplace_id = f.marketplace_id AND cw.seller_sku = f.sku
             LEFT JOIN fx_map fx ON fx.ccy = TRIM(BOTH FROM f.currency_code)
          WHERE (f.event_type = ANY (ARRAY['ShipmentEvent'::text, 'RefundEvent'::text, 'AdjustmentEvent'::text])) AND f.posted_date >= (( SELECT win.s
                   FROM win)) AND f.posted_date < (( SELECT win.e
                   FROM win))
          GROUP BY cw.marketplace_id, cw.asin
        ), settled AS (
         SELECT s.marketplace_id,
            cw.asin,
            sum(sl.amount * COALESCE(fx.rate, 1::numeric)) AS settled_net
           FROM brain.settlement_lines sl
             JOIN brain.settlements s ON s.settlement_id = sl.settlement_id
             JOIN sku_asin cw ON cw.marketplace_id = s.marketplace_id AND cw.seller_sku = sl.sku
             LEFT JOIN fx_map fx ON fx.ccy = TRIM(BOTH FROM sl.currency_code)
          WHERE sl.sku IS NOT NULL AND sl.posted_date >= (( SELECT win.s
                   FROM win)) AND sl.posted_date < (( SELECT win.e
                   FROM win))
          GROUP BY s.marketplace_id, cw.asin
        ), unmatched AS (
         SELECT s.marketplace_id,
            sum(sl.amount * COALESCE(fx.rate, 1::numeric)) AS unmatched_settlement_amount
           FROM brain.settlement_lines sl
             JOIN brain.settlements s ON s.settlement_id = sl.settlement_id
             LEFT JOIN fx_map fx ON fx.ccy = TRIM(BOTH FROM sl.currency_code)
          WHERE sl.sku IS NULL AND sl.posted_date >= (( SELECT win.s
                   FROM win)) AND sl.posted_date < (( SELECT win.e
                   FROM win))
          GROUP BY s.marketplace_id
        )
 SELECT COALESCE(c.marketplace_id, se.marketplace_id) AS marketplace_id,
    COALESCE(c.asin, se.asin) AS asin,
    ( SELECT win.s
           FROM win) AS period_start,
    ( SELECT win.e
           FROM win) AS period_end,
    round(COALESCE(c.computed_net, 0::numeric), 2) AS computed_net,
    round(COALESCE(se.settled_net, 0::numeric), 2) AS settled_net,
    round(COALESCE(se.settled_net, 0::numeric) - COALESCE(c.computed_net, 0::numeric), 2) AS variance_abs,
        CASE
            WHEN COALESCE(se.settled_net, 0::numeric) <> 0::numeric THEN round(100.0 * (COALESCE(se.settled_net, 0::numeric) - COALESCE(c.computed_net, 0::numeric)) / abs(se.settled_net), 1)
            ELSE NULL::numeric
        END AS variance_pct,
    round(COALESCE(u.unmatched_settlement_amount, 0::numeric), 2) AS unmatched_settlement_amount
   FROM computed c
     FULL JOIN settled se USING (marketplace_id, asin)
     LEFT JOIN unmatched u(marketplace_id_1, unmatched_settlement_amount) ON u.marketplace_id_1 = COALESCE(c.marketplace_id, se.marketplace_id);

-- ---------------------------------------------------------------------------
-- analytics.sku_us_duty_layer_open
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.sku_us_duty_layer_open AS
 WITH lay AS (
         SELECT l.layer_id,
            sm.asin,
            l.ean,
            l.import_date,
            l.units,
            l.duty_per_unit_gbp,
            l.basis,
            sum(l.units) OVER (PARTITION BY sm.asin ORDER BY l.import_date, l.layer_id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum_units
           FROM brain.sku_duty_layer l
             JOIN brain.sku_master sm ON sm.ean = l.ean
          WHERE l.region = 'na'::text AND l.import_date <= CURRENT_DATE
        ), settled AS (
         SELECT cw.asin,
            count(*) AS settled_units
           FROM analytics.financial_events_attributed f
             JOIN analytics.product_cost_crosswalk cw ON cw.marketplace_id = f.marketplace_id AND (cw.seller_sku = f.sku OR (f.sku = ANY (cw.all_skus)))
          WHERE f.marketplace_id = 'ATVPDKIKX0DER'::text AND f.event_type = 'ShipmentEvent'::text AND f.fee_description = 'Principal'::text
          GROUP BY cw.asin
        )
 SELECT lay.layer_id,
    lay.asin,
    lay.ean,
    lay.import_date,
    lay.units,
    lay.duty_per_unit_gbp,
    lay.basis,
    lay.cum_units,
    COALESCE(s.settled_units, 0::bigint) AS settled_units,
    GREATEST(0::bigint, LEAST(lay.units::bigint, lay.cum_units - COALESCE(s.settled_units, 0::bigint))) AS remaining_units
   FROM lay
     LEFT JOIN settled s ON s.asin = lay.asin;

-- ---------------------------------------------------------------------------
-- analytics.storage_cost_by_asin
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.storage_cost_by_asin AS
 WITH fx_map AS (
         SELECT 'GBP'::text AS ccy,
            1.0 AS rate
        UNION ALL
         SELECT l.base_currency,
            l.rate
           FROM ( SELECT DISTINCT ON (fx_rates.base_currency) fx_rates.base_currency,
                    fx_rates.rate
                   FROM meta.fx_rates
                  WHERE fx_rates.quote_currency = 'GBP'::bpchar AND fx_rates.rate_date <= CURRENT_DATE
                  ORDER BY fx_rates.base_currency, fx_rates.rate_date DESC) l
        ), stor AS (
         SELECT DISTINCT ON (s.marketplace_id, s.asin) s.marketplace_id,
            s.asin,
            s.charge_month,
            COALESCE(s.storage_base_allocated * fx.rate, 0::numeric) AS storage_base_gbp
           FROM analytics.storage_settled_by_asin s
             LEFT JOIN fx_map fx ON fx.ccy = TRIM(BOTH FROM s.currency_code)
          ORDER BY s.marketplace_id, s.asin, s.charge_month DESC
        ), latest_age AS (
         SELECT fba_inventory_age.marketplace_id,
            max(fba_inventory_age.snapshot_date) AS snapshot_date
           FROM brain.fba_inventory_age
          GROUP BY fba_inventory_age.marketplace_id
        ), age AS (
         SELECT a.marketplace_id,
            a.asin,
            max(a.snapshot_date) AS age_snapshot_date,
            sum(COALESCE(a.inv_age_271_365, 0) + COALESCE(a.inv_age_365_plus, 0)) AS units_aged_271_plus,
            sum(COALESCE(a.inv_age_365_plus, 0)) AS units_aged_365_plus
           FROM brain.fba_inventory_age a
             JOIN latest_age la ON la.marketplace_id = a.marketplace_id AND la.snapshot_date = a.snapshot_date
          WHERE a.asin IS NOT NULL
          GROUP BY a.marketplace_id, a.asin
        ), aged_tot AS (
         SELECT age.marketplace_id,
            sum(age.units_aged_271_plus) AS tot
           FROM age
          GROUP BY age.marketplace_id
        ), settled_aged_raw AS (
         SELECT fe.marketplace_id,
            mc.currency_code,
            (date_trunc('month'::text, fe.posted_date) - '1 mon'::interval)::date AS charge_month,
            sum(fe.amount) AS aged_total
           FROM analytics.financial_events_attributed fe
             JOIN ( VALUES ('ATVPDKIKX0DER'::text,'USD'::text), ('A1F83G8C2ARO7P'::text,'GBP'::text)) mc(marketplace_id, currency_code) ON mc.marketplace_id = fe.marketplace_id AND mc.currency_code = fe.currency_code::text
          WHERE fe.event_subtype = 'FBALongTermStorageFee'::text AND fe.fee_description = 'FBALongTermStorageFee'::text
          GROUP BY fe.marketplace_id, mc.currency_code, ((date_trunc('month'::text, fe.posted_date) - '1 mon'::interval)::date)
        ), settled_aged AS (
         SELECT DISTINCT ON (settled_aged_raw.marketplace_id) settled_aged_raw.marketplace_id,
            settled_aged_raw.currency_code,
            settled_aged_raw.aged_total
           FROM settled_aged_raw
          ORDER BY settled_aged_raw.marketplace_id, settled_aged_raw.charge_month DESC
        ), cogs AS (
         SELECT product_cost_crosswalk.marketplace_id,
            product_cost_crosswalk.asin,
            max(product_cost_crosswalk.cogs_landed) AS cogs_landed,
            max(product_cost_crosswalk.cogs_currency) AS cogs_currency,
            max(product_cost_crosswalk.brand) AS brand
           FROM analytics.product_cost_crosswalk
          GROUP BY product_cost_crosswalk.marketplace_id, product_cost_crosswalk.asin
        )
 SELECT ih.marketplace_id,
    ih.country_code,
    ih.country_name,
    ih.asin,
    ih.product_name,
    c.brand,
    ih.afn_fulfillable_quantity,
    ih.afn_reserved_quantity,
    ih.afn_total_quantity,
    ih.afn_inbound_total,
    ih.units_30d,
    ih.units_per_day,
    ih.days_on_hand_fulfillable AS days_of_cover,
    COALESCE(ag.units_aged_271_plus, 0::bigint) AS units_aged_271_plus,
    COALESCE(ag.units_aged_365_plus, 0::bigint) AS units_aged_365_plus,
    ag.age_snapshot_date,
    round(COALESCE(st.storage_base_gbp, 0::numeric), 2) AS storage_base_gbp,
    round(COALESCE(p.aged_surcharge, 0::numeric), 2) AS aged_surcharge_in_cm3_gbp,
    round(COALESCE(sa.aged_total * safx.rate * ag.units_aged_271_plus::numeric / NULLIF(at.tot, 0::numeric), 0::numeric), 2) AS aged_surcharge_est_gbp,
    st.charge_month,
    p.cm3,
    p.cm3_margin_pct,
    p.storage_source,
    p.confidence,
    round(p.cm3 + COALESCE(p.storage_base, 0::numeric) + COALESCE(p.aged_surcharge, 0::numeric), 2) AS cm3_pre_storage,
    round(ih.afn_fulfillable_quantity::numeric * c.cogs_landed * COALESCE(cfx.rate, 1::numeric), 2) AS capital_tied_up_gbp,
    p.cm3 IS NOT NULL AND p.cm3 < 0::numeric AND (p.cm3 + COALESCE(p.storage_base, 0::numeric) + COALESCE(p.aged_surcharge, 0::numeric)) >= 0::numeric AS is_storage_loss_maker,
    COALESCE(p.cm3, 0::numeric) < 0::numeric OR ih.days_on_hand_fulfillable > 365::numeric OR ih.days_on_hand_fulfillable IS NULL AS exit_trigger
   FROM analytics.inventory_health_by_asin ih
     LEFT JOIN stor st ON st.marketplace_id = ih.marketplace_id AND st.asin = ih.asin
     LEFT JOIN age ag ON ag.marketplace_id = ih.marketplace_id AND ag.asin = ih.asin
     LEFT JOIN aged_tot at ON at.marketplace_id = ih.marketplace_id
     LEFT JOIN settled_aged sa ON sa.marketplace_id = ih.marketplace_id
     LEFT JOIN fx_map safx ON safx.ccy = TRIM(BOTH FROM sa.currency_code)
     LEFT JOIN analytics.product_profitability_30d p ON p.marketplace_id = ih.marketplace_id AND p.asin = ih.asin
     LEFT JOIN cogs c ON c.marketplace_id = ih.marketplace_id AND c.asin = ih.asin
     LEFT JOIN fx_map cfx ON cfx.ccy = TRIM(BOTH FROM c.cogs_currency);

-- ---------------------------------------------------------------------------
-- analytics.storage_reconciliation
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.storage_reconciliation AS
 WITH fe_storage AS (
         SELECT financial_events.marketplace_id,
            financial_events.currency_code,
            (date_trunc('month'::text, financial_events.posted_date) - '1 mon'::interval)::date AS charge_month,
            sum(financial_events.amount) FILTER (WHERE financial_events.event_subtype = 'FBAStorageFee'::text AND financial_events.fee_description = 'FBAStorageFee'::text) AS settled_base,
            sum(financial_events.amount) FILTER (WHERE financial_events.event_subtype = 'FBALongTermStorageFee'::text AND financial_events.fee_description = 'FBALongTermStorageFee'::text) AS settled_aged,
            sum(financial_events.amount) FILTER (WHERE financial_events.event_subtype = ANY (ARRAY['STARStorageFee'::text, 'AmazonUpstreamStorageTransportationFee'::text])) AS awd_storage
           FROM analytics.financial_events_attributed financial_events
          WHERE financial_events.event_subtype = ANY (ARRAY['FBAStorageFee'::text, 'FBALongTermStorageFee'::text, 'STARStorageFee'::text, 'AmazonUpstreamStorageTransportationFee'::text])
          GROUP BY financial_events.marketplace_id, financial_events.currency_code, ((date_trunc('month'::text, financial_events.posted_date) - '1 mon'::interval)::date)
        ), alloc AS (
         SELECT storage_settled_by_asin.marketplace_id,
            storage_settled_by_asin.currency_code,
            storage_settled_by_asin.charge_month,
            sum(storage_settled_by_asin.storage_base_allocated) AS allocated_base
           FROM analytics.storage_settled_by_asin
          GROUP BY storage_settled_by_asin.marketplace_id, storage_settled_by_asin.currency_code, storage_settled_by_asin.charge_month
        )
 SELECT f.marketplace_id,
    f.charge_month,
    f.currency_code,
    round(COALESCE(f.settled_base, 0::numeric), 2) AS settled_base,
    round(COALESCE(f.settled_aged, 0::numeric), 2) AS settled_aged,
    round(COALESCE(a.allocated_base, 0::numeric), 2) AS allocated_base,
    round(COALESCE(a.allocated_base, 0::numeric) - COALESCE(f.settled_base, 0::numeric), 2) AS base_variance_abs,
        CASE
            WHEN COALESCE(f.settled_base, 0::numeric) <> 0::numeric THEN round(100.0 * (COALESCE(a.allocated_base, 0::numeric) - f.settled_base) / f.settled_base, 2)
            ELSE NULL::numeric
        END AS base_variance_pct,
    round(COALESCE(f.awd_storage, 0::numeric), 2) AS awd_storage,
    COALESCE(f.settled_base, 0::numeric) <> 0::numeric AND a.allocated_base IS NULL AS base_unallocated,
        CASE
            WHEN COALESCE(f.settled_base, 0::numeric) = 0::numeric THEN 'no_settlement'::text
            WHEN a.allocated_base IS NULL THEN 'unallocated'::text
            WHEN abs(COALESCE(a.allocated_base, 0::numeric) - f.settled_base) <= (0.05 * f.settled_base) THEN 'pass'::text
            WHEN abs(COALESCE(a.allocated_base, 0::numeric) - f.settled_base) <= (0.15 * f.settled_base) THEN 'warn'::text
            ELSE 'fail'::text
        END AS confidence
   FROM fe_storage f
     LEFT JOIN alloc a ON a.marketplace_id = f.marketplace_id AND a.currency_code = f.currency_code::text AND a.charge_month = f.charge_month;

-- ---------------------------------------------------------------------------
-- analytics.storage_settled_by_asin
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.storage_settled_by_asin AS
 WITH mkt_ccy(marketplace_id, currency_code) AS (
         VALUES ('ATVPDKIKX0DER'::text,'USD'::text), ('A1F83G8C2ARO7P'::text,'GBP'::text)
        ), settled AS (
         SELECT fe.marketplace_id,
            mc.currency_code,
            (date_trunc('month'::text, fe.posted_date) - '1 mon'::interval)::date AS charge_month,
            sum(fe.amount) AS base_total
           FROM analytics.financial_events_attributed fe
             JOIN mkt_ccy mc ON mc.marketplace_id = fe.marketplace_id AND mc.currency_code = fe.currency_code::text
          WHERE fe.event_subtype = 'FBAStorageFee'::text AND fe.fee_description = 'FBAStorageFee'::text
          GROUP BY fe.marketplace_id, mc.currency_code, ((date_trunc('month'::text, fe.posted_date) - '1 mon'::interval)::date)
        ), dims AS (
         SELECT fba_item_dimensions.marketplace_id,
            fba_item_dimensions.asin,
            max(fba_item_dimensions.item_volume_m3) AS item_volume_m3
           FROM brain.fba_item_dimensions
          GROUP BY fba_item_dimensions.marketplace_id, fba_item_dimensions.asin
        ), basis AS (
         SELECT ih.marketplace_id,
            ih.asin,
            ih.product_name,
            GREATEST(COALESCE(ih.afn_total_quantity, 0::bigint) - COALESCE(ih.afn_inbound_total, 0::bigint), 0::bigint) AS fc_units,
            GREATEST(COALESCE(ih.afn_total_quantity, 0::bigint) - COALESCE(ih.afn_inbound_total, 0::bigint), 0::bigint)::numeric * COALESCE(dm.item_volume_m3, 0::numeric) AS volume_basis_m3
           FROM analytics.inventory_health_by_asin ih
             LEFT JOIN dims dm ON dm.asin = ih.asin AND dm.marketplace_id = ih.marketplace_id
        ), tot AS (
         SELECT basis.marketplace_id,
            sum(basis.volume_basis_m3) AS basis_sum
           FROM basis
          GROUP BY basis.marketplace_id
        )
 SELECT s.charge_month,
    b.marketplace_id,
    b.asin,
    b.product_name,
    s.currency_code,
    b.fc_units,
    round(b.volume_basis_m3, 6) AS volume_basis_m3,
    round(s.base_total * b.volume_basis_m3 / NULLIF(t.basis_sum, 0::numeric), 4) AS storage_base_allocated,
    round(s.base_total, 2) AS marketplace_settled_base,
    'volume_share'::text AS allocation_method,
    t.basis_sum = 0::numeric OR b.volume_basis_m3 = 0::numeric AS basis_missing
   FROM settled s
     JOIN basis b ON b.marketplace_id = s.marketplace_id
     JOIN tot t ON t.marketplace_id = s.marketplace_id;

-- ---------------------------------------------------------------------------
-- brain.refund_events
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW brain.refund_events AS
 SELECT fe.event_id,
    fe.marketplace_id,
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
    fe.ingested_at,
    o.purchase_date AS original_purchase_date
   FROM analytics.financial_events_attributed fe
     LEFT JOIN brain.orders o ON o.amazon_order_id = fe.amazon_order_id AND o.marketplace_id = fe.marketplace_id
  WHERE fe.event_type = ANY (ARRAY['RefundEvent'::text, 'GuaranteeClaimEvent'::text, 'ChargebackEvent'::text]);


INSERT INTO meta.migration_history (filename)
VALUES ('0070_repoint_views_to_attributed_finances.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
