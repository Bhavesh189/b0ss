/**
 * Small crypto helpers: authenticated encryption for stored secrets, random ids
 * and HMAC-signed URLs.
 */
import crypto from 'node:crypto';
import { config } from '../config/env.js';

// ---------------------------------------------------------------------------
// Encryption at rest (AES-256-GCM)
// ---------------------------------------------------------------------------

/**
 * Parses ENCRYPTION_KEY into { version -> 32-byte key }.
 * Accepts a single key ("<base64|hex>") or a rotation list ("1:<key>,2:<key>").
 */
function parseKeys(raw) {
  const keys = new Map();
  if (!raw) return keys;
  for (const part of raw.split(',')) {
    const [maybeVersion, maybeKey] = part.includes(':') ? part.split(':') : ['1', part];
    const text = maybeKey.trim();
    const buf = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, 'hex') : Buffer.from(text, 'base64');
    if (buf.length !== 32) throw new Error('ENCRYPTION_KEY entries must decode to 32 bytes');
    keys.set(Number(maybeVersion), buf);
  }
  return keys;
}

let keyring = null;
function getKeyring() {
  if (keyring) return keyring;
  keyring = parseKeys(config.ENCRYPTION_KEY);
  if (keyring.size === 0) {
    if (config.isProd) throw new Error('ENCRYPTION_KEY is required');
    // Dev/test only: an ephemeral key. Secrets saved with it are unreadable after a restart.
    keyring.set(1, crypto.randomBytes(32));
  }
  return keyring;
}

/** Encrypts any JSON-serialisable value. Returns the fields stored in Mongo. */
export function encryptJson(value) {
  const ring = getKeyring();
  const keyVersion = Math.max(...ring.keys());
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ring.get(keyVersion), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return {
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    keyVersion,
  };
}

export function decryptJson({ ciphertext, iv, tag, keyVersion }) {
  const key = getKeyring().get(keyVersion);
  if (!key) throw new Error(`No decryption key for version ${keyVersion}`);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  const plain = Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

/** "••••7f3a" style hint so users can tell keys apart without seeing them. */
export function maskSecret(secret) {
  const s = String(secret ?? '');
  return s.length <= 4 ? '••••' : `••••${s.slice(-4)}`;
}

// ---------------------------------------------------------------------------
// Ids and tokens
// ---------------------------------------------------------------------------

/** Prefixed, URL-safe random id, e.g. id('chat') -> "chat_q2c8…". */
export function id(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString('base64url')}`;
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function timingSafeEqualStr(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

// ---------------------------------------------------------------------------
// Signed URLs (short-lived downloads without a bearer header)
// ---------------------------------------------------------------------------

let signingSecret = null;
function getSigningSecret() {
  if (!signingSecret) signingSecret = config.URL_SIGNING_SECRET || crypto.randomBytes(32).toString('hex');
  return signingSecret;
}

export function signPayload(payload) {
  return crypto.createHmac('sha256', getSigningSecret()).update(payload).digest('base64url');
}

/** Builds `${path}?exp=…&sig=…`; the signature covers path + expiry. */
export function signedUrl(path, ttlSeconds = 600) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = signPayload(`${path}|${exp}`);
  return `${config.PUBLIC_API_URL.replace(/\/$/, '')}${path}?exp=${exp}&sig=${sig}`;
}

export function verifySignedPath(path, exp, sig) {
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum < Date.now() / 1000) return false;
  return timingSafeEqualStr(signPayload(`${path}|${expNum}`), sig ?? '');
}
