import test from 'node:test';
import assert from 'node:assert/strict';
import { zoneAggregate, nodeHealthAggregate, RoomDebouncer, assignFleetGroup } from './aggregate-domain.mjs';

test('zone persistence is an allowlisted aggregate with no CSI or person identity', () => {
  const record = zoneAggregate({
    room: 'meeting_1', zone: 'meeting_1', presence_probability: 0.8,
    confidence: 0.9, evidence: 'CLAIMED', source: 'node-3',
    csi: [1, 2, 3], mac: 'aa:bb:cc:dd:ee:ff', person_id: 'p-1',
  });
  assert.deepEqual(Object.keys(record).sort(), ['confidence', 'estimatedPersonCount', 'evidence', 'probability', 'recordedAt', 'roomId', 'zoneId'].sort());
  assert.equal(record.estimatedPersonCount, null);
  assert.equal(JSON.stringify(record).includes('csi'), false);
  assert.equal(JSON.stringify(record).includes('person_id'), false);
});

test('zone persistence rejects malformed identity and probabilities', () => {
  assert.throws(() => zoneAggregate({ zone: '../secret', confidence: 0.9 }), /identity/);
  assert.throws(() => zoneAggregate({ zone: 'room-1', confidence: 0.9, presence_probability: 1.1 }), /probability/);
});

test('room transitions require continuous evidence for the full debounce window', () => {
  const tracker = new RoomDebouncer();
  const zone = { room: 'meeting_1', zone: 'meeting_1', presence_probability: 0.9 };
  assert.equal(tracker.observe(zone, 0), null);
  assert.equal(tracker.observe(zone, 119_999), null);
  assert.equal(tracker.observe(zone, 120_000).eventType, 'room-occupied');
  assert.equal(tracker.status('meeting_1'), 'occupied');
  assert.equal(tracker.observe({ ...zone, presence_probability: 0.1 }, 130_000), null);
  assert.equal(tracker.observe({ ...zone, presence_probability: 0.1 }, 250_000).eventType, 'room-free');
});

test('fleet grouping is stable and only accepts declared groups', () => {
  const groups = { canary: [1, 2], 'prod-group-1': [3], 'prod-group-2': [4, 5] };
  assert.equal(assignFleetGroup(2, groups), 'canary');
  assert.equal(assignFleetGroup(4, groups), 'prod-group-2');
  assert.equal(assignFleetGroup(9, groups), 'prod-group-1');
  assert.throws(() => nodeHealthAggregate({ node_id: 256 }), /node id/);
  assert.throws(() => nodeHealthAggregate({ node_id: 2, engine_error_count: -1 }), /error count/);
  assert.equal(nodeHealthAggregate({ node_id: 3, stale: false, rssi_dbm: -55 }, { group: 'canary' }).online, true);
});
