-- 0083_fix_bun_tray_placeholder_cogs.sql
--
-- Replace the GBP 0.99 placeholder cogs_landed on the two Wrenbury bun trays
-- with the actual US landed cost from PO22297 (status: received, 1500 units
-- per destination, order_date 2025-10-07).
--
-- WHY
--   brain.sku_master.cogs_landed was 0.99 for these two ASINs only (2 of 293
--   rows). analytics.product_profitability_30d prices cogs_total off this
--   column, so both SKUs reported CM3 materially above reality:
--       B0GF9L4X59  28.1% reported -> 14.6% actual
--       B0GDJSXGHD  31.0% reported -> 19.1% actual
--
-- BASIS -- what this number does and does not contain
--   The value below is the full US landed cost EXCLUDING import duty.
--     * Duty is excluded because analytics.product_profitability_30d adds it
--       on a separate line (duty_source = 'layered', off analytics.sku_us_duty_costed).
--       Including it here would double-count.
--     * US inbound freight IS included, because the view reports
--       inbound_source = 'in_landed' and sets inbound_total = 0, i.e. it
--       expects inbound to already sit inside cogs_landed. Note this leaves
--       brain.sku_master.us_inbound_per_unit_gbp unused for these rows -- see
--       the FOLLOW-UP note at the bottom.
--
--   PO22297 component build-up (USD, per unit, destination usa_awd):
--                              B0GF9L4X59    B0GDJSXGHD
--     comp_fob                     3.1500        2.9800
--     comp_import_duty             1.8963        1.7940   <- excluded below
--     comp_freight_dock            0.5000        0.5000
--     comp_qa                      0.0400        0.0400
--     comp_bond_fee                0.0100        0.0100
--     comp_amz_location_fee        0.2700        0.2700
--     comp_azus_storage            0.3000        0.3000
--     landed_cost (all-in)         6.2863        6.0140
--     landed ex-duty               4.3900        4.2200
--
--   FX: 1.3382 USD/GBP. Derived, not assumed -- it is the rate already implied
--   by the lake, being analytics.sku_us_duty_costed.duty_per_unit_gbp divided
--   by purchase_order_lines.comp_import_duty. Consistent to 4dp across both
--   SKUs (1.8963/1.4170 = 1.33825; 1.79396/1.3406 = 1.33818).
--
--     B0GF9L4X59   4.3900 / 1.3382 = 3.2805 GBP
--     B0GDJSXGHD   4.2200 / 1.3382 = 3.1535 GBP
--
-- SCOPE
--   Both ASINs are US-only (analytics.product_pnl_daily has ATVPDKIKX0DER rows
--   only, 78 days each, no UK/EU sales). So a single-currency cogs_landed is
--   safe here. It would NOT be safe for a SKU selling both sides of the
--   Atlantic, since PO22297 also carries a uk_3pl_lemonpath line at a different
--   landed cost (GBP 3.59 / GBP 3.42, zero duty).

begin;

update brain.sku_master
set cogs_landed  = 3.2805,
    cogs_currency = 'GBP',
    cogs_source  = 'po_line_received',  -- PO22297, usa_awd leg, ex-duty (qty_received 1500)
    cogs_as_of   = date '2025-10-07',
    updated_at   = now()
where ean = '5060784495435'          -- B0GF9L4X59 Jumbo Burger Bun Tray
  and cogs_landed = 0.99;            -- guard: no-op if already corrected

update brain.sku_master
set cogs_landed  = 3.1535,
    cogs_currency = 'GBP',
    cogs_source  = 'po_line_received',  -- PO22297, usa_awd leg, ex-duty (qty_received 1500)
    cogs_as_of   = date '2025-10-07',
    updated_at   = now()
where ean = '5060784495428'          -- B0GDJSXGHD Hot Dog Bun Tray
  and cogs_landed = 0.99;            -- guard: no-op if already corrected

-- Fail loudly rather than silently half-applying.
do $$
declare
  n_bad integer;
begin
  select count(*) into n_bad
  from brain.sku_master
  where ean in ('5060784495435','5060784495428')
    and (cogs_landed = 0.99 or cogs_landed is null);

  if n_bad > 0 then
    raise exception
      '0083: % bun tray row(s) still carry placeholder/null cogs_landed', n_bad;
  end if;
end $$;

commit;

-- VERIFY (run after applying; expect CM3 ~14.6% and ~19.1%)
--   select asin, cogs_landed, cogs_currency, cogs_source, cogs_as_of
--   from brain.sku_master
--   where ean in ('5060784495435','5060784495428');
--
--   select asin, units_settled, cm3, cm3_margin_pct, cost_completeness
--   from analytics.product_profitability_30d
--   where asin in ('B0GF9L4X59','B0GDJSXGHD');
--
-- FOLLOW-UP (deliberately NOT in this migration -- wider blast radius,
-- needs its own review):
--   1. product_profitability_30d resolves COGS from a single-currency
--      sku_master column while analytics.sku_landed_cost already holds
--      correct per-region values (na: USD 6.2863 / 6.0140; uk_eu: GBP 3.59 /
--      3.42). Repointing the view at the region-matched source would make
--      this class of error structurally impossible instead of hand-patched.
--   2. inbound_source = 'in_landed' silently zeroes inbound_total, so
--      us_inbound_per_unit_gbp (1.4225 / 1.9283 for these two) is dead data
--      that disagrees with the PO actuals (USD 1.08 = GBP 0.81). One of the
--      two is wrong and it is worth knowing which.
--   3. 57 of 293 sku_master rows still have cogs_landed IS NULL.
