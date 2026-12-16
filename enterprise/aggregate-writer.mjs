import { setTimeout as delay } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
import { zoneAggregate, nodeHealthAggregate, assignFleetGroup, RoomDebouncer } from './aggregate-domain.mjs';

async function fetchJson(baseUrl, route, token) {
  const response = await fetch(new URL(route, baseUrl), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`${route} returned HTTP ${response.status}`);
  return response.json();
}

const roomDebouncer = new RoomDebouncer();
async function collectAndPersist({ pool, serverUrl, token, siteId, groups, intervalMs = 15_000, now = Date.now() }) {
  const [zonesPayload, nodesPayload] = await Promise.all([
    fetchJson(serverUrl, '/api/v1/zones', token), fetchJson(serverUrl, '/api/v1/nodes', token),
  ]);
  const zones = Array.isArray(zonesPayload) ? zonesPayload : zonesPayload.zones;
  const nodes = Array.isArray(nodesPayload) ? nodesPayload : nodesPayload.nodes;
  if (!Array.isArray(zones) || !Array.isArray(nodes)) throw new Error('unexpected sensing API response');
  const recordedAt = new Date(now);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const raw of zones) {
      const z = zoneAggregate(raw, recordedAt);
      await client.query(`INSERT INTO zone_occupancy_history
        (recorded_at, site_id, zone_id, room_id, presence_probability, confidence, occupied, estimated_person_count, evidence)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [z.recordedAt, siteId, z.zoneId, z.roomId, z.probability, z.confidence,
        z.probability == null ? null : z.probability >= 0.65, z.estimatedPersonCount, z.evidence]);
      const event = roomDebouncer.observe(raw, now);
      if (event) await client.query(`INSERT INTO room_status_events
        (recorded_at, site_id, room_id, event_type, previous_status, status) VALUES ($1,$2,$3,$4,$5,$6)`,
      [event.occurredAt, siteId, event.roomId, event.eventType, event.previous, event.status]);
    }
    for (const raw of nodes) {
      const group = assignFleetGroup(raw.node_id, groups);
      const n = nodeHealthAggregate(raw, { group, recordedAt });
      await client.query(`INSERT INTO node_health_metrics
        (recorded_at, site_id, node_id, zone_id, rollout_group, online, rssi_dbm, calibration_drift, engine_error_count)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [n.recordedAt, siteId, n.nodeId, n.zoneId, n.rolloutGroup, n.online, n.rssiDbm, n.calibrationDrift, n.engineErrorCount]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  await delay(intervalMs);
}

export { collectAndPersist };

if (process.env.DATABASE_URL) {
  const { Pool } = await import('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSLMODE === 'require' ? { rejectUnauthorized: true } : undefined });
  const groups = process.env.RUVIEW_FLEET_GROUPS
    ? JSON.parse(process.env.RUVIEW_FLEET_GROUPS)
    : JSON.parse(await readFile(process.env.RUVIEW_FLEET_GROUPS_FILE || '/config/fleet-groups.json', 'utf8'));
  const config = { pool, serverUrl: process.env.SENSING_SERVER_URL, token: process.env.RUVIEW_API_TOKEN, siteId: process.env.RUVIEW_SITE_ID || 'office', groups };
  if (!config.serverUrl || !config.token) throw new Error('SENSING_SERVER_URL and RUVIEW_API_TOKEN are required');
  for (;;) {
    try { await collectAndPersist(config); }
    catch (error) { process.stderr.write(`aggregate collection failed: ${error.message}\n`); await delay(5000); }
  }
}
