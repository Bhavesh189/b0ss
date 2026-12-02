/**
 * Verifies Google Identity Services ID tokens ("Sign in with Google").
 *
 * The browser gets a signed JWT from Google and sends it to POST /auth/google.
 * We never trust its contents until all of these hold:
 *   - it is RS256 and signed by one of Google's current keys (JWKS, cached),
 *   - `aud` is our GOOGLE_CLIENT_ID (a token minted for another site is useless here),
 *   - `iss` is accounts.google.com,
 *   - it has not expired (small clock-skew allowance).
 *
 * Plain node:crypto instead of google-auth-library: it is ~80 lines, has no
 * extra dependency, and lets tests point GOOGLE_JWKS_URL at a local mock.
 */
import crypto from 'node:crypto';
import { config } from '../config/env.js';
import { AppError } from './errors.js';

const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const CLOCK_SKEW_SECONDS = 60;
const DEFAULT_JWKS_TTL_MS = 60 * 60 * 1000;

let jwksCache = { keys: new Map(), expiresAt: 0 };

// 422, never 401: the frontend treats 401 as "your B0SS session is gone" and logs out.
const invalid = (why) => new AppError(422, 'google_token_invalid', `Google sign-in failed: ${why}`);

function decodePart(part) {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    throw invalid('malformed token');
  }
}

/** Google's keys rotate; honour Cache-Control max-age and refetch on an unknown kid. */
async function loadKeys({ force = false } = {}) {
  if (!force && jwksCache.expiresAt > Date.now()) return jwksCache.keys;
  let res;
  try {
    res = await fetch(config.GOOGLE_JWKS_URL, { signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new AppError(502, 'google_unreachable', 'Google could not be reached right now');
  }
  if (!res.ok) throw new AppError(502, 'google_unreachable', 'Google could not be reached right now');
  const body = await res.json();
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') || '')?.[1]);
  const keys = new Map();
  for (const jwk of body.keys || []) {
    if (jwk.kty === 'RSA' && jwk.kid) keys.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
  }
  jwksCache = { keys, expiresAt: Date.now() + (maxAge > 0 ? maxAge * 1000 : DEFAULT_JWKS_TTL_MS) };
  return keys;
}

/** Tests swap JWKS servers between cases. */
export function resetGoogleKeyCache() {
  jwksCache = { keys: new Map(), expiresAt: 0 };
}

/**
 * Returns the verified claims: { sub, email, email_verified, name, picture, ... }.
 * Throws 422 google_token_invalid for anything that doesn't check out.
 */
export async function verifyGoogleIdToken(credential) {
  const parts = String(credential || '').split('.');
  if (parts.length !== 3) throw invalid('malformed token');
  const [rawHeader, rawPayload, rawSignature] = parts;
  const header = decodePart(rawHeader);
  if (header.alg !== 'RS256' || !header.kid) throw invalid('unexpected signing algorithm');

  let keys = await loadKeys();
  if (!keys.has(header.kid)) keys = await loadKeys({ force: true });
  const key = keys.get(header.kid);
  if (!key) throw invalid('unknown signing key');

  const signedData = Buffer.from(`${rawHeader}.${rawPayload}`);
  const signature = Buffer.from(rawSignature, 'base64url');
  if (!crypto.verify('RSA-SHA256', signedData, key, signature)) throw invalid('bad signature');

  const claims = decodePart(rawPayload);
  const now = Math.floor(Date.now() / 1000);
  if (claims.aud !== config.GOOGLE_CLIENT_ID) throw invalid('token was issued for a different app');
  if (!ISSUERS.has(claims.iss)) throw invalid('unexpected issuer');
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SECONDS < now) throw invalid('token expired');
  if (typeof claims.iat === 'number' && claims.iat - CLOCK_SKEW_SECONDS > now) throw invalid('token issued in the future');
  if (!claims.sub) throw invalid('missing subject');
  return claims;
}
