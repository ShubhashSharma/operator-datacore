-- ============================================================================
-- 0078_replayable_refund_events_and_rls_sweep.sql
-- Make `npm run check:migrations` pass again, and fix the real bug it was
-- pointing at.
--
-- WHY (2026-08-14)
--   check:migrations replays every migration in order against live production
--   inside a transaction it then rolls back. That only works if every
--   migration is still applicable on top of today's schema. It has been
--   failing at the third file for some time:
--
--     0003_brain_amazon.sql
--     cannot change name of view column "original_purchase_date"
--                                    to "posted_date_estimated"
--
--   Nothing was renamed. brain.refund_events is defined as
--   `SELECT fe.*, o.purchase_date AS original_purchase_date`, and a view
--   freezes the expansion of `*` at the moment it is created. The view was
--   created when brain.financial_events had 17 columns, so it holds 17 plus
--   original_purchase_date at position 18. Migration 0066 then added an
--   18th column, posted_date_estimated, to the table. Re-running 0003 now
--   expands `fe.*` to 18 columns, which puts posted_date_estimated at
--   position 18 where the stored view has original_purchase_date, and
--   CREATE OR REPLACE VIEW is not allowed to rename a column.
--
--   So the error is a symptom. The bug is that brain.refund_events has been
--   quietly missing posted_date_estimated ever since 0066 landed, while its
--   definition says `fe.*` and every reader reasonably assumes it carries
--   every financial_events column. It does not.
--
--   Dropping and recreating the view fixes both at once: the view picks up
--   the column it should always have had, and its stored column list becomes
--   identical to what 0003's `fe.*` now expands to, so 0003 replays cleanly.
--
--   Verified before writing this: nothing depends on brain.refund_events
--   (zero dependent views), so the drop is safe. Its grants are re-applied
--   below because DROP discards them.
--
-- WHY THE RLS SWEEP
--   The same check then fails a second time, on posture rather than syntax:
--   11 tables in raw/brain/ops/meta have RLS disabled and carry no policy.
--
--     ads_ad_group_names     fba_item_dimensions   sku_duty_layer
--     ads_campaign_names     fba_storage_fees      tariff_overlay
--     fba_inventory_age      hts_base_rate         us_import_duty_rate
--     report_fatal_marker    inbound_freight_rate
--
--   All 11 were created after 0026_enable_rls_lockdown.sql, which swept every
--   table that existed at the time and left a note saying later tables must
--   enable RLS themselves or a future migration must re-run the loop. That
--   did not consistently happen. This is the future migration re-running the
--   loop; it is the same idempotent block as 0026, so it also catches
--   anything else added since and is safe to re-run.
--
--   This is defence in depth, not a live exposure. anon and authenticated
--   have no USAGE on these schemas and cannot reach the tables today. RLS
--   keeps a future accidental GRANT USAGE from turning into a full read.
--
-- WHAT IT DOES NOT FIX
--   0003 still says `CREATE OR REPLACE VIEW ... SELECT fe.*`, so the day a
--   19th column is added to brain.financial_events, the replay breaks again
--   in exactly this way and needs exactly this drop-and-recreate. Making it
--   permanent means editing 0003 to drop before it creates, which is a
--   deliberate edit to an applied migration and is left as a decision rather
--   than taken here.
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- brain.refund_events, recreated so `fe.*` expands to the current table
-- ---------------------------------------------------------------------------

DROP VIEW IF EXISTS brain.refund_events;

CREATE VIEW brain.refund_events AS
    SELECT
        fe.*,
        o.purchase_date AS original_purchase_date
    FROM brain.financial_events fe
    LEFT JOIN brain.orders o
      ON o.amazon_order_id = fe.amazon_order_id
     AND o.marketplace_id = fe.marketplace_id
    WHERE fe.event_type IN ('RefundEvent', 'GuaranteeClaimEvent', 'ChargebackEvent');

COMMENT ON VIEW brain.refund_events IS
'Refund-flavoured financial events joined to their original order. Memory: refunds reduce gross sales (Box 1), not net total (Box 4). Recreated by 0078 so that `fe.*` expands to the current brain.financial_events; between 0066 and 0078 this view silently omitted posted_date_estimated, because a view freezes the expansion of `*` at creation time and 0066 widened the table afterwards. If a column is ever added to brain.financial_events and this view does not show it, that is the same fault and the fix is to drop and recreate the view rather than CREATE OR REPLACE it.';

-- DROP VIEW discards grants, so re-apply exactly what was on it before
-- (operator_readwrite held INSERT, SELECT, UPDATE; postgres owns it).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'operator_readwrite') THEN
    GRANT SELECT, INSERT, UPDATE ON brain.refund_events TO operator_readwrite;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- RLS sweep. Same idempotent loop as 0026, re-run to cover every table added
-- since. ENABLE is a no-op where RLS is already on, and the policy is dropped
-- before it is created so a re-run cannot collide with itself.
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  s TEXT;
  t TEXT;
  swept INT := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'operator_readwrite') THEN
    RAISE NOTICE 'operator_readwrite does not exist; enabling RLS without policies';
  END IF;

  FOR s IN SELECT unnest(ARRAY['raw', 'brain', 'ops', 'meta']) LOOP
    FOR t IN
      SELECT tablename FROM pg_tables WHERE schemaname = s ORDER BY tablename
    LOOP
      EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', s, t);

      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'operator_readwrite') THEN
        EXECUTE format('DROP POLICY IF EXISTS operator_readwrite_all ON %I.%I', s, t);
        EXECUTE format(
          'CREATE POLICY operator_readwrite_all ON %I.%I '
          'FOR ALL TO operator_readwrite '
          'USING (true) WITH CHECK (true)',
          s, t
        );
      END IF;

      swept := swept + 1;
    END LOOP;
  END LOOP;

  RAISE NOTICE 'RLS sweep covered % table(s) in raw/brain/ops/meta', swept;
END $$;

-- ---------------------------------------------------------------------------
-- Verify the intent was actually achieved, matching the belt-and-braces check
-- 0026 does. Raising here rolls the whole migration back.
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  bad RECORD;
  n INT := 0;
BEGIN
  FOR bad IN
    SELECT n2.nspname AS schemaname, c.relname AS tablename
      FROM pg_class c
      JOIN pg_namespace n2 ON n2.oid = c.relnamespace
     WHERE c.relkind = 'r'
       AND n2.nspname IN ('raw', 'brain', 'ops', 'meta')
       AND NOT c.relrowsecurity
     ORDER BY 1, 2
  LOOP
    RAISE WARNING 'still without RLS: %.%', bad.schemaname, bad.tablename;
    n := n + 1;
  END LOOP;

  IF n > 0 THEN
    RAISE EXCEPTION '0078 did not achieve RLS on % table(s)', n;
  END IF;
END $$;

INSERT INTO meta.migration_history (filename)
VALUES ('0078_replayable_refund_events_and_rls_sweep.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
