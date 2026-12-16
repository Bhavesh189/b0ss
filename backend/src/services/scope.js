/**
 * Scope and SSRF guards — the ONE guardrail on the hunting agent.
 *
 * The agent itself is a full-strength bug bounty hunter: it may recon, probe and
 * verify anything. The only line it must not cross is *authorisation*: it only
 * touches targets that are in scope of a program the user is enrolled in (via
 * Armory) or assets the user verified they own. Testing anything else risks the
 * user's platform accounts (bans) and legal trouble, so the tools refuse it.
 *
 * Separately, the platform protects itself: the HTTP fetcher never reaches
 * private/internal addresses (SSRF), so a malicious target can't make the
 * server hit its own metadata endpoint, database or internal services.
 */
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { config } from '../config/env.js';
import { errors } from '../lib/errors.js';
import { ArmoryProgram } from '../db/models/secrets.js';
import { userData } from '../storage/userData.js';
import { evaluateScope } from './brakes.js';
import { normalizeBountyRange, normalizeMaxSeverity } from './huntPriority.js';

// ---------------------------------------------------------------------------
// Scope: what the user is allowed to test
// ---------------------------------------------------------------------------

export const ASSET_TYPES = ['url', 'wildcard', 'cidr', 'api', 'android', 'ios', 'source_code', 'hardware', 'other'];

/**
 * All in-scope assets for a user: program scopes + assets they verified they own
 * + (inside one hunt) the public program B0SS verified for that hunt.
 */
export async function resolveScope(userId, { chatId = null } = {}) {
  const [programs, owned, hunt] = await Promise.all([
    ArmoryProgram.find({ userId }).lean(),
    userData(userId).ownedAssets.all(),
    chatId ? userData(userId).huntScopes.get(String(chatId)) : null,
  ]);
  const assets = [];
  // Deny rules from EVERY source (architecture upgrade): an out-of-scope
  // entry in any linked program or the hunt's verified program vetoes the
  // target even when another source would allow it. Deny always wins.
  const excluded = [];
  for (const p of programs) {
    for (const s of p.scopes ?? []) {
      if (s.inScope) {
        assets.push({
          identifier: s.identifier,
          assetType: s.assetType,
          programId: String(p._id),
          platform: p.platform,
          programName: p.name,
          maxSeverity: normalizeMaxSeverity(s.maxSeverity),
          // Program economics (Cycle 4 ordering): tri-state, unknown = null.
          eligibleForBounty: typeof s.eligibleForBounty === 'boolean' ? s.eligibleForBounty : null,
          offersBounties: typeof p.offersBounties === 'boolean' ? p.offersBounties : null,
          bountyRange: normalizeBountyRange(p.bountyRange),
          programHandle: p.handle ?? null,
          instruction: s.instruction ?? '',
        });
      } else {
        excluded.push({ identifier: s.identifier, assetType: s.assetType, programName: p.name, source: 'armory' });
      }
    }
  }
  for (const o of owned) {
    assets.push({ identifier: o.identifier, assetType: o.assetType ?? 'url', programId: null, platform: null, programName: 'Your assets', maxSeverity: null, eligibleForBounty: null, offersBounties: null, bountyRange: null, programHandle: null, instruction: o.instruction ?? '' });
  }
  // The hunt's verified public program: its in-scope assets, minus its out-of-scope ones
  if (hunt) {
    for (const a of hunt.inScope ?? []) {
      assets.push({
        identifier: a.identifier, assetType: a.assetType ?? 'url', programId: null,
        platform: hunt.platform, programName: `${hunt.name} (public program)`,
        maxSeverity: normalizeMaxSeverity(a.maxSeverity),
        eligibleForBounty: typeof a.eligibleForBounty === 'boolean' ? a.eligibleForBounty : null,
        offersBounties: typeof hunt.offersBounties === 'boolean' ? hunt.offersBounties : null,
        bountyRange: normalizeBountyRange(hunt.bountyRange),
        programHandle: hunt.handle ?? null,
        instruction: a.instruction ?? '', huntProgram: true,
      });
    }
    for (const a of hunt.outOfScope ?? []) excluded.push({ identifier: a.identifier, assetType: a.assetType ?? 'url', programName: hunt.name, source: 'hunt-program' });
  }
  return {
    assets,
    excluded,
    huntProgram: hunt ? {
      name: hunt.name, url: hunt.url, platform: hunt.platform, handle: hunt.handle ?? null,
      offersBounties: typeof hunt.offersBounties === 'boolean' ? hunt.offersBounties : null,
      bountyRange: normalizeBountyRange(hunt.bountyRange),
    } : null,
    programs: programs.map((p) => ({
      id: String(p._id), platform: p.platform, handle: p.handle, name: p.name,
      offersBounties: typeof p.offersBounties === 'boolean' ? p.offersBounties : null,
      bountyRange: normalizeBountyRange(p.bountyRange),
    })),
  };
}

/** Pulls a hostname out of a URL, a bare domain or "host:port". */
export function hostOf(target) {
  const raw = String(target ?? '').trim();
  if (!raw) return '';
  try {
    return new URL(raw.includes('://') ? raw : `https://${raw}`).hostname.toLowerCase();
  } catch {
    return raw.split('/')[0].split(':')[0].toLowerCase();
  }
}

function ipv4ToInt(ip) {
  return ip.split('.').reduce((n, part) => (n << 8) + Number(part), 0) >>> 0;
}

function cidrContains(cidr, ip) {
  const [base, bitsRaw] = String(cidr).split('/');
  const bits = Number(bitsRaw);
  if (!net.isIPv4(base) || !net.isIPv4(ip) || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(base) & mask) === (ipv4ToInt(ip) & mask);
}

/** Matches a scope asset against a host (wildcard, URL host + subdomains, CIDR). Exported for the keep-hunting guard, which uses the same rule. */
export function assetMatches(asset, host) {
  const id = String(asset.identifier).trim().toLowerCase();
  if (!id || !host) return false;
  if (id.startsWith('*.')) return host === id.slice(2) || host.endsWith(id.slice(1)); // *.example.com
  if (id.includes('/')) return net.isIPv4(host) && cidrContains(id, host); // 203.0.113.0/24
  // A URL scope matches its own host and subdomains (e.g. https://example.com matches app.example.com).
  const scopeHost = hostOf(id);
  return host === scopeHost || host.endsWith(`.${scopeHost}`);
}

/** Returns the matching scope asset, or null. */
export async function findScopeAsset(userId, target, { chatId = null, method = null } = {}) {
  const host = hostOf(target);
  if (!host) return null;
  const { assets, excluded } = await resolveScope(userId, { chatId });
  // Deny first, from all sources: a deny rule (host / wildcard / URL path
  // prefix, optionally method-scoped) vetoes the target no matter which
  // program or owned asset would otherwise allow it (brakes.evaluateScope).
  const decision = evaluateScope({
    url: String(target),
    method: method ?? 'GET',
    denyRules: excluded,
    isAllowed: (h) => assets.some((a) => assetMatches(a, h)),
  });
  if (!decision.allowed) return null;
  return assets.find((a) => assetMatches(a, host)) ?? null;
}

export async function isInScope(userId, target, opts = {}) {
  return (await findScopeAsset(userId, target, opts)) !== null;
}

/** Throws 403 when the target is not authorised. Used by every testing tool. */
export async function assertInScope(userId, target, opts = {}) {
  if (!(await isInScope(userId, target, opts))) {
    throw errors.forbidden(
      `That target is not in scope for this hunt's program, your linked programs or your verified assets. Give B0SS the program link, link the program in Armory, or verify you own the asset first.`,
    );
  }
  return true;
}

/** Registers an asset the user verified they own (DNS TXT / file check happens in the agent flow). */
export async function addOwnedAsset(userId, { identifier, assetType = 'url', instruction = '', verification }) {
  const host = hostOf(identifier);
  if (!host) throw errors.validation('That does not look like a valid target', { field: 'identifier' });
  const record = { id: `asset_${Date.now().toString(36)}`, identifier: host, assetType, instruction, verification: verification ?? 'manual', createdAt: new Date().toISOString() };
  await userData(userId).ownedAssets.insert(record);
  return record;
}

// ---------------------------------------------------------------------------
// SSRF guard: never let a server-side fetch reach internal addresses
// ---------------------------------------------------------------------------

function ipv4Private(ip) {
  const [a, b] = ip.split('.').map(Number);
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a === 127 ||
    (a === 169 && b === 254) || // link-local incl. cloud metadata 169.254.169.254
    a === 0
  );
}

function ipBlocked(ip) {
  if (net.isIPv4(ip)) return ipv4Private(ip);
  if (net.isIPv6(ip)) {
    const low = ip.toLowerCase();
    return (
      low === '::1' ||
      low.startsWith('fe80:') || // link-local
      low.startsWith('fc') ||
      low.startsWith('fd') || // unique-local
      low.startsWith('::ffff:127.') ||
      low.startsWith('::ffff:10.') ||
      low.startsWith('::ffff:169.254.')
    );
  }
  return true; // unknown family: refuse
}

/** Resolves a hostname and rejects it if every address is internal (or it doesn't resolve). */
export async function assertPublicHost(hostname) {
  // URL hostnames keep IPv6 brackets ("[::1]"); strip them before checking.
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (ipBlocked(host)) throw errors.forbidden('That address is internal and cannot be reached from here');
    return;
  }
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw errors.forbidden('That address is internal and cannot be reached from here');
  }
  let addresses;
  try {
    addresses = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw errors.notFound('That host could not be resolved');
  }
  if (!addresses.length) throw errors.notFound('That host could not be resolved');
  if (addresses.every((a) => ipBlocked(a.address))) {
    throw errors.forbidden('That host resolves to an internal address and cannot be reached from here');
  }
}

/**
 * fetch() with SSRF protection: only http/https, every redirect hop re-checked,
 * size and time caps. Tests may allow 127.0.0.1 mock targets via
 * ALLOW_PRIVATE_NETWORK_TARGETS (never in production).
 */
export async function safeFetch(rawUrl, { method = 'GET', headers = {}, body, timeoutMs = config.HTTP_TOOL_TIMEOUT_MS, maxBytes = config.HTTP_TOOL_MAX_BYTES, maxRedirects = 5, returnRedirects = false } = {}) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw errors.validation('That is not a valid URL', { field: 'url' });
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw errors.validation('Only http(s) URLs can be fetched', { field: 'url' });

  let hops = 0;
  for (;;) {
    if (!config.ALLOW_PRIVATE_NETWORK_TARGETS) await assertPublicHost(url.hostname);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    // The timer must cover the BODY read, not just the headers: a server
    // that streams forever (an SSE turn queued behind the running hunt did
    // this for 77 min in the infinity round) would otherwise hang the tool
    // call indefinitely, because fetch() resolves as soon as headers arrive.
    let res;
    let buf;
    try {
      res = await fetch(url, { method, headers, body, signal: controller.signal, redirect: 'manual' });
      if (!returnRedirects && [301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location')) {
        if (++hops > maxRedirects) throw errors.validation('Too many redirects', { field: 'url' });
        url = new URL(res.headers.get('location'), url);
        if (!['http:', 'https:'].includes(url.protocol)) throw errors.validation('Redirect to a non-http URL was refused', { field: 'url' });
        method = res.status === 303 ? 'GET' : method;
        body = res.status === 303 ? undefined : body;
        clearTimeout(timer);
        continue;
      }
      buf = Buffer.from(await res.arrayBuffer());
    } catch (err) {
      clearTimeout(timer);
      if (err.name === 'AbortError' || controller.signal.aborted) throw errors.server('The request timed out');
      if (err.code === 'validation') throw err;
      throw errors.platformUnreachable(url.hostname);
    }
    clearTimeout(timer);
    if (buf.length > maxBytes) throw errors.fileTooLarge('The response was too large');
    return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body: buf, text: () => buf.toString('utf8') };
  }
}

/**
 * One raw HTTP hop (no redirect following): SSRF-checked, time/size capped.
 * Uses node:http/https directly because fetch() forbids TRACE/CONNECT —
 * a TRACE method check is a legitimate hunt probe. Callers that need
 * redirect handling wrap this with brakes.scopeCheckedFetch, which
 * scope-checks every hop before handing the URL here.
 */
export async function rawHttpTransport(target, { method = 'GET', headers = {}, body = undefined, timeoutMs = config.HTTP_TOOL_TIMEOUT_MS, maxBytes = config.HTTP_TOOL_MAX_BYTES } = {}) {
  const parsed = new URL(target);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw errors.validation('Only http(s) URLs can be fetched', { field: 'url' });
  if (!config.ALLOW_PRIVATE_NETWORK_TARGETS) await assertPublicHost(parsed.hostname);
  const lib = parsed.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(parsed, { method: String(method).toUpperCase(), headers }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          req.destroy();
          reject(errors.fileTooLarge('The response was too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers ?? {},
        body: Buffer.concat(chunks).toString('utf8'),
      }));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(errors.server('The request timed out'));
    });
    req.on('error', (err) => {
      if (err.code && err.status) return reject(err);
      reject(errors.platformUnreachable(parsed.hostname));
    });
    if (body !== undefined && body !== null && body !== '') req.write(body);
    req.end();
  });
}
