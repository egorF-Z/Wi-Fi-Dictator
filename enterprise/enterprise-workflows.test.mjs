import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { FleetCoordinator, verifyFirmwareArtifact } from './fleet-coordinator.mjs';
import { NightlyCalibrationScheduler } from './nightly-calibration.mjs';
import { GhostBookingKiller, OfficeModePolicy, MicrosoftGraphAdapter, verifyWebhookSignature, postSignedWebhook, publishOccupancy } from './office-integrations.mjs';

const groups = { canary: [1, 2], 'prod-group-1': [3], 'prod-group-2': [4] };
function artifactFixture() {
  const bytes = Buffer.from('signed firmware artifact');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { bytes, sha256, signature: sign(null, Buffer.from(sha256, 'hex'), privateKey).toString('base64'), publicKey };
}

test('OTA verifies digest and signature and advances groups in order', async () => {
  const artifact = artifactFixture();
  const order = [];
  const adapter = {
    health: async ids => Object.fromEntries(ids.map(id => [id, { online: true, engine_error_count: 0 }])),
    deploy: async ({ group }) => order.push(`deploy:${group}`),
    rollback: async ({ group }) => order.push(`rollback:${group}`),
    wait: async () => { now += 1_000; },
  };
  let now = 100;
  const coordinator = new FleetCoordinator({ adapter, stabilizationMs: 1_000, pollMs: 1_000, clock: () => now });
  const result = await coordinator.rollout({ artifact, groups, publicKey: artifact.publicKey });
  assert.equal(result.status, 'complete');
  assert.deepEqual(order, ['deploy:canary', 'deploy:prod-group-1', 'deploy:prod-group-2']);
});

test('OTA rolls back a group when canary engine errors increase', async () => {
  const artifact = artifactFixture();
  let calls = 0;
  const order = [];
  const coordinator = new FleetCoordinator({ stabilizationMs: 1_000, pollMs: 100, adapter: {
    health: async ids => Object.fromEntries(ids.map(id => [id, { online: true, engine_error_count: ++calls > 2 ? 1 : 0 }])),
    deploy: async ({ group }) => order.push(`deploy:${group}`),
    rollback: async ({ group }) => order.push(`rollback:${group}`), wait: async () => {},
  } });
  await assert.rejects(coordinator.rollout({ artifact, groups, publicKey: artifact.publicKey }), /engine_error_count increased/);
  assert.deepEqual(order, ['deploy:canary', 'rollback:canary']);
  assert.equal(coordinator.snapshot().status, 'rolled_back');
});

test('firmware digest mismatch is rejected before deployment', () => {
  const artifact = artifactFixture();
  assert.throws(() => verifyFirmwareArtifact({ ...artifact, sha256: '0'.repeat(64) }), /SHA-256 mismatch/);
});

test('OTA does not start when any assigned node is offline or lacks baseline health', async () => {
  const artifact = artifactFixture();
  let deployed = false;
  const coordinator = new FleetCoordinator({ adapter: {
    health: async ids => Object.fromEntries(ids.map(id => [id, { online: id !== 2, engine_error_count: 0 }])),
    deploy: async () => { deployed = true; }, rollback: async () => {}, wait: async () => {},
  } });
  await assert.rejects(coordinator.rollout({ artifact, groups, publicKey: artifact.publicKey }), /offline or unknown nodes/);
  assert.equal(deployed, false);
  assert.equal(coordinator.snapshot().status, 'failed');
});

test('nightly calibration requires 15 minutes empty and skips guarded zone', async () => {
  const now = new Date('2026-12-15T03:00:00Z');
  const start = now.getTime() - 15 * 60_000;
  const readings = { samples: Array.from({ length: 16 }, (_, i) => ({ timestamp: start + i * 60_000, count: 0 })) };
  const calibrated = [];
  const logs = [];
  const scheduler = new NightlyCalibrationScheduler({ timeZone: 'UTC', zones: ['open', 'server_room'], occupancy: async ({ scope, zoneId }) => scope === 'site' ? readings : zoneId === 'server_room' ? { ...readings, night_guard_present: true } : readings, calibrate: async ({ zoneId }) => calibrated.push(zoneId), log: value => logs.push(value) });
  const result = await scheduler.tick(now);
  assert.deepEqual(calibrated, ['open']);
  assert.equal(result.results[1].status, 'skipped_guard_present');
  assert.equal(logs.length, 2);
  assert.equal((await scheduler.tick(now)).status, 'already_ran');
});

test('nightly calibration fails closed on missing occupancy history', async () => {
  const calibrated = [];
  const scheduler = new NightlyCalibrationScheduler({ timeZone: 'UTC', zones: ['open'], occupancy: async () => ({ samples: [] }), calibrate: async zone => calibrated.push(zone) });
  assert.equal((await scheduler.tick(new Date('2026-12-15T03:00:00Z'))).reason, 'site_not_verified_empty');
  assert.equal(calibrated.length, 0);
});

test('nightly calibration rejects gaps in otherwise empty history', async () => {
  const now = new Date('2026-12-15T03:00:00Z');
  const start = now.getTime() - 15 * 60_000;
  const readings = { samples: [{ timestamp: start, count: 0 }, { timestamp: start + 14 * 60_000, count: 0 }, { timestamp: now.getTime(), count: 0 }] };
  let calls = 0;
  const scheduler = new NightlyCalibrationScheduler({ timeZone: 'UTC', zones: ['open'], occupancy: async () => readings, calibrate: async () => calls++ });
  assert.equal((await scheduler.tick(now)).reason, 'site_not_verified_empty');
  assert.equal(calls, 0);
});

test('ghost booking cancellation needs continuous zero occupancy for 10 minutes', async () => {
  let cancellations = 0;
  const killer = new GhostBookingKiller({ calendarAdapter: { cancel: async () => { cancellations++; } }, now: () => 10 * 60_000 });
  const samples = Array.from({ length: 11 }, (_, i) => ({ timestamp: i * 60_000, count: 0 }));
  assert.equal((await killer.evaluate({ bookingId: 'b1', eventId: 'e1', roomId: 'r1', startsAt: 0, occupancySamples: samples })).status, 'cancelled');
  assert.equal((await killer.evaluate({ bookingId: 'b1', eventId: 'e1', roomId: 'r1', startsAt: 0, occupancySamples: samples })).status, 'already_processed');
  assert.equal(cancellations, 1);
});

test('ghost booking retains booking when room was occupied or evidence incomplete', async () => {
  let cancellations = 0;
  const killer = new GhostBookingKiller({ calendarAdapter: { cancel: async () => { cancellations++; } }, now: () => 10 * 60_000 });
  const samples = Array.from({ length: 11 }, (_, i) => ({ timestamp: i * 60_000, count: i === 6 ? 1 : 0 }));
  assert.equal((await killer.evaluate({ bookingId: 'b2', eventId: 'e2', roomId: 'r1', startsAt: 0, occupancySamples: samples })).status, 'occupied');
  assert.equal(cancellations, 0);
});

test('night security alert only fires outside office hours and for presence', async () => {
  const policy = new OfficeModePolicy({ timeZone: 'UTC' });
  const alerts = [];
  const dispatch = async alert => alerts.push(alert);
  assert.equal(await policy.alertForPresence({ zoneId: 'server_room', count: 1, date: new Date('2026-12-15T22:00:00Z'), dispatch }), true);
  assert.equal(alerts[0].severity, 'critical');
  assert.equal(await policy.alertForPresence({ zoneId: 'open', count: 1, date: new Date('2026-12-15T12:00:00Z'), dispatch }), false);
  assert.equal(await policy.alertForPresence({ zoneId: 'open', count: 0, date: new Date('2026-12-15T22:00:00Z'), dispatch }), false);
});

test('webhook signature check rejects altered payload', () => {
  const body = Buffer.from('{"event_id":"e1"}');
  const signature = `sha256=${createHmac('sha256', 'secret').update(body).digest('hex')}`;
  assert.equal(verifyWebhookSignature(body, signature, 'secret'), true);
  assert.equal(verifyWebhookSignature(Buffer.from('{}'), signature, 'secret'), false);
});

test('outgoing webhook is HMAC signed and HVAC publishes a bounded aggregate ratio', async () => {
  let sent;
  await postSignedWebhook('https://hooks.example/events', 'x'.repeat(32), { event_id: 'evt-1', type: 'room-free' }, async (_url, init) => { sent = init; return new Response(null, { status: 204 }); });
  assert.equal(verifyWebhookSignature(Buffer.from(sent.body), sent.headers['x-ruview-signature'], 'x'.repeat(32)), true);
  let published;
  const client = { publish(topic, payload, options, callback) { published = { topic, payload, options }; callback(); } };
  const result = await publishOccupancy({ client, zoneId: 'open_a', count: 250, capacity: 200 });
  assert.deepEqual(result, { topic: 'building/hvac/open_a/occupancy_ratio', ratio: 1 });
  assert.equal(published.payload, '1.0000');
  assert.equal(published.options.qos, 1);
  assert.equal(published.options.retain, false);
});

test('Microsoft Graph cancellation uses the /me event endpoint over HTTPS', async () => {
  let requestUrl;
  const graph = new MicrosoftGraphAdapter({ accessToken: 'provider-token', fetchImpl: async url => { requestUrl = url; return new Response(null, { status: 204 }); } });
  await graph.cancel({ eventId: 'event/42' });
  assert.equal(requestUrl, 'https://graph.microsoft.com/v1.0/me/events/event%2F42');
});
