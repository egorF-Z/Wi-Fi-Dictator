import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createOfficeService } from './office-service.mjs';

const token = 'service-test-token-with-at-least-thirty-two-bytes';

async function call(handler, url, authorization = `Bearer ${token}`, method = 'GET', body = undefined, headers = {}) {
  let status; let responseBody;
  const response = { writeHead(code) { status = code; return this; }, end(text) { responseBody = text; } };
  await handler({ method, url, headers: { authorization, ...headers }, ...(body === undefined ? {} : { async *[Symbol.asyncIterator]() { yield Buffer.from(body); } }) }, response);
  return { status, body: JSON.parse(responseBody) };
}

test('office service rejects absent backend authorization and exposes aggregate history only', async () => {
  const pool = { query: async sql => ({ rows: sql.includes(' AS date') ? [{ date: '2026-12-15', occupancy_ratio: '0.25' }] : sql.includes(' AS weekday') ? [{ weekday: 1, occupancy_ratio: '0.25' }] : [{ hour: 10, occupancy_ratio: '0.4' }] }) };
  const office = createOfficeService({ pool, env: { RUVIEW_API_TOKEN: token, RUVIEW_SITE_ID: 'office', RUVIEW_TIMEZONE: 'UTC', RUVIEW_FLEET_GROUPS: '{}' } });
  assert.equal((await call(office.handler, '/api/v1/analytics/history', '')).status, 401);
  const result = await call(office.handler, '/api/v1/analytics/history?days=30');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.daily[0], { date: '2026-12-15', occupancy_ratio: 0.25 });
  assert.deepEqual(result.body.by_weekday[0], { weekday: 'Пн', occupancy_ratio: 0.25 });
  assert.equal(result.body.peak_hours[0].hour, 10);
});

test('office service bounds analytics window', async () => {
  let captured;
  const pool = { query: async (_sql, params) => { captured = params; return { rows: [] }; } };
  const office = createOfficeService({ pool, env: { RUVIEW_API_TOKEN: token, RUVIEW_TIMEZONE: 'UTC', RUVIEW_FLEET_GROUPS: '{}' } });
  await call(office.handler, '/api/v1/analytics/history?days=9999');
  assert.equal(captured[1], 90);
});

test('signed booking update cancels only with DB-backed empty history and appears on the room map', async () => {
  const startsAt = Date.now() - 10 * 60_000;
  const samples = Array.from({ length: 11 }, (_, i) => ({ timestamp: startsAt + i * 60_000, count: 0 }));
  const pool = { query: async () => ({ rows: samples.map(sample => ({ timestamp: String(sample.timestamp), count: sample.count })) }) };
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url: String(url), method: init?.method });
    if (String(url).endsWith('/api/v1/zones/rooms')) return Response.json({ rooms: [{ room_id: 'meeting_01', status: 'free' }], timestamp_ms: Date.now() });
    return new Response(null, { status: 204 });
  };
  const bookingSecret = 'b'.repeat(32);
  const eventSecret = 'e'.repeat(32);
  const office = createOfficeService({ pool, fetchImpl, env: {
    RUVIEW_API_TOKEN: token, RUVIEW_TIMEZONE: 'UTC', RUVIEW_FLEET_GROUPS: '{}', SENSING_SERVER_URL: 'http://sensing-server:3000',
    RUVIEW_BOOKING_WEBHOOK_SECRET: bookingSecret, RUVIEW_EVENTS_WEBHOOK: 'https://hooks.example/events', RUVIEW_EVENTS_WEBHOOK_SECRET: eventSecret,
    GOOGLE_CALENDAR_ACCESS_TOKEN: 'calendar-token',
  } });
  const body = JSON.stringify({ booking_id: 'booking-7', event_id: 'event-7', room_id: 'meeting_01', provider: 'google', starts_at: new Date(startsAt).toISOString() });
  const sig = `sha256=${createHmac('sha256', bookingSecret).update(body).digest('hex')}`;
  const result = await call(office.handler, '/api/v1/office/bookings/check', `Bearer ${token}`, 'POST', body, { 'x-ruview-signature': sig });
  assert.equal(result.status, 200);
  assert.equal(result.body.status, 'cancelled');
  assert.ok(fetchCalls.some(item => item.url.includes('googleapis.com/calendar/v3') && item.method === 'DELETE'));
  const map = await call(office.handler, '/api/v1/zones/rooms');
  assert.equal(map.body.rooms[0].booking_status, 'no_show_confirmed');
});
