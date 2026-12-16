import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createAuthHandler } from './authz.mjs';

const secret = 'local-test-secret-that-is-long-enough-123';
const backend = 'internal-backend-token-secret-long-enough';
function token(role) {
  const enc = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = enc({ alg: 'HS256', typ: 'JWT' });
  const body = enc({ iss: 'ruview-local', aud: 'ruview', exp: Math.floor(Date.now() / 1000) + 60, role });
  const input = `${head}.${body}`;
  return `${input}.${createHmac('sha256', secret).update(input).digest('base64url')}`;
}

test('HTTP auth boundary denies cross-role calls and ignores caller role headers', async () => {
  const handler = createAuthHandler({ localSecret: secret, backendToken: backend });
  async function request(uri, extra = {}) {
    const headers = { authorization: `Bearer ${token('Viewer')}`, 'x-original-method': 'GET', 'x-original-uri': uri, ...extra };
    let status;
    const responseHeaders = {};
    const response = { writeHead(code, values = {}) { status = code; Object.assign(responseHeaders, values); return this; }, end() {} };
    await handler({ method: 'GET', headers }, response);
    return { status, headers: responseHeaders };
  }
  const viewer = await request('/api/v1/nodes', { 'x-verified-role': 'Admin' });
  assert.equal(viewer.status, 403);
  const allowed = await request('/api/v1/zones/rooms');
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers['X-Verified-Role'], 'Viewer');
  assert.equal(allowed.headers['X-Backend-Authorization'], `Bearer ${backend}`);
  let staticStatus;
  await handler({ method: 'GET', headers: { 'x-original-method': 'GET', 'x-original-uri': '/enterprise-dashboard.html' } }, { writeHead(code) { staticStatus = code; return this; }, end() {} });
  assert.equal(staticStatus, 204);
});
