-- ============================================================================
-- 0057_orders_marketplace_from_channel_dedup.sql
-- Re-attribute brain.orders.marketplace_id from the order's true sales-channel,
-- correctly handling orders that were ingested under MORE THAN ONE wrong
-- marketplace.
--
-- Supersedes 0054, which failed with a duplicate-key violation on
-- (marketplace_id, amazon_order_id). GET_FLAT_FILE_ALL_ORDERS is account-wide,
-- and each EU marketplace backfill (DE, then ES, FR, ...) stamped the whole
-- account's orders with ITS requested marketplace. So a single order can sit
-- under several wrong marketplace_ids at once (measured 2026-08-05: 570 orders
-- under >1 marketplace). 0054 only de-duplicated a mislabeled row against the
-- CORRECT-marketplace row; when two WRONG copies both relabel to the same
-- (correct_id, order_id), step 2's UPDATE collided.
--
-- Fix: add step 1b — among the wrong copies that would relabel to the same
-- (correct_id, order_id), keep one (lowest ctid) and delete the rest. Steps 1
-- and 2 are otherwise identical to 0054. Atomic and idempotent (re-running
-- matches nothing once corrected). order_items is keyed on amazon_order_id
-- only, so nothing there moves.
-- ============================================================================

BEGIN;

-- The relabel touches ~150k rows; give it room over the role's default.
SET LOCAL statement_timeout = '600s';

CREATE TEMP TABLE _channel_map (sales_channel text PRIMARY KEY, correct_id text)
  ON COMMIT DROP;
INSERT INTO _channel_map (sales_channel, correct_id) VALUES
  ('Amazon.com',    'ATVPDKIKX0DER'),
  ('Amazon.ca',     'A2EUQ1WTGCTBG2'),
  ('Amazon.com.mx', 'A1AM78C64UM0Y8'),
  ('Amazon.co.uk',  'A1F83G8C2ARO7P'),
  ('Amazon.de',     'A1PA6795UKMFR9'),
  ('Amazon.fr',     'A13V1IB3VIYZZH'),
  ('Amazon.it',     'APJ6JRA9NG5V4'),
  ('Amazon.es',     'A1RKKUPIHCS9HS'),
  ('Amazon.nl',     'A1805IZSGTT6HS'),
  ('Amazon.se',     'A2NODRKZP88ZB9'),
  ('Amazon.pl',     'A1C3SOZRARQ6R3'),
  ('Amazon.com.be', 'AMEN7PMS3EDWL'),
  ('Amazon.ie',     'A28R8C7NBKEWEA'),
  ('Amazon.com.tr', 'A33AVAJ2PDY3EV'),
  ('Amazon.co.jp',  'A1VC38T7YXB528');

-- 1. Drop mislabeled rows that would collide with an already-correct row.
DELETE FROM brain.orders o
USING _channel_map m
WHERE o.sales_channel = m.sales_channel
  AND o.marketplace_id <> m.correct_id
  AND EXISTS (
    SELECT 1 FROM brain.orders c
    WHERE c.amazon_order_id = o.amazon_order_id
      AND c.marketplace_id  = m.correct_id
  );

-- 1b. Dedupe the remaining wrong copies of the same order that map to the same
--     correct marketplace (the case 0054 missed): keep one (lowest ctid), drop
--     the rest, so step 2's relabel cannot collide. Window function so the
--     mislabeled set is scanned once (the correlated-subquery form is O(N^2)
--     over ~150k rows and times out).
WITH ranked AS (
  SELECT o.ctid,
         row_number() OVER (
           PARTITION BY m.correct_id, o.amazon_order_id ORDER BY o.ctid
         ) AS rn
  FROM brain.orders o
  JOIN _channel_map m ON o.sales_channel = m.sales_channel
  WHERE o.marketplace_id <> m.correct_id
)
DELETE FROM brain.orders o
USING ranked r
WHERE o.ctid = r.ctid
  AND r.rn > 1;

-- 2. Relabel the survivors to their true marketplace.
UPDATE brain.orders o
   SET marketplace_id = m.correct_id,
       updated_at     = NOW()
  FROM _channel_map m
 WHERE o.sales_channel = m.sales_channel
   AND o.marketplace_id <> m.correct_id;

INSERT INTO meta.migration_history (filename)
VALUES ('0057_orders_marketplace_from_channel_dedup.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
