-- ============================================================================
-- 0076_awd_cadence_now_scheduled.sql
-- Give awd_inventory_snapshot a freshness budget, now that something runs it.
--
-- WHY
--   0074 set this to NULL with the note "Give it a budget when it is scheduled,
--   not before, or it is permanently red." It is now scheduled: daily-sync.yml
--   gained a "Pull AWD inventory (NA)" step in the same change as this
--   migration. So the condition is met and the budget follows.
--
--   Until 2026-08-13 nothing ran it at all. The lake held a single snapshot from
--   19 June, and the shipment planner spent eight weeks sizing US replenishment
--   against a stock count nearly two months old.
--
-- WHY 25 AND NOT 72
--   AWD runs inside daily-sync at 15:00 UTC, so 25 hours is one cycle plus an
--   hour, matching orders, sales-traffic, finances and settlements.
--
--   fba_inbound_shipments keeps 72 hours deliberately, even though it now runs
--   on the same daily schedule. Its step is continue-on-error, because an
--   inbound feed that fails should not red-X a sync that also carries orders and
--   finances, so a 25-hour budget would page on a single transient miss. 72
--   allows two consecutive failures before it alerts, which is the right
--   threshold for a step that is allowed to fail quietly once.
--
--   That is a real trade rather than a tidy default: a persistently broken
--   inbound feed stays invisible for three days, and in that window the planner
--   over-proposes because it cannot see what is already in transit. Three days
--   of over-proposing is visible and recoverable. Paging on every transient
--   failure is what trains people to ignore the alert.
-- ============================================================================

BEGIN;

UPDATE meta.sync_cadence
   SET expected_max_hours = 25,
       note = 'daily-sync, 15:00 UTC, NA only (AWD is a US programme). Scheduled 2026-08-13; before that it had never run on a schedule and the lake held one snapshot from 19 June.',
       updated_at = now()
 WHERE object = 'awd_inventory_snapshot';

INSERT INTO meta.migration_history (filename)
VALUES ('0076_awd_cadence_now_scheduled.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
