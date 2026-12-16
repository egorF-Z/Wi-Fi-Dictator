import test from 'node:test';
import assert from 'node:assert/strict';
import { collectAndPersist } from './aggregate-writer.mjs';

test('aggregate writer persists only allowlisted aggregate columns', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async url => new Response(JSON.stringify(String(url).endsWith('/api/v1/zones')
    ? [{ zone: 'room-1', room: 'room-1', presence_probability: 0.9, confidence: 0.8, evidence: 'MEASURED', raw_csi: [1, 2], mac: 'redacted' }]
    : [{ node_id: 1, stale: false, rssi_dbm: -48, engine_error_count: 0, raw_csi: [3] }]), { status: 200 });
  const recordingPool = { connect: async () => ({
    query: async (sql, values) => { calls.push({ sql, values }); }, release() {},
  }) };
  try {
    await collectAndPersist({ pool: recordingPool, serverUrl: 'http://local/', token: 't', siteId: 'test', groups: { canary: [1] }, intervalMs: 1 });
    assert.equal(calls.filter(call => call.sql.startsWith('INSERT')).length, 2);
    assert.ok(calls.every(call => !/raw_csi|mac|person_id|pose|phase|amplitude/i.test(call.sql)));
    assert.ok(calls.filter(call => call.sql.startsWith('INSERT')).every(call => !call.values.some(value => Array.isArray(value))));
  } finally { globalThis.fetch = originalFetch; }
});
