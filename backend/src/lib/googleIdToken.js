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
 *
 * The endpoint is unauthenticated, so the JWKS fetch itself is bounded:
 * concurrent logins share one in-flight fetch (single-flight), an unknown
 * `kid` can force at most one refetch per cooldown window (otherwise every
 * forged token with a random kid would make us hammer Google and burn the
 * 1 GB VM on outbound fetches), the body is read with a hard size cap, the
 * honoured Cache-Control max-age is capped, and a malformed/empty refresh
 * never evicts keys that were already working.
 */
import crypto from 'node:crypto';
import { config } from '../config/env.js';
import { AppError } from './errors.js';

const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const CLOCK_SKEW_SECONDS = 60;
const DEFAULT_JWKS_TTL_MS = 60 * 60 * 1000;
const MAX_JWKS_TTL_MS = 24 * 60 * 60 * 1000; // a huge max-age must not pin stale keys for weeks
const MAX_JWKS_BYTES = 256 * 1024; // Google's real JWKS is a few KB
const MAX_JWKS_KEYS = 32;
const UNKNOWN_KID_REFETCH_COOLDOWN_MS = 60 * 1000;
const MAX_TOKEN_CHARS = 16 * 1024; // real Google ID tokens are ~1-2 KB
const MAX_KID_CHARS = 128;

let jwksCache = { keys: new Map(), expiresAt: 0 };
let inflightLoad = null; // single-flight: one JWKS fetch at a time, shared by all callers
let lastFetchAt = 0; // start of the last fetch attempt, for the unknown-kid cooldown
let cacheGeneration = 0; // bumped on reset so a stale in-flight fetch cannot repopulate

// 422, never 401: the frontend treats 401 as "your B0SS session is gone" and logs out.
const invalid = (why) => new AppError(422, 'google_token_invalid', `Google sign-in failed: ${why}`);
const unreachable = () => new AppError(502, 'google_unreachable', 'Google could not be reached right now');

function decodePart(part) {
  let value;
  try {
    value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    throw invalid('malformed token');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('malformed token');
  return value;
}

/** Read a response body with a hard cap; a chunked endless body is cut, not buffered. */
async function readBoundedJson(res) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_JWKS_BYTES) throw unreachable();
  if (!res.body) throw unreachable();
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > MAX_JWKS_BYTES) {
      await res.body.cancel().catch(() => {});
      throw unreachable();
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw unreachable();
  }
}

async function fetchKeys(generation) {
  lastFetchAt = Date.now();
  let res;
  try {
    res = await fetch(config.GOOGLE_JWKS_URL, { signal: AbortSignal.timeout(10_000) });
  } catch {
    throw unreachable();
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw unreachable();
  }
  let body;
  try {
    body = await readBoundedJson(res);
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw unreachable(); // timeout/abort mid-body, stream drop, ...
  }
  const keys = new Map();
  for (const jwk of Array.isArray(body?.keys) ? body.keys.slice(0, MAX_JWKS_KEYS) : []) {
    if (!jwk || jwk.kty !== 'RSA' || typeof jwk.kid !== 'string' || !jwk.kid || jwk.kid.length > MAX_KID_CHARS) continue;
    if (typeof jwk.n !== 'string' || !jwk.n || jwk.n.length > 4096 || typeof jwk.e !== 'string' || !jwk.e || jwk.e.length > 64) continue;
    try {
      keys.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
    } catch {
      // One malformed key must not take down sign-in for the valid ones.
    }
  }
  if (keys.size === 0) throw unreachable();
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') || '')?.[1]);
  const ttlMs = maxAge > 0 ? Math.min(maxAge * 1000, MAX_JWKS_TTL_MS) : DEFAULT_JWKS_TTL_MS;
  // A reset (tests swapping servers) during the fetch wins over this result.
  if (generation === cacheGeneration) jwksCache = { keys, expiresAt: Date.now() + ttlMs };
  return keys;
}

/** Google's keys rotate; honour Cache-Control max-age and refetch on an unknown kid. */
async function loadKeys({ force = false } = {}) {
  if (!force && jwksCache.expiresAt > Date.now() && jwksCache.keys.size > 0) return jwksCache.keys;
  if (inflightLoad) return inflightLoad;
  const generation = cacheGeneration;
  inflightLoad = fetchKeys(generation).finally(() => {
    if (generation === cacheGeneration) inflightLoad = null;
  });
  return inflightLoad;
}

/** Tests swap JWKS servers between cases. */
export function resetGoogleKeyCache() {
  cacheGeneration += 1;
  jwksCache = { keys: new Map(), expiresAt: 0 };
  inflightLoad = null;
  lastFetchAt = 0;
}

/**
 * Returns the verified claims: { sub, email, email_verified, name, picture, ... }.
 * Throws 422 google_token_invalid for anything that doesn't check out.
 */
export async function verifyGoogleIdToken(credential) {
  if (typeof credential !== 'string' || !credential || credential.length > MAX_TOKEN_CHARS) throw invalid('malformed token');
  const parts = credential.split('.');
  if (parts.length !== 3) throw invalid('malformed token');
  const [rawHeader, rawPayload, rawSignature] = parts;
  const header = decodePart(rawHeader);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid || header.kid.length > MAX_KID_CHARS) {
    throw invalid('unexpected signing algorithm');
  }

  let keys = await loadKeys();
  if (!keys.has(header.kid) && Date.now() - lastFetchAt >= UNKNOWN_KID_REFETCH_COOLDOWN_MS) {
    // Possibly a key rotation since our cache was filled — one refetch, then
    // the cooldown stops forged random-kid tokens from forcing more.
    try {
      keys = await loadKeys({ force: true });
    } catch {
      // Keep the working cached keys; the unknown kid is refused below.
      keys = jwksCache.keys;
    }
  }
  const key = keys.get(header.kid);
  if (!key) throw invalid('unknown signing key');

  const signedData = Buffer.from(`${rawHeader}.${rawPayload}`);
  const signature = Buffer.from(rawSignature, 'base64url');
  if (signature.length < 128 || signature.length > 1024) throw invalid('bad signature');
  if (!crypto.verify('RSA-SHA256', signedData, key, signature)) throw invalid('bad signature');

  const claims = decodePart(rawPayload);
  const now = Math.floor(Date.now() / 1000);
  if (claims.aud !== config.GOOGLE_CLIENT_ID) throw invalid('token was issued for a different app');
  if (!ISSUERS.has(claims.iss)) throw invalid('unexpected issuer');
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp + CLOCK_SKEW_SECONDS < now) throw invalid('token expired');
  if (typeof claims.iat === 'number' && claims.iat - CLOCK_SKEW_SECONDS > now) throw invalid('token issued in the future');
  if (typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255) throw invalid('missing subject');
  return claims;
}
