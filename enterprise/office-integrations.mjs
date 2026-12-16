import { createHmac, timingSafeEqual } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { connect as tlsConnect } from 'node:tls';

const hmacHex = (secret, body) => createHmac('sha256', secret).update(body).digest('hex');

async function postSignedWebhook(url, secret, event, fetchImpl = fetch) {
  if (!secret || Buffer.byteLength(secret) < 32) throw new Error('webhook secret must contain at least 32 bytes');
  if (!url?.startsWith('https://')) throw new Error('signed webhook endpoint must use HTTPS');
  const body = JSON.stringify(event);
  const signature = hmacHex(secret, body);
  const response = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ruview-signature': `sha256=${signature}`, 'idempotency-key': event.event_id }, body, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`webhook delivery failed: HTTP ${response.status}`);
  return { status: response.status };
}

function verifyWebhookSignature(rawBody, signatureHeader, secret) {
  const match = /^sha256=([a-f0-9]{64})$/.exec(signatureHeader ?? '');
  if (!match || !secret) return false;
  const expected = Buffer.from(hmacHex(secret, rawBody));
  const supplied = Buffer.from(match[1]);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

class GoogleCalendarAdapter {
  constructor({ accessToken, calendarId = 'primary', fetchImpl = fetch }) { Object.assign(this, { accessToken, calendarId, fetchImpl }); }
  async cancel({ eventId }) {
    if (!this.accessToken || !eventId) throw new Error('Google Calendar event ID and access token are required');
    const response = await this.fetchImpl(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(this.calendarId)}/events/${encodeURIComponent(eventId)}`, {
      method: 'DELETE', headers: { authorization: `Bearer ${this.accessToken}` }, signal: AbortSignal.timeout(5000),
    });
    if (![200, 204, 404].includes(response.status)) throw new Error(`Google Calendar cancellation failed: HTTP ${response.status}`);
    return { status: response.status };
  }
}

class MicrosoftGraphAdapter {
  constructor({ accessToken, fetchImpl = fetch }) { Object.assign(this, { accessToken, fetchImpl }); }
  async cancel({ eventId, userId = 'me' }) {
    if (!this.accessToken || !eventId) throw new Error('Microsoft Graph event ID and access token are required');
    const ownerPath = userId === 'me' ? '/me' : `/users/${encodeURIComponent(userId)}`;
    const response = await this.fetchImpl(`https://graph.microsoft.com/v1.0${ownerPath}/events/${encodeURIComponent(eventId)}`, {
      method: 'DELETE', headers: { authorization: `Bearer ${this.accessToken}` }, signal: AbortSignal.timeout(5000),
    });
    if (![200, 202, 204, 404].includes(response.status)) throw new Error(`Microsoft Graph cancellation failed: HTTP ${response.status}`);
    return { status: response.status };
  }
}

class Bitrix24Adapter {
  constructor({ webhookBase, fetchImpl = fetch }) { Object.assign(this, { webhookBase, fetchImpl }); }
  async cancel({ eventId, ownerId, type = 'user' }) {
    if (!this.webhookBase?.startsWith('https://') || !eventId || !ownerId) throw new Error('Bitrix24 HTTPS webhook URL, event ID, and owner are required');
    const response = await this.fetchImpl(`${this.webhookBase.replace(/\/$/, '')}/calendar.event.delete.json`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: eventId, ownerId, type }), signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Bitrix24 cancellation failed: HTTP ${response.status}`);
    const result = await response.json();
    if (result.error) throw new Error(`Bitrix24 cancellation failed: ${result.error}`);
    return result;
  }
}

class GhostBookingKiller {
  constructor({ calendarAdapter, emit = async () => {}, observationPeriodMs = 10 * 60_000, maxSampleGapMs = 60_000, now = () => Date.now() }) {
    if (!calendarAdapter || !Number.isSafeInteger(observationPeriodMs) || observationPeriodMs < 60_000) throw new Error('invalid ghost booking configuration');
    Object.assign(this, { calendarAdapter, emit, observationPeriodMs, maxSampleGapMs, now });
    this.processed = new Set();
  }
  async evaluate({ bookingId, eventId, roomId, provider, startsAt, ownerId, type, occupancySamples }) {
    if (!bookingId || !eventId || !roomId || !Number.isFinite(startsAt) || !Array.isArray(occupancySamples)) throw new Error('invalid booking observation');
    if (this.now() < startsAt + this.observationPeriodMs) return { status: 'waiting' };
    if (this.processed.has(bookingId)) return { status: 'already_processed' };
    const relevant = occupancySamples.filter(sample => sample.timestamp >= startsAt && sample.timestamp <= startsAt + this.observationPeriodMs).sort((a, b) => a.timestamp - b.timestamp);
    if (relevant.length < 2 || relevant[0].timestamp > startsAt + 30_000 || relevant.at(-1).timestamp < startsAt + this.observationPeriodMs - 30_000) return { status: 'insufficient_evidence' };
    if (relevant.some((sample, index) => !Number.isFinite(sample.timestamp) || !Number.isFinite(sample.count) || (index > 0 && sample.timestamp - relevant[index - 1].timestamp > this.maxSampleGapMs))) return { status: 'insufficient_evidence' };
    if (relevant.some(sample => sample.count !== 0 || !Number.isFinite(sample.count))) return { status: 'occupied' };
    const result = await this.calendarAdapter.cancel({ eventId, ownerId, type, provider });
    const event = { event_id: `booking-free-${bookingId}`, type: 'booking-released', provider, booking_id: bookingId, room_id: roomId, reason: 'empty_10_minutes_after_start', occurred_at: new Date(this.now()).toISOString() };
    await this.emit(event);
    this.processed.add(bookingId);
    return { status: 'cancelled', result };
  }
}

class OfficeModePolicy {
  constructor({ timeZone, closedZones = ['server_room', 'accounting'] }) { if (!timeZone) throw new Error('timezone required'); this.timeZone = timeZone; this.closedZones = new Set(closedZones); }
  mode(date = new Date()) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: this.timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date).map(x => [x.type, x.value]));
    const workday = !['Sat', 'Sun'].includes(p.weekday);
    const minute = Number(p.hour) * 60 + Number(p.minute);
    return workday && minute >= 480 && minute < 1260 ? 'analytics' : 'security';
  }
  async alertForPresence({ zoneId, count, date = new Date(), dispatch }) {
    if (this.mode(date) !== 'security' || !(count > 0) || typeof dispatch !== 'function') return false;
    const restricted = this.closedZones.has(zoneId);
    await dispatch({ event_id: `security-${zoneId}-${date.getTime()}`, type: restricted ? 'restricted-zone-presence' : 'after-hours-presence', zone_id: zoneId, count, occurred_at: date.toISOString(), severity: restricted ? 'critical' : 'warning' });
    return true;
  }
}

async function publishOccupancy({ client, zoneId, count, capacity }) {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(zoneId) || !Number.isFinite(count) || count < 0 || !Number.isFinite(capacity) || capacity < 1) throw new Error('invalid occupancy aggregate');
  const ratio = Math.max(0, Math.min(1, count / capacity));
  const topic = `building/hvac/${zoneId}/occupancy_ratio`;
  await new Promise((resolve, reject) => client.publish(topic, ratio.toFixed(4), { qos: 1, retain: false }, error => error ? reject(error) : resolve()));
  return { topic, ratio };
}

async function dispatchAlert({ alert, webhook, telegramToken, telegramChatId, slackWebhook, syslog }) {
  const deliveries = [];
  if (webhook) deliveries.push(webhook(alert));
  if (telegramToken && telegramChatId) deliveries.push(fetch(`https://api.telegram.org/bot${telegramToken}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: telegramChatId, text: `${alert.severity}: ${alert.type} at ${alert.zone_id}` }), signal: AbortSignal.timeout(5000) }).then(response => { if (!response.ok) throw new Error(`Telegram HTTP ${response.status}`); return response; }));
  if (slackWebhook) deliveries.push(fetch(slackWebhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: `${alert.severity}: ${alert.type} at ${alert.zone_id}` }), signal: AbortSignal.timeout(5000) }).then(response => { if (!response.ok) throw new Error(`Slack HTTP ${response.status}`); return response; }));
  if (syslog) deliveries.push(syslog(alert));
  if (!deliveries.length) throw new Error('no security alert destination is configured');
  const results = await Promise.allSettled(deliveries);
  if (results.length && results.every(result => result.status === 'rejected')) throw new Error('all alert destinations failed');
  return results;
}

function createSyslogUdp({ host, port = 514, appName = 'ruview' }) {
  const socket = createSocket('udp4');
  return alert => new Promise((resolve, reject) => {
    const message = `<${alert.severity === 'critical' ? 131 : 132}>1 ${new Date().toISOString()} ruview ${appName} - - ${JSON.stringify(alert)}`;
    socket.send(message, port, host, error => error ? reject(error) : resolve());
  });
}

async function connectMqttTls({ url, ca, cert, key, username, password, clientId = 'ruview-enterprise' }) {
  if (!url?.startsWith('mqtts://') || !ca || !cert || !key) throw new Error('MQTT TLS URL, CA, client certificate, and key are required');
  const mqtt = await import('mqtt');
  const client = mqtt.connect(url, { ca, cert, key, username, password, clientId, rejectUnauthorized: true, protocolVersion: 5, reconnectPeriod: 3000, clean: true });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MQTT TLS connection timeout')), 10_000);
    client.once('connect', () => { clearTimeout(timer); resolve(); });
    client.once('error', error => { clearTimeout(timer); reject(error); });
  });
  return client;
}

function createSyslogTls({ host, port = 6514, ca, servername = host }) {
  return alert => new Promise((resolve, reject) => {
    const socket = tlsConnect({ host, port, ca, servername, rejectUnauthorized: true }, () => {
      const message = `<${alert.severity === 'critical' ? 131 : 132}>1 ${new Date().toISOString()} ruview office-security - - ${JSON.stringify(alert)}\n`;
      socket.end(message, resolve);
    });
    socket.setTimeout(5000, () => socket.destroy(new Error('Syslog TLS timeout')));
    socket.once('error', reject);
  });
}

export { postSignedWebhook, verifyWebhookSignature, GoogleCalendarAdapter, MicrosoftGraphAdapter, Bitrix24Adapter, GhostBookingKiller, OfficeModePolicy, publishOccupancy, dispatchAlert, createSyslogUdp, connectMqttTls, createSyslogTls };
