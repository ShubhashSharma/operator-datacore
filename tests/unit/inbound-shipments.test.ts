// ============================================================================
// inbound-shipments.test.ts
//
// Covers the two pure decisions in src/lib/sp-api/inbound.ts that the restock
// planner depends on and that no downstream check would catch if they drifted:
//
//   1. fulfilment-centre code to planner region. Getting this wrong files UK
//      stock under the EU pool (or the reverse) and the planner orders against
//      cover that does not exist in that market.
//   2. the open versus finished status split, and the open-units arithmetic.
//      Counting a CLOSED shipment as open means never reordering; missing
//      RECEIVING means ordering twice.
//
// Fixture rows are shaped like real v0 getShipments responses seen on the live
// account on 2026-08-08.
//
// Run via: npm test
// ============================================================================

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  fcToDestinationRegion,
  isOpenShipmentStatus,
  openUnits,
  OPEN_SHIPMENT_STATUSES,
  TERMINAL_SHIPMENT_STATUSES,
  FC_PREFIX_REGION,
} from '../../src/lib/sp-api/inbound.js';

describe('fcToDestinationRegion', () => {
  it('maps UK fulfilment centres to UK', () => {
    // LBA4 and LPL2 are the two the live account was actually shipping into.
    for (const fc of ['LBA4', 'LPL2', 'CWL1', 'LTN1', 'LBA1', 'MAN1', 'EMA4', 'BHX2']) {
      assert.equal(fcToDestinationRegion(fc, 'eu'), 'UK', `${fc} should be UK`);
    }
  });

  it('maps EU-continental fulfilment centres to the pooled EU region', () => {
    for (const fc of ['FRA1', 'LEJ1', 'MUC3', 'ORY1', 'LIL1', 'MXP5', 'FCO1', 'MAD4', 'BCN1', 'EDE5', 'WRO5', 'PRG2']) {
      assert.equal(fcToDestinationRegion(fc, 'eu'), 'EU', `${fc} should be EU`);
    }
  });

  it('falls back to US for an unrecognised code read through the NA endpoint', () => {
    // NA is US-only for this account, so an unlisted airport prefix is safe.
    assert.equal(fcToDestinationRegion('PHX3', 'na'), 'US');
    assert.equal(fcToDestinationRegion('ZZZ9', 'na'), 'US');
  });

  it('refuses to guess for an unrecognised code read through the EU endpoint', () => {
    // UK and EU share the eu endpoint, so a guess here would be a coin flip.
    assert.equal(fcToDestinationRegion('ZZZ9', 'eu'), null);
    assert.equal(fcToDestinationRegion('', 'eu'), null);
    assert.equal(fcToDestinationRegion(null, 'eu'), null);
    assert.equal(fcToDestinationRegion(undefined, 'eu'), null);
  });

  it('is insensitive to case and surrounding whitespace', () => {
    assert.equal(fcToDestinationRegion('  lba4 ', 'eu'), 'UK');
    assert.equal(fcToDestinationRegion('fra1', 'eu'), 'EU');
  });

  it('only ever answers with the planner vocabulary', () => {
    const allowed = new Set(['UK', 'US', 'EU']);
    for (const region of Object.values(FC_PREFIX_REGION)) {
      assert.ok(allowed.has(region), `${region} is not a planner region`);
    }
  });
});

describe('isOpenShipmentStatus', () => {
  it('treats every declared open status as open', () => {
    for (const status of OPEN_SHIPMENT_STATUSES) {
      assert.equal(isOpenShipmentStatus(status), true, `${status} should be open`);
    }
  });

  it('treats CLOSED and CANCELLED as finished', () => {
    for (const status of TERMINAL_SHIPMENT_STATUSES) {
      assert.equal(isOpenShipmentStatus(status), false, `${status} should be finished`);
    }
  });

  it('counts RECEIVING as open, because the inventory snapshot does', () => {
    // Every open EU shipment on 2026-08-08 was RECEIVING. Excluding it would
    // have shown zero committed EU supply against 64 real inbound units.
    assert.equal(isOpenShipmentStatus('RECEIVING'), true);
    assert.equal(isOpenShipmentStatus('READY_TO_SHIP'), true);
  });

  it('handles case and whitespace, and rejects nothing-at-all', () => {
    assert.equal(isOpenShipmentStatus(' shipped '), true);
    assert.equal(isOpenShipmentStatus('closed'), false);
    assert.equal(isOpenShipmentStatus(''), false);
    assert.equal(isOpenShipmentStatus(null), false);
    assert.equal(isOpenShipmentStatus(undefined), false);
  });
});

describe('openUnits', () => {
  it('returns what is still owed', () => {
    // Shipment FBA15LXXJP0H, SKU HCRY Wicklow Tumblers: 56 shipped, 48
    // received, and the FBA snapshot showed exactly 8 units inbound.
    assert.equal(openUnits(56, 48), 8);
    assert.equal(openUnits(1224, 0), 1224);
  });

  it('returns zero for a fully received line', () => {
    assert.equal(openUnits(64, 64), 0);
  });

  it('floors at zero when a fulfilment centre over-receives', () => {
    assert.equal(openUnits(20, 24), 0);
  });

  it('treats a missing quantity as zero', () => {
    assert.equal(openUnits(10, null), 10);
    assert.equal(openUnits(null, 5), 0);
    assert.equal(openUnits(undefined, undefined), 0);
  });
});

describe('open supply over fixture shipments', () => {
  interface FixtureShipment {
    shipmentId: string;
    fc: string;
    status: string;
    lines: Array<{ shipped: number; received: number }>;
  }

  const fixtures: FixtureShipment[] = [
    // Live UK shipment, partly checked in.
    { shipmentId: 'FBA15LXXJP0H', fc: 'LBA4', status: 'RECEIVING', lines: [{ shipped: 56, received: 48 }, { shipped: 64, received: 64 }] },
    // Live US shipment, nothing received yet.
    { shipmentId: 'FBA18AAAAAAA', fc: 'PHX3', status: 'WORKING', lines: [{ shipped: 1224, received: 0 }] },
    // German shipment in transit.
    { shipmentId: 'FBA18BBBBBBB', fc: 'FRA1', status: 'IN_TRANSIT', lines: [{ shipped: 100, received: 0 }] },
    // Finished: must contribute nothing even though units look outstanding.
    { shipmentId: 'FBAKC8PH', fc: 'CWL1', status: 'CLOSED', lines: [{ shipped: 500, received: 0 }] },
    { shipmentId: 'FBAKL83V', fc: 'LTN1', status: 'CANCELLED', lines: [{ shipped: 300, received: 0 }] },
  ];

  it('sums only open shipments, by planner region', () => {
    const byRegion: Record<string, number> = {};
    for (const s of fixtures) {
      if (!isOpenShipmentStatus(s.status)) continue;
      const region = fcToDestinationRegion(s.fc, s.fc.startsWith('PHX') ? 'na' : 'eu');
      assert.notEqual(region, null, `${s.fc} should map to a region`);
      for (const line of s.lines) {
        byRegion[region!] = (byRegion[region!] ?? 0) + openUnits(line.shipped, line.received);
      }
    }
    assert.deepEqual(byRegion, { UK: 8, US: 1224, EU: 100 });
  });
});
