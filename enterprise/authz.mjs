import { createHmac, createPublicKey, timingSafeEqual, verify as verifySignature } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const ROLES = new Set(['Admin', 'FacilityManager', 'Security', 'Viewer']);
const MAX_TOKEN_BYTES = 16 * 1024;
const CLOCK_SKEW_SECONDS = 30;

function decodeSegment(segment) {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw new Error('malformed token');
  return Buffer.from(segment, 'base64url');
}

function parseToken(token) {
  if (typeof token !== 'string' || Buffer.byteLength(token) > MAX_TOKEN_BYTES) throw new Error('invalid token size');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('malformed token');
  const header = JSON.parse(decodeSegment(parts[0]).toString('utf8'));
  const claims = JSON.parse(decodeSegment(parts[1]).toString('utf8'));
  if (!header || typeof header !== 'object' || !claims || typeof claims !== 'object') throw new Error('malformed token');
  return { parts, header, claims, signingInput: `${parts[0]}.${parts[1]}`, signature: decodeSegment(parts[2]) };
}

function claimRoles(claims) {
  const values = [claims.role, claims.roles, claims.groups].flatMap(value => Array.isArray(value) ? value : [value]);
  return new Set(values.filter(value => typeof value === 'string').map(value => value.split('/').filter(Boolean).at(-1)).filter(value => ROLES.has(value)));
}

function requiredRole(method, path) {
  if (['/oauth/start', '/oauth/callback', '/oauth/logout', '/oauth/status', '/healthz', '/health/ready'].includes(path)) return null;
  if (path === '/api/v1/zones/rooms' && ['GET', 'HEAD'].includes(method)) return 'Viewer';
  if (path === '/api/v1/security' || path.startsWith('/api/v1/security/')) return ['GET', 'HEAD'].includes(method) ? 'Security' : 'Admin';
  if ((path === '/api/v1/zones' || path === '/api/v1/stream/status' || path.startsWith('/api/v1/analytics/')) && ['GET', 'HEAD'].includes(method)) return 'FacilityManager';
  if (path.startsWith('/api/')) return 'Admin';
  if (path === '/metrics') return 'Admin';
  return null;
}

function roleAllows(role, required, method, path) {
  if (!required) return true;
  if (role === 'Admin') return true;
  if (role === 'Viewer') return required === 'Viewer' && ['GET', 'HEAD'].includes(method) && path === '/api/v1/zones/rooms';
  if (role === 'FacilityManager') return required === 'FacilityManager' || (required === 'Viewer' && ['GET', 'HEAD'].includes(method));
  if (role === 'Security') return required === 'Security' || (required === 'Viewer' && ['GET', 'HEAD'].includes(method));
  return false;
}

function validateCommonClaims(claims, { issuer, audience, nowSeconds = Math.floor(Date.now() / 1000) }) {
  if (typeof claims.exp !== 'number' || claims.exp <= nowSeconds - CLOCK_SKEW_SECONDS) throw new Error('expired token');
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf > nowSeconds + CLOCK_SKEW_SECONDS)) throw new Error('token not active');
  if (issuer && claims.iss !== issuer) throw new Error('issuer mismatch');
  if (audience && !(claims.aud === audience || (Array.isArray(claims.aud) && claims.aud.includes(audience)))) throw new Error('audience mismatch');
  const roles = claimRoles(claims);
  if (roles.size !== 1) throw new Error('token must grant exactly one configured role');
  return [...roles][0];
}

function verifyLocalJwt(token, secret, options = {}) {
  if (!secret || Buffer.byteLength(secret) < 32) throw new Error('local JWT secret must be at least 32 bytes');
  const parsed = parseToken(token);
  if (parsed.header.alg !== 'HS256' || parsed.header.typ !== 'JWT') throw new Error('unsupported local JWT algorithm');
  const expected = createHmac('sha256', secret).update(parsed.signingInput).digest();
  if (expected.length !== parsed.signature.length || !timingSafeEqual(expected, parsed.signature)) throw new Error('invalid signature');
  const role = validateCommonClaims(parsed.claims, { issuer: options.issuer ?? 'ruview-local', audience: options.audience ?? 'ruview' });
  return { role, claims: parsed.claims };
}

function verifyOidcJwt(token, jwks, options) {
  const parsed = parseToken(token);
  if (parsed.header.alg !== 'RS256' || typeof parsed.header.kid !== 'string') throw new Error('unsupported OIDC token algorithm');
  const jwk = jwks.keys.find(key => key.kid === parsed.header.kid && key.kty === 'RSA' && (!key.use || key.use === 'sig'));
  if (!jwk) throw new Error('unknown OIDC signing key');
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  if (!verifySignature('RSA-SHA256', Buffer.from(parsed.signingInput), key, parsed.signature)) throw new Error('invalid OIDC signature');
  const role = validateCommonClaims(parsed.claims, options);
  return { role, claims: parsed.claims };
}

function createAuthHandler({ localSecret, backendToken, oidc = null }) {
  if (typeof backendToken !== 'string' || Buffer.byteLength(backendToken) < 32) throw new Error('backend token must be at least 32 bytes');
  return async (request, response) => {
    if (request.method !== 'POST' && request.method !== 'GET') {
      response.writeHead(405).end();
      return;
    }
    try {
      const method = String(request.headers['x-original-method'] || 'GET').toUpperCase();
      const path = String(request.headers['x-original-uri'] || '/').split('?')[0];
      if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) throw new Error('invalid request path');
      const required = requiredRole(method, path);
      if (required === null && ['GET', 'HEAD'].includes(method)) {
        response.writeHead(204, { 'X-Verified-Role': 'Anonymous', 'X-Backend-Authorization': `Bearer ${backendToken}` }).end();
        return;
      }
      const bearer = request.headers.authorization;
      const token = typeof bearer === 'string' && /^Bearer\s+\S+$/i.test(bearer) ? bearer.replace(/^Bearer\s+/i, '') : null;
      if (!token) { response.writeHead(401).end(); return; }
      const local = localSecret ? (() => { try { return verifyLocalJwt(token, localSecret); } catch { return null; } })() : null;
      const verified = local ?? (oidc ? verifyOidcJwt(token, oidc.jwks, oidc.options) : null);
      if (!verified || !roleAllows(verified.role, required, method, path)) {
        response.writeHead(403).end();
        return;
      }
      response.writeHead(204, {
        'X-Verified-Role': verified.role,
        'X-Backend-Authorization': `Bearer ${backendToken}`,
      }).end();
    } catch {
      response.writeHead(401).end();
    }
  };
}

async function loadOidcConfig(env = process.env, fetchImpl = fetch) {
  if (!env.RUVIEW_OIDC_ISSUER || !env.RUVIEW_OIDC_JWKS_URL || !env.RUVIEW_OIDC_AUDIENCE) return null;
  const response = await fetchImpl(env.RUVIEW_OIDC_JWKS_URL, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`JWKS fetch failed with HTTP ${response.status}`);
  const jwks = await response.json();
  if (!Array.isArray(jwks.keys) || jwks.keys.length > 32) throw new Error('invalid JWKS document');
  return { jwks, options: { issuer: env.RUVIEW_OIDC_ISSUER, audience: env.RUVIEW_OIDC_AUDIENCE } };
}

export { ROLES, requiredRole, roleAllows, verifyLocalJwt, verifyOidcJwt, validateCommonClaims, createAuthHandler, loadOidcConfig };

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const oidc = await loadOidcConfig();
  const handler = createAuthHandler({
    localSecret: process.env.RUVIEW_LOCAL_JWT_SECRET,
    backendToken: process.env.RUVIEW_API_TOKEN,
    oidc,
  });
  const port = Number(process.env.AUTHZ_PORT || 8081);
  createServer(handler).listen(port, '0.0.0.0', () => process.stdout.write(`authz listening on ${port}\n`));
}
