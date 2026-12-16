import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { requiredRole, roleAllows, verifyLocalJwt } from './authz.mjs';

const SECRET = 'local-test-signing-secret-that-is-long-enough';

function localToken(role, extra = {}) {
  const enc = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = enc({ alg: 'HS256', typ: 'JWT' });
  const claims = enc({ iss: 'ruview-local', aud: 'ruview', sub: 'test-user', role, iat: 1, exp: Math.floor(Date.now() / 1000) + 60, ...extra });
  const input = `${header}.${claims}`;
  return `${input}.${createHmac('sha256', SECRET).update(input).digest('base64url')}`;
}

test('Viewer is restricted to room status reads', () => {
  assert.equal(requiredRole('GET', '/api/v1/zones/rooms'), 'Viewer');
  assert.equal(roleAllows('Viewer', 'Viewer', 'GET', '/api/v1/zones/rooms'), true);
  assert.equal(roleAllows('Viewer', 'FacilityManager', 'GET', '/api/v1/zones'), false);
  assert.equal(roleAllows('Viewer', 'Viewer', 'POST', '/api/v1/zones/rooms'), false);
});

test('FacilityManager and Security have separate route families', () => {
  assert.equal(requiredRole('GET', '/api/v1/zones'), 'FacilityManager');
  assert.equal(requiredRole('GET', '/api/v1/security/alerts'), 'Security');
  assert.equal(roleAllows('FacilityManager', 'Security', 'GET', '/api/v1/security/alerts'), false);
  assert.equal(roleAllows('Security', 'FacilityManager', 'GET', '/api/v1/zones'), false);
});

test('Admin is explicitly allowed to manage and calibrate', () => {
  for (const path of ['/api/v1/nodes', '/api/v1/calibration/start', '/api/v1/recording/start']) {
    assert.equal(requiredRole('POST', path), 'Admin');
    assert.equal(roleAllows('Admin', 'Admin', 'POST', path), true);
  }
});

test('public static assets stay available while unknown API paths fail closed', () => {
  assert.equal(requiredRole('GET', '/enterprise-dashboard.html'), null);
  assert.equal(requiredRole('GET', '/metrics'), 'Admin');
  assert.equal(requiredRole('GET', '/api/v1/unclassified'), 'Admin');
});

test('non-read operations require Admin even on viewer-facing route families', () => {
  assert.equal(requiredRole('POST', '/api/v1/zones'), 'Admin');
  assert.equal(requiredRole('DELETE', '/api/v1/security/alerts'), 'Admin');
  assert.equal(requiredRole('GET', '/api/v1/security/alerts'), 'Security');
});

test('local JWT verifies signature, issuer, audience, expiry and role', () => {
  assert.equal(verifyLocalJwt(localToken('Viewer'), SECRET).role, 'Viewer');
  assert.throws(() => verifyLocalJwt(localToken('Admin'), 'different-secret-that-is-also-long'), /signature/);
  assert.throws(() => verifyLocalJwt(localToken('Admin', { exp: 1 }), SECRET), /expired/);
  assert.throws(() => verifyLocalJwt(localToken('Admin', { role: ['Viewer', 'Admin'] }), SECRET), /exactly one/);
});
