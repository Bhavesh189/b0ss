/**
 * Per-actor session cookie jars (unauth / A / B) for hunt differential
 * and authz testing.
 *
 * Why: login flows rotate session cookies (Set-Cookie on the login
 * response, CSRF cookies before it). Without jars, every differential
 * replay depended on the model re-pasting a Cookie header — stale after
 * rotation, and one shared header away from A/B cross-contamination.
 * Each actor now has its OWN jar, captured only from scope-checked
 * in-scope responses and replayed under RFC 6265 domain/path/secure/
 * expiry rules.
 *
 * Safety invariants:
 *  - Jars are structurally separate per actor; no code path copies a
 *    cookie between jars. The unauth jar additionally refuses
 *    auth-named cookies AND any cookie whose value matches an A/B auth
 *    cookie (innocuous name, same session value), so "unauth" can never
 *    silently become authenticated.
 *  - Cookie VALUES are credentials: at rest they exist only inside an
 *    AES-256-GCM sealed blob (lib/crypto encryptJson) in graph.authz.
 *    jars. Plaintext metadata is names/domains/counts/epoch only.
 *    Summaries, logs, evidence and tool results carry names, never
 *    values (evidence/log redaction masks Cookie/Set-Cookie as well).
 *  - Credential epoch: a jar is bound to the actor's credentialEpoch
 *    (authzMatrix). A vaultRef change (re-login with new credentials)
 *    bumps the epoch and the jar is cleared before its next use;
 *    freshSession clears explicitly for a same-credential re-login.
 *  - Capture is scope-checked by construction: callers feed Set-Cookie
 *    only from hops that already passed assertScope (brakes
 *    onHopResponse), and replay goes through the same scope-checked
 *    fetch, so a jar cookie is never sent out of scope.
 *  - Session cookies and long-lived cookies are capped at 72h in the
 *    jar (the authz staleness window): a jar never resurrects a
 *    session older than the cells it would validate.
 *
 * This module is pure over a graph.authz-shaped object (no huntGraph
 * import, so authzMatrix can read jar summaries without a cycle).
 * Callers persist through withHuntGraph.
 */
import crypto from 'node:crypto';
import { encryptJson, decryptJson } from '../lib/crypto.js';

export const JAR_ACTORS = ['unauth', 'A', 'B'];
export const JAR_CAPS = Object.freeze({
  cookiesPerJar: 100,
  nameChars: 128,
  valueChars: 4096,
  maxAgeMs: 72 * 60 * 60 * 1000,
});

/** Cookie names that carry authentication — never allowed in unauth. */
export const AUTH_COOKIE_NAME_RE = /(session|auth|token|jwt|login|remember|refresh|sso|sid)/i;

/** Auth-carrying cookie name? CSRF/XSRF cookies are not authentication
 * (an anonymous CSRF cookie is required to even attempt a login POST),
 * so they are exempt unless the name also says session/auth. */
export function isAuthCookieName(name) {
  const n = String(name ?? '');
  if (/(csrf|xsrf)/i.test(n) && !/(session|auth)/i.test(n)) return false;
  return AUTH_COOKIE_NAME_RE.test(n);
}

// Domain attributes naming a public suffix would let one tenant plant
// cookies for every sibling tenant. Short deny-list of common suffixes
// (full PSL is out of scope; single-label domains are always refused).
const PUBLIC_SUFFIXES = new Set([
  'com', 'net', 'org', 'io', 'co', 'me', 'app', 'dev', 'xyz', 'info', 'biz',
  'co.uk', 'org.uk', 'me.uk', 'com.au', 'net.au', 'org.au', 'co.in', 'com.in',
  'com.br', 'co.jp', 'co.kr', 'co.nz', 'co.za', 'com.mx', 'com.sg', 'com.hk',
  'github.io', 'herokuapp.com', 'netlify.app', 'vercel.app', 'appspot.com',
  's3.amazonaws.com', 'azurewebsites.net', 'cloudfront.net', 'firebaseapp.com',
  'web.app', 'pages.dev', 'workers.dev', 'onrender.com', 'railway.app',
]);

const isLocalhost = (host) => host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1';

function fingerprint(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

/** RFC 6265 domain-match: identical, or host is a subdomain of domain. */
export function domainMatches(host, domain) {
  const h = String(host ?? '').toLowerCase().replace(/\.$/, '');
  const d = String(domain ?? '').toLowerCase().replace(/^\./, '').replace(/\.$/, '');
  if (!h || !d) return false;
  if (h === d) return true;
  // IP hosts never suffix-match (a Domain attr on an IP is host-only).
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) return false;
  return h.endsWith(`.${d}`);
}

/** RFC 6265 path-match. */
export function pathMatches(requestPath, cookiePath) {
  const req = requestPath || '/';
  const cookie = cookiePath || '/';
  if (req === cookie) return true;
  if (!req.startsWith(cookie)) return false;
  return cookie.endsWith('/') || req[cookie.length] === '/';
}

/** RFC 6265 default-path of a request URI path. */
export function defaultPath(requestPath) {
  const p = String(requestPath ?? '');
  if (!p.startsWith('/')) return '/';
  const lastSlash = p.lastIndexOf('/');
  if (lastSlash <= 0) return '/';
  return p.slice(0, lastSlash);
}

/**
 * Split a combined Set-Cookie header into individual cookie strings.
 * Node joins multiple Set-Cookie headers with ", " (scope.js), and an
 * Expires attribute itself contains a comma — split only where a new
 * `name=` pair begins after the comma.
 */
export function splitSetCookieHeader(value) {
  if (Array.isArray(value)) return value.flatMap((v) => splitSetCookieHeader(v));
  if (value == null) return [];
  const text = String(value);
  if (!text.trim()) return [];
  return text.split(/,(?=\s*[^;,=\s]+=[^;]*(?:;|$))/).map((s) => s.trim()).filter(Boolean);
}

/** Set-Cookie strings from a response header map (any casing / Headers). */
export function setCookieStrings(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === 'function') {
    try { return headers.getSetCookie(); } catch { /* fall through */ }
  }
  if (typeof headers.get === 'function') return splitSetCookieHeader(headers.get('set-cookie'));
  const key = Object.keys(headers).find((k) => k.toLowerCase() === 'set-cookie');
  return key ? splitSetCookieHeader(headers[key]) : [];
}

/**
 * Parse one Set-Cookie string in the context of its request URL.
 * Returns { cookie } or { refused: reason, name } — reasons are stable
 * codes, never echoing the value.
 */
export function parseSetCookie(raw, requestUrl, { now = Date.now() } = {}) {
  let url;
  try { url = new URL(requestUrl); } catch { return { refused: 'bad-url', name: null }; }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const parts = String(raw ?? '').split(';');
  const first = (parts.shift() ?? '').trim();
  const eq = first.indexOf('=');
  if (eq <= 0) return { refused: 'malformed', name: null };
  const name = first.slice(0, eq).trim();
  let value = first.slice(eq + 1).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  if (!name || name.length > JAR_CAPS.nameChars || /[\s\x00-\x1f\x7f()<>@,;:\\"/[\]?={}]/.test(name)) {
    return { refused: 'bad-name', name: null };
  }
  if (value.length > JAR_CAPS.valueChars || /[\x00-\x1f\x7f;]/.test(value)) {
    return { refused: 'bad-value', name };
  }
  const attrs = {};
  for (const part of parts) {
    const i = part.indexOf('=');
    const k = (i === -1 ? part : part.slice(0, i)).trim().toLowerCase();
    const v = i === -1 ? '' : part.slice(i + 1).trim();
    if (k && !(k in attrs)) attrs[k] = v;
  }
  const secure = 'secure' in attrs;
  const httpOnly = 'httponly' in attrs;

  // Prefix rules (RFC 6265bis): __Host- = Secure + Path=/ + no Domain;
  // __Secure- = Secure. A violating cookie is a planting attempt.
  if (/^__host-/i.test(name) && (!secure || attrs.path !== '/' || attrs.domain)) {
    return { refused: 'host-prefix', name };
  }
  if (/^__secure-/i.test(name) && !secure) return { refused: 'secure-prefix', name };
  // A Secure cookie planted over plain http (non-localhost) would let a
  // network attacker fixate the https session.
  if (secure && url.protocol !== 'https:' && !isLocalhost(host)) {
    return { refused: 'secure-over-http', name };
  }

  let domain = host;
  let hostOnly = true;
  if (attrs.domain) {
    let attrDomain = attrs.domain.replace(/^\./, '').toLowerCase().replace(/\.$/, '');
    try { attrDomain = new URL(`https://${attrDomain}`).hostname.toLowerCase(); } catch { return { refused: 'bad-domain', name }; }
    if (!domainMatches(host, attrDomain)) return { refused: 'domain-mismatch', name };
    if (!attrDomain.includes('.') && !isLocalhost(attrDomain)) return { refused: 'public-suffix', name };
    if (PUBLIC_SUFFIXES.has(attrDomain)) return { refused: 'public-suffix', name };
    domain = attrDomain;
    hostOnly = false;
  }

  const path = attrs.path && attrs.path.startsWith('/') ? attrs.path.slice(0, 512) : defaultPath(url.pathname);

  // Expiry: Max-Age wins over Expires; <=0 (or past) deletes. Everything
  // is capped at the 72h jar window, session cookies included.
  let expiresAt = now + JAR_CAPS.maxAgeMs;
  let deletion = false;
  if (attrs['max-age'] != null && /^-?\d+$/.test(attrs['max-age'])) {
    const seconds = Number(attrs['max-age']);
    if (seconds <= 0) deletion = true;
    else expiresAt = Math.min(now + seconds * 1000, now + JAR_CAPS.maxAgeMs);
  } else if (attrs.expires) {
    const parsed = Date.parse(attrs.expires);
    if (Number.isFinite(parsed)) {
      if (parsed <= now) deletion = true;
      else expiresAt = Math.min(parsed, now + JAR_CAPS.maxAgeMs);
    }
  }

  return {
    cookie: {
      name, value, domain, hostOnly, path, secure, httpOnly,
      expiresAt, deletion, capturedAt: now, source: 'set-cookie',
    },
  };
}

/** Parse a Cookie request header into name/value pairs (seeding only). */
export function parseCookieHeader(header) {
  const pairs = [];
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    let value = part.slice(i + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (!name || name.length > JAR_CAPS.nameChars || value.length > JAR_CAPS.valueChars) continue;
    if (/[\s\x00-\x1f\x7f()<>@,;:\\"/[\]?={}]/.test(name) || /[\x00-\x1f\x7f;]/.test(value)) continue;
    pairs.push({ name, value });
  }
  return pairs;
}

const cookieKey = (c) => `${c.name}|${c.domain}|${c.path}`;

/**
 * One actor's jar. Values live only in memory here (and sealed at rest);
 * every outward view is names/domains/counts.
 */
export class CookieJar {
  constructor(actor, { epoch = 1 } = {}) {
    if (!JAR_ACTORS.includes(actor)) throw new Error(`Unknown jar actor: ${actor}`);
    this.actor = actor;
    this.epoch = epoch;
    this.cookies = new Map(); // key -> cookie (+ seq for send ordering)
    this.seq = 0;
    this.corrupted = false;
  }

  prune(now = Date.now()) {
    for (const [key, cookie] of this.cookies) {
      if (cookie.expiresAt <= now) this.cookies.delete(key);
    }
  }

  clear() {
    this.cookies.clear();
  }

  /** Bind to a credential epoch; a changed epoch clears the jar. */
  syncEpoch(epoch) {
    const next = Number(epoch) || 1;
    if (next !== this.epoch) {
      this.clear();
      this.epoch = next;
      return true;
    }
    return false;
  }

  #admit(cookie) {
    if (this.actor === 'unauth' && isAuthCookieName(cookie.name)) {
      return { stored: false, reason: 'unauth-auth-cookie' };
    }
    const key = cookieKey(cookie);
    if (cookie.deletion) {
      this.cookies.delete(key);
      return { stored: false, deleted: true };
    }
    const existing = this.cookies.get(key);
    if (!existing && this.cookies.size >= JAR_CAPS.cookiesPerJar) {
      // Evict the soonest-expiring cookie rather than refusing rotation
      // of a live session cookie.
      const evict = [...this.cookies.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt)[0];
      if (evict) this.cookies.delete(evict[0]);
    }
    this.cookies.set(key, { ...cookie, seq: existing?.seq ?? (this.seq += 1) });
    return { stored: true };
  }

  /**
   * Capture Set-Cookie from ONE scope-checked response. `scopeOk` must
   * be true — capture without a scope check is refused in code, so a
   * redirect hop out of scope can never plant cookies.
   * `forbiddenFingerprints`: value hashes this jar must never hold
   * (unauth vs A/B auth values).
   */
  capture(requestUrl, headers, { now = Date.now(), scopeOk = false, forbiddenFingerprints = null } = {}) {
    const stored = [];
    const deleted = [];
    const refused = [];
    if (!scopeOk) {
      return { stored, deleted, refused: setCookieStrings(headers).map(() => ({ name: null, reason: 'not-scope-checked' })) };
    }
    for (const raw of splitSetCookieHeader(setCookieStrings(headers))) {
      const { cookie, refused: reason, name } = parseSetCookie(raw, requestUrl, { now });
      if (!cookie) { refused.push({ name: name ?? null, reason }); continue; }
      if (this.actor === 'unauth' && isAuthCookieName(cookie.name) && !cookie.deletion) {
        refused.push({ name: cookie.name, reason: 'unauth-auth-cookie' });
        continue;
      }
      if (forbiddenFingerprints?.has(fingerprint(cookie.value)) && !cookie.deletion) {
        refused.push({ name: cookie.name, reason: 'matches-auth-session-value' });
        continue;
      }
      const out = this.#admit(cookie);
      if (out.stored) stored.push(cookie.name);
      else if (out.deleted) deleted.push(cookie.name);
      else refused.push({ name: cookie.name, reason: out.reason });
    }
    this.prune(now);
    return { stored, deleted, refused };
  }

  /**
   * Seed from an explicitly supplied Cookie header (the actor's own
   * login cookie, pasted once). Host-only, path=/, Secure when the
   * target is https. An existing applicable jar cookie wins — the jar
   * holds the server-rotated value, the pasted header is stale; use
   * freshSession (clear + reseed) for a re-login.
   */
  seedFromCookieHeader(requestUrl, header, { now = Date.now() } = {}) {
    const seeded = [];
    const skipped = [];
    if (this.actor === 'unauth') return { seeded, skipped: parseCookieHeader(header).map((p) => p.name) };
    let url;
    try { url = new URL(requestUrl); } catch { return { seeded, skipped }; }
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    this.prune(now);
    for (const { name, value } of parseCookieHeader(header)) {
      const applicable = this.cookiesFor(requestUrl, { now }).some((c) => c.name === name);
      if (applicable) { skipped.push(name); continue; }
      const out = this.#admit({
        name, value, domain: host, hostOnly: true, path: '/',
        secure: url.protocol === 'https:', httpOnly: false,
        expiresAt: now + JAR_CAPS.maxAgeMs, deletion: false,
        capturedAt: now, source: 'explicit',
      });
      if (out.stored) seeded.push(name);
      else skipped.push(name);
    }
    return { seeded, skipped };
  }

  /** Cookies that may be sent to `requestUrl` (domain/path/secure/expiry). */
  cookiesFor(requestUrl, { now = Date.now() } = {}) {
    let url;
    try { url = new URL(requestUrl); } catch { return []; }
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    this.prune(now);
    return [...this.cookies.values()]
      .filter((c) => (c.hostOnly ? host === c.domain : domainMatches(host, c.domain)))
      .filter((c) => pathMatches(url.pathname || '/', c.path))
      .filter((c) => !c.secure || url.protocol === 'https:' || isLocalhost(host))
      .filter((c) => this.actor !== 'unauth' || !isAuthCookieName(c.name))
      .sort((a, b) => b.path.length - a.path.length || a.seq - b.seq);
  }

  /** Cookie header value for a URL, or null. Names variant is log-safe. */
  cookieHeaderFor(requestUrl, opts = {}) {
    const cookies = this.cookiesFor(requestUrl, opts);
    return cookies.length ? cookies.map((c) => `${c.name}=${c.value}`).join('; ') : null;
  }

  cookieNamesFor(requestUrl, opts = {}) {
    return this.cookiesFor(requestUrl, opts).map((c) => c.name);
  }

  /** Value fingerprints of auth-named cookies (unauth cross-check). */
  authValueFingerprints() {
    const out = new Set();
    for (const cookie of this.cookies.values()) {
      if (isAuthCookieName(cookie.name)) out.add(fingerprint(cookie.value));
    }
    return out;
  }

  /** Redacted summary: names/domains/counts only, never values. */
  summary({ now = Date.now() } = {}) {
    this.prune(now);
    const cookies = [...this.cookies.values()];
    return {
      actor: this.actor,
      epoch: this.epoch,
      cookies: cookies.length,
      names: [...new Set(cookies.map((c) => c.name))].sort(),
      domains: [...new Set(cookies.map((c) => c.domain))].sort(),
      ...(this.corrupted ? { corrupted: true } : {}),
    };
  }

  toSealed() {
    return encryptJson([...this.cookies.values()].map(({ seq, ...cookie }) => cookie));
  }

  static fromSealed(actor, sealed, { epoch = 1, now = Date.now() } = {}) {
    const jar = new CookieJar(actor, { epoch });
    if (!sealed) return jar;
    try {
      const list = decryptJson(sealed);
      if (!Array.isArray(list)) throw new Error('bad jar payload');
      for (const cookie of list.slice(0, JAR_CAPS.cookiesPerJar)) {
        if (!cookie || typeof cookie.name !== 'string' || typeof cookie.value !== 'string'
          || typeof cookie.domain !== 'string' || typeof cookie.path !== 'string'
          || !Number.isFinite(cookie.expiresAt)) continue;
        jar.#admit({ ...cookie, deletion: false });
      }
      jar.prune(now);
    } catch {
      // Wrong key / tampered blob: fail closed with an empty jar, never
      // throw into a hunt and never fall back to plaintext.
      jar.clear();
      jar.corrupted = true;
    }
    return jar;
  }
}

// ---------------------------------------------------------------------------
// Graph persistence: graph.authz.jars = { actor: { epoch, generation,
// updatedAt, count, names, domains, sealed } } — sealed holds values,
// everything else is redacted metadata.
// ---------------------------------------------------------------------------

export function ensureJars(authz) {
  if (!authz.jars || typeof authz.jars !== 'object') authz.jars = {};
  return authz.jars;
}

/** Load all three jars, epoch-synced against the actor registry. */
export function loadJarsIn(authz, { now = Date.now() } = {}) {
  const stored = ensureJars(authz);
  const jars = {};
  for (const actor of JAR_ACTORS) {
    const epoch = authz.actors?.[actor]?.credentialEpoch ?? stored[actor]?.epoch ?? 1;
    const jar = CookieJar.fromSealed(actor, stored[actor]?.sealed ?? null, {
      epoch: stored[actor]?.epoch ?? epoch, now,
    });
    jar.syncEpoch(epoch); // epoch moved (re-login) -> jar cleared
    jars[actor] = jar;
  }
  return jars;
}

/** Persist jars back into graph.authz (sealed values + redacted meta). */
export function saveJarsIn(authz, jars, { now = Date.now() } = {}) {
  const stored = ensureJars(authz);
  for (const actor of JAR_ACTORS) {
    const jar = jars[actor];
    if (!jar) continue;
    jar.prune(now);
    const summary = jar.summary({ now });
    stored[actor] = {
      epoch: jar.epoch,
      generation: stored[actor]?.generation ?? 0,
      updatedAt: new Date(now).toISOString(),
      count: summary.cookies,
      names: summary.names,
      domains: summary.domains,
      sealed: summary.cookies ? jar.toSealed() : null,
    };
  }
  return stored;
}

/** Clear one actor's stored jar when its credential epoch has moved. */
export function syncJarEpochIn(authz, actor, epoch) {
  const stored = ensureJars(authz);
  if (!JAR_ACTORS.includes(actor) || !stored[actor]) return false;
  if ((stored[actor].epoch ?? 1) === (Number(epoch) || 1)) return false;
  stored[actor] = {
    epoch: Number(epoch) || 1, generation: (stored[actor].generation ?? 0) + 1,
    updatedAt: new Date().toISOString(), count: 0, names: [], domains: [], sealed: null,
  };
  return true;
}

/** Explicit fresh-session clear (same-credential re-login). */
export function clearJarIn(authz, actor) {
  const stored = ensureJars(authz);
  if (!JAR_ACTORS.includes(actor)) return false;
  stored[actor] = {
    epoch: stored[actor]?.epoch ?? authz.actors?.[actor]?.credentialEpoch ?? 1,
    generation: (stored[actor]?.generation ?? 0) + 1,
    updatedAt: new Date().toISOString(), count: 0, names: [], domains: [], sealed: null,
  };
  return true;
}

/** Redacted summaries from stored metadata (no decryption needed). */
export function jarMetaSummaries(authz) {
  const stored = authz?.jars ?? {};
  return JAR_ACTORS
    .filter((actor) => stored[actor])
    .map((actor) => ({
      actor,
      epoch: stored[actor].epoch ?? 1,
      cookies: stored[actor].count ?? 0,
      names: [...(stored[actor].names ?? [])].slice(0, JAR_CAPS.cookiesPerJar),
      domains: [...(stored[actor].domains ?? [])].slice(0, 20),
      updatedAt: stored[actor].updatedAt ?? null,
    }));
}

/** Auth cookie names holding the SAME value in A and B (names only). */
export function sharedAuthCookieNames(jars) {
  const a = jars?.A;
  const b = jars?.B;
  if (!a || !b) return [];
  const bByKey = new Map([...b.cookies.values()].map((c) => [cookieKey(c), fingerprint(c.value)]));
  const shared = [];
  for (const cookie of a.cookies.values()) {
    if (!isAuthCookieName(cookie.name)) continue;
    if (bByKey.get(cookieKey(cookie)) === fingerprint(cookie.value)) shared.push(cookie.name);
  }
  return [...new Set(shared)];
}

/**
 * Apply captured Set-Cookie events (scope-checked hops only) to one
 * actor's jar, with the unauth cross-actor value guard.
 */
export function applyCaptureEvents(jars, actor, events, { now = Date.now() } = {}) {
  const jar = jars[actor];
  const totals = { stored: [], deleted: [], refused: [] };
  if (!jar) return totals;
  const forbidden = actor === 'unauth'
    ? new Set([...(jars.A?.authValueFingerprints() ?? []), ...(jars.B?.authValueFingerprints() ?? [])])
    : null;
  for (const event of events ?? []) {
    const out = jar.capture(event.url, event.headers, { now, scopeOk: true, forbiddenFingerprints: forbidden });
    totals.stored.push(...out.stored);
    totals.deleted.push(...out.deleted);
    totals.refused.push(...out.refused);
  }
  totals.stored = [...new Set(totals.stored)];
  totals.deleted = [...new Set(totals.deleted)];
  return totals;
}

/**
 * Headers for one fetch hop with the actor's jar applied: the Cookie
 * header is REPLACED by exactly what the jar may send to this hop's
 * URL (domain/path/secure rules), or removed. An explicitly pasted
 * Cookie header therefore never leaks to a redirect host — it entered
 * through the jar (host-only seed) or not at all.
 */
export function headersWithJar(jar, url, headers = {}, { now = Date.now() } = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() !== 'cookie') out[k] = v;
  }
  const cookieHeader = jar ? jar.cookieHeaderFor(url, { now }) : null;
  if (cookieHeader) out.Cookie = cookieHeader;
  return out;
}
