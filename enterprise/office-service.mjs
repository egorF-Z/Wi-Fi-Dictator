import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { FleetCoordinator, GROUPS } from './fleet-coordinator.mjs';
import { NightlyCalibrationScheduler } from './nightly-calibration.mjs';
import { GhostBookingKiller, OfficeModePolicy, GoogleCalendarAdapter, MicrosoftGraphAdapter, Bitrix24Adapter, postSignedWebhook, verifyWebhookSignature, publishOccupancy, dispatchAlert, connectMqttTls, createSyslogTls } from './office-integrations.mjs';
import { assignFleetGroup } from './aggregate-domain.mjs';

const json = (response, status, value) => { response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); response.end(JSON.stringify(value)); };
async function bodyJson(request) {
  const chunks = []; let size = 0;
  for await (const chunk of request) { size += chunk.length; if (size > 8 * 1024 * 1024) throw new Error('request body too large'); chunks.push(chunk); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function safeEqual(a, b) { const aa = Buffer.from(a ?? ''); const bb = Buffer.from(b ?? ''); return aa.length === bb.length && aa.length > 0 && timingSafeEqual(aa, bb); }
async function callAdapter(url, token, path, payload, method = 'POST') {
  if (!url || !url.startsWith('https://') || !token) throw new Error('a configured HTTPS adapter and credential are required');
  const response = await fetch(new URL(path, url), { method, headers: { authorization: `Bearer ${token}`, ...(payload ? { 'content-type': 'application/json' } : {}) }, body: payload ? JSON.stringify(payload) : undefined, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`adapter ${path} failed with HTTP ${response.status}`);
  return response.status === 204 ? {} : response.json();
}

function createOfficeService({ pool, env = process.env, fetchImpl = fetch, logger = value => process.stdout.write(`${JSON.stringify(value)}\n`) }) {
  if (!pool || !env.RUVIEW_API_TOKEN || Buffer.byteLength(env.RUVIEW_API_TOKEN) < 32) throw new Error('database and backend bearer secret are required');
  const siteId = env.RUVIEW_SITE_ID || 'office';
  const fleetGroups = JSON.parse(env.RUVIEW_FLEET_GROUPS || '{}');
  const zoneCapacities = JSON.parse(env.RUVIEW_ZONE_CAPACITIES || '{}');
  const alerts = [];
  const alertedSamples = new Set();
  const bookings = new Map();
  let mqttClient = null;
  const modePolicy = new OfficeModePolicy({ timeZone: env.RUVIEW_TIMEZONE || 'Europe/Moscow', closedZones: (env.RUVIEW_RESTRICTED_ZONES || 'server_room,accounting').split(',').filter(Boolean) });
  const bookingAdapters = {
    google: new GoogleCalendarAdapter({ accessToken: env.GOOGLE_CALENDAR_ACCESS_TOKEN, calendarId: env.GOOGLE_CALENDAR_ID || 'primary', fetchImpl }),
    microsoft: new MicrosoftGraphAdapter({ accessToken: env.MICROSOFT_GRAPH_ACCESS_TOKEN, fetchImpl }),
    bitrix24: new Bitrix24Adapter({ webhookBase: env.BITRIX24_WEBHOOK_BASE, fetchImpl }),
  };
  const ghostKiller = new GhostBookingKiller({
    calendarAdapter: { cancel: args => {
      const adapter = bookingAdapters[args.provider];
      if (!adapter) throw new Error('calendar provider is not configured');
      return adapter.cancel(args);
    } },
    emit: event => postSignedWebhook(env.RUVIEW_EVENTS_WEBHOOK, env.RUVIEW_EVENTS_WEBHOOK_SECRET, event, fetchImpl),
  });
  let rolloutTask = null;

  const fleetAdapter = {
    async health(ids) {
      const token = env.RUVIEW_API_TOKEN;
      const response = await fetchImpl(new URL('/api/v1/nodes', env.SENSING_SERVER_URL), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error(`sensing node health failed: HTTP ${response.status}`);
      const payload = await response.json(); const nodes = payload.nodes ?? payload;
      return Object.fromEntries(ids.map(id => { const node = nodes.find(item => item.node_id === id); return [id, node ? { online: node.status === 'active', engine_error_count: node.engine_error_count } : {}]; }));
    },
    deploy: ({ group, nodeIds, artifact, rolloutId, signal }) => callAdapter(env.RUVIEW_FLEET_ADAPTER_URL, env.RUVIEW_FLEET_ADAPTER_TOKEN, '/v1/ota/deploy', { group, node_ids: nodeIds, rollout_id: rolloutId, sha256: artifact.sha256, signature: artifact.signature, firmware_base64: artifact.bytes.toString('base64') }, 'POST', signal),
    rollback: ({ group, nodeIds, rolloutId }) => callAdapter(env.RUVIEW_FLEET_ADAPTER_URL, env.RUVIEW_FLEET_ADAPTER_TOKEN, '/v1/ota/rollback', { group, node_ids: nodeIds, rollout_id: rolloutId }),
    wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
  };
  const coordinator = new FleetCoordinator({ adapter: fleetAdapter, stabilizationMs: Number(env.RUVIEW_OTA_STABILIZATION_MS || 120_000), pollMs: Number(env.RUVIEW_OTA_POLL_MS || 5000) });

  const configuredZones = JSON.parse(env.RUVIEW_CALIBRATION_ZONES || '[]');
  const guardZones = new Set((env.RUVIEW_NIGHT_GUARD_ZONES || '').split(',').filter(Boolean));
  let scheduler = null;
  if (configuredZones.length) {
    const occupancy = async ({ scope, zoneId, start, end }) => {
      if (scope === 'zone') {
        const result = await pool.query(`SELECT extract(epoch from recorded_at)*1000 AS timestamp, estimated_person_count AS count
          FROM zone_occupancy_history WHERE site_id=$1 AND zone_id=$2 AND recorded_at >= to_timestamp($3/1000.0) AND recorded_at <= to_timestamp($4/1000.0) ORDER BY recorded_at`, [siteId, zoneId, start, end]);
        return { samples: result.rows.map(row => ({ timestamp: Number(row.timestamp), count: row.count == null ? null : Number(row.count) })), night_guard_present: guardZones.has(zoneId) };
      }
      const activeZones = configuredZones.filter(zone => !guardZones.has(zone));
      if (!activeZones.length) return { samples: [] };
      const result = await pool.query(`SELECT recorded_at, count(DISTINCT zone_id) AS zones, count(estimated_person_count) AS known,
          sum(estimated_person_count) AS count FROM zone_occupancy_history
          WHERE site_id=$1 AND zone_id = ANY($2) AND recorded_at >= to_timestamp($3/1000.0) AND recorded_at <= to_timestamp($4/1000.0)
          GROUP BY recorded_at ORDER BY recorded_at`, [siteId, activeZones, start, end]);
      return { samples: result.rows.map(row => ({ timestamp: new Date(row.recorded_at).getTime(), count: Number(row.zones) === activeZones.length && Number(row.known) === activeZones.length ? Number(row.count) : null })) };
    };
    scheduler = new NightlyCalibrationScheduler({
      zones: configuredZones, occupancy, timeZone: env.RUVIEW_TIMEZONE || 'Europe/Moscow',
      log: logger,
      calibrate: ({ zoneId, reason, runKey }) => callAdapter(env.RUVIEW_CALIBRATION_ADAPTER_URL, env.RUVIEW_CALIBRATION_ADAPTER_TOKEN, '/v1/calibration/zones', { zone_id: zoneId, reason, run_key: runKey }),
    });
  }

  async function history(days) {
    const boundedDays = Math.min(90, Math.max(1, Number(days) || 30));
    const [daily, weekdays, hours] = await Promise.all([
      pool.query(`SELECT date_trunc('day', recorded_at)::date AS date, avg(presence_probability) AS occupancy_ratio
        FROM zone_occupancy_history WHERE site_id=$1 AND recorded_at >= now() - ($2::text || ' days')::interval GROUP BY 1 ORDER BY 1`, [siteId, boundedDays]),
      pool.query(`SELECT extract(dow from recorded_at)::int AS weekday, avg(presence_probability) AS occupancy_ratio
        FROM zone_occupancy_history WHERE site_id=$1 AND recorded_at >= now() - ($2::text || ' days')::interval GROUP BY 1 ORDER BY 1`, [siteId, boundedDays]),
      pool.query(`SELECT extract(hour from recorded_at AT TIME ZONE $3)::int AS hour, avg(presence_probability) AS occupancy_ratio
        FROM zone_occupancy_history WHERE site_id=$1 AND recorded_at >= now() - ($2::text || ' days')::interval GROUP BY 1 ORDER BY 1`, [siteId, boundedDays, env.RUVIEW_TIMEZONE || 'Europe/Moscow']),
    ]);
    const labels = ['Вс','Пн','Вт','Ср','Чт','Пт','Сб'];
    return {
      daily: daily.rows.map(row => ({ date: row.date instanceof Date ? row.date.toISOString().slice(0, 10) : String(row.date), occupancy_ratio: Number(row.occupancy_ratio) })),
      by_weekday: weekdays.rows.map(row => ({ weekday: labels[Number(row.weekday)], occupancy_ratio: Number(row.occupancy_ratio) })),
      peak_hours: hours.rows.map(row => ({ hour: Number(row.hour), occupancy_ratio: Number(row.occupancy_ratio) })).sort((a, b) => b.occupancy_ratio - a.occupancy_ratio).slice(0, 3),
    };
  }
  async function securityAlerts() {
    const result = await pool.query(`SELECT DISTINCT ON (zone_id) zone_id, presence_probability, recorded_at
      FROM zone_occupancy_history WHERE site_id=$1 AND recorded_at >= now()-interval '10 minutes'
      ORDER BY zone_id, recorded_at DESC`, [siteId]);
    for (const row of result.rows) {
      if (Number(row.presence_probability) < 0.65) continue;
      const sampleKey = `${row.zone_id}:${new Date(row.recorded_at).toISOString()}`;
      if (alertedSamples.has(sampleKey)) continue;
      const alert = await modePolicy.alertForPresence({ zoneId: row.zone_id, count: 1, date: new Date(row.recorded_at), dispatch: async value => {
        alerts.unshift(value); alerts.splice(100);
        logger({ event: 'security_alert', ...value });
        const syslog = env.RUVIEW_SYSLOG_HOST && env.RUVIEW_SYSLOG_CA ? createSyslogTls({ host: env.RUVIEW_SYSLOG_HOST, port: Number(env.RUVIEW_SYSLOG_PORT || 6514), ca: await readFile(env.RUVIEW_SYSLOG_CA) }) : undefined;
        await dispatchAlert({ alert: value,
          webhook: env.RUVIEW_SECURITY_WEBHOOK ? async item => postSignedWebhook(env.RUVIEW_SECURITY_WEBHOOK, env.RUVIEW_SECURITY_WEBHOOK_SECRET, item, fetchImpl) : undefined,
          telegramToken: env.TELEGRAM_BOT_TOKEN, telegramChatId: env.TELEGRAM_CHAT_ID, slackWebhook: env.SLACK_WEBHOOK_URL, syslog });
      } });
      if (alert) alertedSamples.add(sampleKey);
      if (alertedSamples.size > 2000) alertedSamples.delete(alertedSamples.values().next().value);
    }
    return { alerts };
  }

  async function publishLatestOccupancy() {
    const zones = Object.entries(zoneCapacities).filter(([zoneId, capacity]) => /^[A-Za-z0-9_.-]{1,64}$/.test(zoneId) && Number.isFinite(capacity) && capacity > 0);
    if (!zones.length) return 0;
    if (!mqttClient) mqttClient = await connectMqttTls({ url: env.RUVIEW_MQTT_URL, ca: await readFile(env.RUVIEW_MQTT_CA_FILE), cert: await readFile(env.RUVIEW_MQTT_CERT_FILE), key: await readFile(env.RUVIEW_MQTT_KEY_FILE), username: env.RUVIEW_MQTT_USERNAME, password: env.RUVIEW_MQTT_PASSWORD });
    const zoneIds = zones.map(([zoneId]) => zoneId);
    const result = await pool.query(`SELECT DISTINCT ON (zone_id) zone_id, estimated_person_count AS count
      FROM zone_occupancy_history WHERE site_id=$1 AND zone_id=ANY($2) AND estimated_person_count IS NOT NULL AND recorded_at >= now()-interval '45 seconds'
      ORDER BY zone_id, recorded_at DESC`, [siteId, zoneIds]);
    const capacities = Object.fromEntries(zones);
    for (const row of result.rows) await publishOccupancy({ client: mqttClient, zoneId: row.zone_id, count: Number(row.count), capacity: capacities[row.zone_id] });
    return result.rows.length;
  }

  async function evaluateBooking(record) {
    if (Date.now() < record.startsAt + 10 * 60_000 || record.status === 'no_show_confirmed') return { status: 'waiting' };
    const result = await pool.query(`SELECT extract(epoch from recorded_at)*1000 AS timestamp, estimated_person_count AS count
      FROM zone_occupancy_history WHERE site_id=$1 AND room_id=$2 AND recorded_at >= to_timestamp($3/1000.0)
      AND recorded_at <= to_timestamp(($3 + 600000)/1000.0) ORDER BY recorded_at`, [siteId, record.roomId, record.startsAt]);
    const decision = await ghostKiller.evaluate({ bookingId: record.bookingId, eventId: record.eventId, roomId: record.roomId, provider: record.provider, startsAt: record.startsAt, ownerId: record.ownerId, type: record.type, occupancySamples: result.rows.map(row => ({ timestamp: Number(row.timestamp), count: row.count == null ? null : Number(row.count) })) });
    record.status = decision.status === 'cancelled' ? 'no_show_confirmed' : decision.status === 'occupied' || decision.status === 'waiting' ? 'booked' : decision.status;
    return decision;
  }

  async function checkDueBookings() {
    const now = Date.now();
    const results = [];
    for (const [roomId, record] of bookings) {
      if (record.endsAt <= now) { bookings.delete(roomId); continue; }
      if (record.status === 'booked' || record.status === 'insufficient_evidence') results.push(await evaluateBooking(record));
    }
    return results;
  }

  async function handler(request, response) {
    if (!safeEqual(request.headers.authorization?.replace(/^Bearer\s+/i, ''), env.RUVIEW_API_TOKEN)) return json(response, 401, { error: 'unauthorized' });
    const url = new URL(request.url, 'http://office-service');
    try {
      if (request.method === 'GET' && url.pathname === '/api/v1/fleet/status') {
        const nodeResponse = await fetchImpl(new URL('/api/v1/nodes', env.SENSING_SERVER_URL), { headers: { authorization: `Bearer ${env.RUVIEW_API_TOKEN}` } });
        if (!nodeResponse.ok) throw new Error('sensing node API unavailable');
        const payload = await nodeResponse.json();
        return json(response, 200, { nodes: (payload.nodes ?? payload).map(node => ({ ...node, rollout_group: assignFleetGroup(node.node_id, fleetGroups) })), rollout: coordinator.snapshot() });
      }
      if (request.method === 'GET' && url.pathname === '/api/v1/analytics/history') return json(response, 200, await history(url.searchParams.get('days')));
      if (request.method === 'GET' && url.pathname === '/api/v1/security/alerts') return json(response, 200, await securityAlerts());
      if (request.method === 'GET' && url.pathname === '/api/v1/zones/rooms') {
        const upstream = await fetchImpl(new URL('/api/v1/zones/rooms', env.SENSING_SERVER_URL), { headers: { authorization: `Bearer ${env.RUVIEW_API_TOKEN}` }, signal: AbortSignal.timeout(5000) });
        if (!upstream.ok) throw new Error(`room status API failed with HTTP ${upstream.status}`);
        const payload = await upstream.json();
        const rooms = (payload.rooms || []).map(room => {
          const booking = bookings.get(room.room_id);
          return booking && ['booked', 'no_show_confirmed', 'insufficient_evidence'].includes(booking.status)
            ? { ...room, booking_status: booking.status === 'insufficient_evidence' ? 'booked' : booking.status }
            : room;
        });
        return json(response, 200, { rooms, timestamp_ms: payload.timestamp_ms });
      }
      if (request.method === 'POST' && url.pathname === '/api/v1/fleet/ota') {
        if (!env.RUVIEW_OTA_PUBLIC_KEY_FILE) return json(response, 503, { error: 'OTA signing public key is not configured' });
        const input = await bodyJson(request);
        const publicKey = await readFile(env.RUVIEW_OTA_PUBLIC_KEY_FILE);
        const artifact = { bytes: Buffer.from(input.firmware_base64 || '', 'base64'), sha256: input.sha256, signature: input.signature };
        if (rolloutTask || coordinator.snapshot().status === 'running') return json(response, 409, { error: 'rollout already running' });
        rolloutTask = coordinator.rollout({ artifact, groups: fleetGroups, publicKey }).catch(error => logger({ event: 'ota_rollout_failed', reason: error.message })).finally(() => { rolloutTask = null; });
        return json(response, 202, coordinator.snapshot());
      }
      if (request.method === 'POST' && url.pathname === '/api/v1/office/bookings/check') {
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        const rawBody = Buffer.concat(chunks);
        if (!verifyWebhookSignature(rawBody, request.headers['x-ruview-signature'], env.RUVIEW_BOOKING_WEBHOOK_SECRET)) return json(response, 401, { error: 'invalid booking webhook signature' });
        const input = JSON.parse(rawBody.toString('utf8'));
        const startsAt = new Date(input.starts_at).getTime();
        if (!input.booking_id || !input.event_id || !input.room_id || !bookingAdapters[input.provider] || !Number.isFinite(startsAt)) throw new Error('invalid signed booking update');
        if (input.cancelled === true) { bookings.delete(input.room_id); return json(response, 200, { status: 'booking_cancelled' }); }
        const record = { bookingId: input.booking_id, eventId: input.event_id, roomId: input.room_id, provider: input.provider, startsAt, endsAt: Number.isFinite(new Date(input.ends_at).getTime()) ? new Date(input.ends_at).getTime() : startsAt + 60 * 60_000, ownerId: input.owner_id, type: input.type, status: 'booked' };
        bookings.set(record.roomId, record);
        const result = await evaluateBooking(record);
        return json(response, 200, result);
      }
      if (request.method === 'POST' && url.pathname === '/api/v1/office/occupancy') {
        const input = await bodyJson(request);
        if (!mqttClient) {
          mqttClient = await connectMqttTls({ url: env.RUVIEW_MQTT_URL, ca: await readFile(env.RUVIEW_MQTT_CA_FILE), cert: await readFile(env.RUVIEW_MQTT_CERT_FILE), key: await readFile(env.RUVIEW_MQTT_KEY_FILE), username: env.RUVIEW_MQTT_USERNAME, password: env.RUVIEW_MQTT_PASSWORD });
        }
        const result = await publishOccupancy({ client: mqttClient, zoneId: input.zone_id, count: input.count, capacity: input.capacity });
        return json(response, 202, result);
      }
      return json(response, 404, { error: 'not found' });
    } catch (error) { logger({ event: 'office_service_error', path: url.pathname, reason: error.message }); return json(response, 400, { error: error.message }); }
  }
  return { handler, scheduler, coordinator, ghostKiller, securityAlerts, publishLatestOccupancy, checkDueBookings, close: () => mqttClient?.end(true) };
}

export { createOfficeService, callAdapter, GROUPS };

if (process.argv[1]?.endsWith('/office-service.mjs') || process.argv[1] === 'office-service.mjs') {
  const env = process.env;
  const { Pool } = await import('pg');
  const pool = new Pool({ connectionString: env.DATABASE_URL, ssl: env.PGSSLMODE === 'require' ? { rejectUnauthorized: true } : undefined });
  const office = createOfficeService({ pool, env });
  const server = createServer(office.handler).listen(Number(env.OFFICE_SERVICE_PORT || 8082), '0.0.0.0');
  if (office.scheduler) setInterval(() => office.scheduler.tick(new Date()).catch(error => process.stderr.write(`${error.message}\n`)), 20_000);
  setInterval(() => office.securityAlerts().catch(error => process.stderr.write(`${error.message}\n`)), 15_000);
  if (Object.keys(JSON.parse(env.RUVIEW_ZONE_CAPACITIES || '{}')).length) setInterval(() => office.publishLatestOccupancy().catch(error => process.stderr.write(`${error.message}\n`)), 15_000);
  setInterval(() => office.checkDueBookings().catch(error => process.stderr.write(`${error.message}\n`)), 15_000);
  const shutdown = async () => { server.close(); office.close(); await pool.end(); process.exit(0); };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
}
