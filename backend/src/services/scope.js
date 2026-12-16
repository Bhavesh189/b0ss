/**
 * Scope and SSRF guards — the ONE guardrail on the hunting agent.
 *
 * Authorisation (Cycle 13, asset-exact + per-hunt binding):
 *  - An asset authorises exactly what it names: scheme, host, effective
 *    port and path prefix (lib/scopeMatch.js). `*.example.com` is
 *    subdomains only, never the apex; `api.example.com` is that host
 *    only, never its subdomains; `https://api.example.com/app` is
 *    https:443 under /app only.
 *  - A hunt is bound to ONE source: the public program verified for that
 *    chat, one Armory program (get_program_scope bind:true), or the
 *    user's own verified site(s) (verify_ownership). Tool authorisation
 *    and coverage use only the bound source — never a merge of every
 *    linked program + owned assets, so a hunt for program A can never
 *    test program B or the user's own site by accident.
 *  - Legacy defaults, documented: a chat with no binding whose account
 *    has exactly ONE source (one Armory program with scope, or owned
 *    assets only) implicitly binds to that source, so pre-binding hunts
 *    keep working. A chat with no binding and several sources authorises
 *    NOTHING until it is bound. No chatId at all is an account-inventory
 *    view (resolveScope) and never authorises a target.
 *  - Deny rules come from the bound source only and always win; matching
 *    is broader than allow (subdomains, scheme/port-insensitive,
 *    deep-decoded path, method-aware with the actual hop method).
 *
 * SSRF: the fetcher resolves a host ONCE, rejects it if ANY answer is
 * non-public (complete v4/v6 special ranges incl. CGNAT, benchmarking,
 * documentation, multicast, ULA, link-local, mapped/translated/NAT64
 * embeddings), then pins the connection to those validated addresses via
 * a custom lookup — a DNS-rebinding second answer is never consulted.
 * Bodies are streamed under a hard cap and aborted when oversized.
 * Credential headers are stripped on cross-origin / downgrade redirects.
 */
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { config } from '../config/env.js';
import { errors } from '../lib/errors.js';
import { assetMatchesTarget, cidrContains, ipToBigInt, matchesDenyRef, parseScopeRef } from '../lib/scopeMatch.js';
import { ArmoryProgram } from '../db/models/secrets.js';
import { userData } from '../storage/userData.js';
import { headersForRedirect } from './brakes.js';
import { normalizeBountyRange, normalizeMaxSeverity } from './huntPriority.js';

// ---------------------------------------------------------------------------
// Scope: what the user is allowed to test, in THIS hunt
// ---------------------------------------------------------------------------

export const ASSET_TYPES = ['url', 'wildcard', 'cidr', 'api', 'android', 'ios', 'source_code', 'hardware', 'other'];

/** Pulls a hostname out of a URL, a bare domain or "host:port". */
export function hostOf(target) {
  const raw = String(target ?? '').trim();
  if (!raw) return '';
  try {
    return new URL(raw.includes('://') ? raw : `https://${raw.replace(/^\*\./, '')}`).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return raw.replace(/^\*\./, '').split('/')[0].split(':')[0].toLowerCase().replace(/\.$/, '');
  }
}

function armoryAssets(program) {
  const assets = [];
  const excluded = [];
  for (const s of program.scopes ?? []) {
    if (s.inScope) {
      assets.push({
        identifier: s.identifier,
        assetType: s.assetType,
        source: 'armory',
        programId: String(program._id),
        platform: program.platform,
        programName: program.name,
        maxSeverity: normalizeMaxSeverity(s.maxSeverity),
        eligibleForBounty: typeof s.eligibleForBounty === 'boolean' ? s.eligibleForBounty : null,
        offersBounties: typeof program.offersBounties === 'boolean' ? program.offersBounties : null,
        bountyRange: normalizeBountyRange(program.bountyRange),
        programHandle: program.handle ?? null,
        instruction: s.instruction ?? '',
      });
    } else {
      excluded.push({ identifier: s.identifier, assetType: s.assetType, programName: program.name, source: 'armory', ...(s.methods?.length ? { methods: s.methods } : {}), ...(s.pathPrefix ? { pathPrefix: s.pathPrefix } : {}) });
    }
  }
  return { assets, excluded };
}

function ownedAssets(records, { includeSubdomains = false } = {}) {
  const assets = [];
  for (const o of records) {
    assets.push({
      identifier: o.identifier, assetType: o.assetType ?? 'url', source: 'owned',
      programId: null, platform: null, programName: 'Your assets', maxSeverity: null,
      eligibleForBounty: null, offersBounties: null, bountyRange: null, programHandle: null,
      instruction: o.instruction ?? '',
    });
    // Ownership verified by DNS/file control of the domain: its
    // subdomains are the user's too. Only for verify_ownership-bound
    // hunts, and only for a bare-domain owned record.
    const ref = parseScopeRef(o.identifier);
    if (includeSubdomains && ref && !ref.wildcard && !ref.cidr && !ref.scheme && !ref.port && !ref.path && ref.host.includes('.')) {
      assets.push({
        identifier: `*.${ref.host}`, assetType: 'wildcard', source: 'owned',
        programId: null, platform: null, programName: 'Your assets', maxSeverity: null,
        eligibleForBounty: null, offersBounties: null, bountyRange: null, programHandle: null,
        instruction: o.instruction ?? '',
      });
    }
  }
  return assets;
}

function huntProgramAssets(hunt) {
  const assets = (hunt.inScope ?? []).map((a) => ({
    identifier: a.identifier, assetType: a.assetType ?? 'url', source: 'hunt-program',
    programId: null, platform: hunt.platform,
    programName: `${hunt.name} (public program)`,
    maxSeverity: normalizeMaxSeverity(a.maxSeverity),
    eligibleForBounty: typeof a.eligibleForBounty === 'boolean' ? a.eligibleForBounty : null,
    offersBounties: typeof hunt.offersBounties === 'boolean' ? hunt.offersBounties : null,
    bountyRange: normalizeBountyRange(hunt.bountyRange),
    programHandle: hunt.handle ?? null,
    instruction: a.instruction ?? '', huntProgram: true,
  }));
  const excluded = (hunt.outOfScope ?? []).map((a) => ({
    identifier: a.identifier, assetType: a.assetType ?? 'url', programName: hunt.name, source: 'hunt-program',
    ...(a.methods?.length ? { methods: a.methods } : {}),
    ...(a.pathPrefix ? { pathPrefix: a.pathPrefix } : {}),
  }));
  return { assets, excluded };
}

/**
 * Bind one hunt chat to ONE scope source. kind: 'owned' (hosts[] +
 * includeSubdomains) or 'armory' (programId). Public-program binding is
 * the huntScopes record itself (publicPrograms.saveHuntScope). Binding a
 * hunt to owned/armory clears any verified-program scope for that chat —
 * a hunt never carries two sources.
 */
export async function bindHuntScope(userId, chatId, binding) {
  if (!chatId) throw errors.validation('A hunt chat is required to bind scope');
  const record = { id: String(chatId), ...binding, boundAt: new Date().toISOString() };
  await userData(userId).huntBindings.update((items) => {
    const i = items.findIndex((x) => x.id === record.id);
    if (i === -1) items.push(record);
    else items[i] = record;
  });
  if (binding.kind !== 'program') {
    await userData(userId).huntScopes.update((items) => {
      const i = items.findIndex((x) => x.id === String(chatId));
      if (i !== -1) items.splice(i, 1);
    });
  }
  return record;
}

export async function getHuntBinding(userId, chatId) {
  if (!chatId) return null;
  return userData(userId).huntBindings.get(String(chatId)).catch(() => null);
}

/**
 * The scope a hunt may test: ONLY its bound source (see header for the
 * legacy single-source implicit binding and the no-chat inventory view).
 * `programs` still lists every linked Armory program (metadata for
 * display/picking); `assets`/`excluded` are the authorised set.
 */
export async function resolveScope(userId, { chatId = null } = {}) {
  const [programs, owned, hunt, binding] = await Promise.all([
    ArmoryProgram.find({ userId }).lean(),
    userData(userId).ownedAssets.all(),
    chatId ? userData(userId).huntScopes.get(String(chatId)) : null,
    chatId ? getHuntBinding(userId, chatId) : null,
  ]);
  const programsMeta = programs.map((p) => ({
    id: String(p._id), platform: p.platform, handle: p.handle, name: p.name,
    offersBounties: typeof p.offersBounties === 'boolean' ? p.offersBounties : null,
    bountyRange: normalizeBountyRange(p.bountyRange),
  }));
  const huntProgram = hunt ? {
    name: hunt.name, url: hunt.url, platform: hunt.platform, handle: hunt.handle ?? null,
    offersBounties: typeof hunt.offersBounties === 'boolean' ? hunt.offersBounties : null,
    bountyRange: normalizeBountyRange(hunt.bountyRange),
  } : null;

  // No chat: account inventory only — never an authorisation.
  if (!chatId) {
    const assets = [];
    const excluded = [];
    for (const p of programs) {
      const part = armoryAssets(p);
      assets.push(...part.assets);
      excluded.push(...part.excluded);
    }
    assets.push(...ownedAssets(owned));
    return { assets, excluded, huntProgram: null, programs: programsMeta, binding: { kind: 'account', authorization: false } };
  }

  // 1. Verified public program for this hunt wins over any stale binding.
  if (hunt) {
    const { assets, excluded } = huntProgramAssets(hunt);
    return {
      assets, excluded, huntProgram, programs: programsMeta,
      binding: { kind: 'program', source: 'hunt-program', name: hunt.name, platform: hunt.platform, handle: hunt.handle ?? null },
    };
  }

  // 2. Explicit owned / armory binding.
  if (binding?.kind === 'owned') {
    const hosts = new Set((binding.hosts ?? []).map((h) => String(h).toLowerCase()));
    const records = owned.filter((o) => hosts.has(hostOf(o.identifier)));
    return {
      assets: ownedAssets(records, { includeSubdomains: binding.includeSubdomains === true }),
      excluded: [], huntProgram: null, programs: programsMeta,
      binding: { kind: 'owned', hosts: [...hosts], includeSubdomains: binding.includeSubdomains === true },
    };
  }
  if (binding?.kind === 'armory') {
    const program = programs.find((p) => String(p._id) === String(binding.programId));
    if (program) {
      const { assets, excluded } = armoryAssets(program);
      return {
        assets, excluded, huntProgram: null, programs: programsMeta,
        binding: { kind: 'armory', programId: String(program._id), name: program.name, platform: program.platform, handle: program.handle ?? null },
      };
    }
    // Bound program was unlinked: authorise nothing, say why.
    return {
      assets: [], excluded: [], huntProgram: null, programs: programsMeta,
      binding: { kind: 'unbound', needsBinding: true, reason: 'bound-program-unlinked' },
    };
  }

  // 3. Legacy unbound chat: exactly one source implicitly binds;
  //    several sources authorise nothing until the hunt is bound.
  const programsWithScope = programs.filter((p) => (p.scopes ?? []).some((s) => s.inScope));
  const sources = [
    ...programsWithScope.map((p) => ({ kind: 'armory', name: p.name, program: p })),
    ...(owned.length ? [{ kind: 'owned', name: 'Your assets' }] : []),
  ];
  if (sources.length === 1 && sources[0].kind === 'armory') {
    const { assets, excluded } = armoryAssets(sources[0].program);
    return {
      assets, excluded, huntProgram: null, programs: programsMeta,
      binding: { kind: 'armory', programId: String(sources[0].program._id), name: sources[0].name, implicit: true, legacy: true },
    };
  }
  if (sources.length === 1 && sources[0].kind === 'owned') {
    return {
      assets: ownedAssets(owned), excluded: [], huntProgram: null, programs: programsMeta,
      binding: { kind: 'owned', hosts: owned.map((o) => hostOf(o.identifier)), implicit: true, legacy: true },
    };
  }
  return {
    assets: [], excluded: [], huntProgram: null, programs: programsMeta,
    binding: {
      kind: 'unbound', needsBinding: sources.length > 1,
      sources: sources.map(({ kind, name }) => ({ kind, name })),
      reason: sources.length > 1 ? 'multiple-sources-unbound' : 'no-scope',
    },
  };
}

/**
 * Asset-exact match (see lib/scopeMatch.js). `target` is a URL or bare
 * host; opts.hostOnly for host-level tools, opts.port for port checks.
 */
export function assetMatches(asset, target, opts = {}) {
  return assetMatchesTarget(asset, target, opts);
}

/**
 * Returns the matching authorised asset for this hunt, or null.
 * No chatId -> null (inventory is not authorisation). Deny rules from
 * the bound source veto, method-aware with the actual request method.
 */
export async function findScopeAsset(userId, target, { chatId = null, method = null, hostOnly = false, port = null } = {}) {
  if (!chatId || !target) return null;
  if (!parseScopeRef(target)) return null;
  const { assets, excluded } = await resolveScope(userId, { chatId });
  const denied = excluded.some((rule) => {
    if (hostOnly) {
      // Host-level tools are not HTTP requests: a path- or method-scoped
      // deny does not veto DNS/TLS on the host; a host deny does.
      const ref = parseScopeRef(rule.identifier);
      if (rule.pathPrefix || (Array.isArray(rule.methods) && rule.methods.length) || ref?.path) return false;
    }
    return matchesDenyRef(rule, { url: String(target), method: method ?? 'GET' });
  });
  if (denied) return null;
  return assets.find((a) => assetMatchesTarget(a, target, { hostOnly, port })) ?? null;
}

export async function isInScope(userId, target, opts = {}) {
  return (await findScopeAsset(userId, target, opts)) !== null;
}

/** Throws 403 when the target is not authorised in this hunt. */
export async function assertInScope(userId, target, opts = {}) {
  const asset = await findScopeAsset(userId, target, opts);
  if (!asset) {
    let hint = 'Give B0SS the program link, link the program in Armory, or verify you own the asset first.';
    if (opts.chatId) {
      const scope = await resolveScope(userId, { chatId: opts.chatId }).catch(() => null);
      if (scope?.binding?.needsBinding) {
        hint = 'This hunt is not bound to one program or owned site yet, and the account has several scope sources — bind it first (verify_program for a program link, verify_ownership for your own site, or get_program_scope with bind:true for a linked Armory program). Nothing is authorised until then.';
      }
    }
    throw errors.forbidden(`That target is not in scope for this hunt. ${hint}`);
  }
  return asset;
}

/** Registers an asset the user verified they own (DNS TXT / file check happens in the agent flow). */
export async function addOwnedAsset(userId, { identifier, assetType = 'url', instruction = '', verification }) {
  const raw = String(identifier ?? '').trim();
  const ref = parseScopeRef(raw);
  if (!ref || (!ref.host && !ref.cidr)) throw errors.validation('That does not look like a valid target', { field: 'identifier' });
  const existing = (await userData(userId).ownedAssets.all())
    .find((o) => o.identifier === raw && (o.assetType ?? 'url') === assetType);
  if (existing) return existing;
  const record = { id: `asset_${Date.now().toString(36)}`, identifier: raw, assetType, instruction, verification: verification ?? 'manual', createdAt: new Date().toISOString() };
  await userData(userId).ownedAssets.insert(record);
  return record;
}

// ---------------------------------------------------------------------------
// SSRF guard: never let a server-side fetch reach internal addresses
// ---------------------------------------------------------------------------

const BLOCKED_V4 = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24',
  '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24',
  '224.0.0.0/4', '240.0.0.0/4',
].map((c) => { const [base, bits] = c.split('/'); return { base, bits: Number(bits) }; });

const BLOCKED_V6 = [
  '::/128', '::1/128', '64:ff9b:1::/48', '100::/64', '2001::/32',
  '2001:2::/48', '2001:db8::/32', '2001:10::/28', '2001:20::/28',
  'fc00::/7', 'fe80::/10', 'ff00::/8',
].map((c) => { const [base, bits] = c.split('/'); return { base, bits: Number(bits) }; });

function embeddedV4(v6BigInt) {
  const n = Number(v6BigInt & 0xffffffffn);
  return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}

/** True when an IP literal is non-public (private/reserved/special). */
export function isBlockedIp(ip) {
  const raw = String(ip ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(raw)) return BLOCKED_V4.some((c) => cidrContains(c, raw));
  if (!net.isIPv6(raw)) return true; // unknown family: refuse
  if (BLOCKED_V6.some((c) => cidrContains(c, raw))) return true;
  const value = ipToBigInt(raw);
  if (value === null) return true;
  const top96 = value >> 32n;
  // ::ffff:a.b.c.d (v4-mapped), ::ffff:0:a.b.c.d (v4-translated),
  // 64:ff9b::a.b.c.d (NAT64), ::a.b.c.d (v4-compatible): judge the
  // embedded IPv4 address, never the wrapper.
  const nat64Prefix = ipToBigInt('64:ff9b::') >> 32n;
  if (top96 === 0xffffn || top96 === 0xffff0000n || top96 === nat64Prefix || top96 === 0n) {
    return isBlockedIp(embeddedV4(value));
  }
  // 2002::/16 (6to4): embedded v4 sits in bits 16..48.
  if ((value >> 112n) === 0x2002n) {
    const n = Number((value >> 80n) & 0xffffffffn);
    return isBlockedIp(`${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`);
  }
  return false;
}

let dnsLookupImpl = (host) => dns.lookup(host, { all: true, verbatim: true });
/** Test seam: stub DNS answers (mixed public/private, rebinding). */
export function setScopeDnsLookup(fn) {
  dnsLookupImpl = fn ?? ((host) => dns.lookup(host, { all: true, verbatim: true }));
}

/**
 * Resolve a host ONCE and validate every answer: ANY non-public address
 * refuses the host (a mixed answer is a rebinding attempt, not a choice).
 * Returns [{ address, family }] for pinning.
 */
export async function resolvePublicAddresses(hostname, { allowPrivate = false } = {}) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) throw errors.notFound('That host could not be resolved');
  if (net.isIP(host)) {
    if (!allowPrivate && isBlockedIp(host)) throw errors.forbidden('That address is internal and cannot be reached from here');
    return [{ address: host, family: net.isIPv6(host) ? 6 : 4 }];
  }
  if (!allowPrivate && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host.endsWith('.internal') || host.endsWith('.intranet') || host.endsWith('.home.arpa'))) {
    throw errors.forbidden('That address is internal and cannot be reached from here');
  }
  let addresses;
  try {
    addresses = await dnsLookupImpl(host);
  } catch {
    throw errors.notFound('That host could not be resolved');
  }
  const list = (addresses ?? []).map((a) => (typeof a === 'string'
    ? { address: a, family: net.isIPv6(a) ? 6 : 4 }
    : { address: a.address, family: a.family ?? (net.isIPv6(a.address) ? 6 : 4) }))
    .filter((a) => a.address && net.isIP(a.address));
  if (!list.length) throw errors.notFound('That host could not be resolved');
  if (!allowPrivate && list.some((a) => isBlockedIp(a.address))) {
    throw errors.forbidden('That host resolves to an internal address and cannot be reached from here');
  }
  return list;
}

/** Throws when a host is / resolves to anything non-public. Returns pinned addresses. */
export async function assertPublicHost(hostname, { allowPrivate = config.ALLOW_PRIVATE_NETWORK_TARGETS } = {}) {
  return resolvePublicAddresses(hostname, { allowPrivate });
}

/**
 * A dns.lookup-compatible function that only ever returns the validated
 * addresses — the connection is pinned, DNS is never re-asked, so a
 * rebinding second answer cannot steer it internal.
 */
export function createPinnedLookup(addresses) {
  const list = addresses.map((a) => ({ address: a.address, family: a.family }));
  return (hostname, options, callback) => {
    const opts = typeof options === 'function' ? {} : (options ?? {});
    const cb = typeof options === 'function' ? options : callback;
    const filtered = opts.family ? list.filter((a) => a.family === opts.family) : list;
    const usable = filtered.length ? filtered : list;
    if (opts.all) return cb(null, usable);
    return cb(null, usable[0].address, usable[0].family);
  };
}

function normalizeHeaders(headers) {
  if (!headers) return {};
  if (typeof headers.entries === 'function' && !Array.isArray(headers)) return Object.fromEntries(headers.entries());
  if (Array.isArray(headers)) return Object.fromEntries(headers.map((h) => (Array.isArray(h) ? h : [h.name, h.value])));
  return { ...headers };
}

function bodyToBuffer(body) {
  if (body === undefined || body === null) return null;
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString());
  return Buffer.from(String(body));
}

/**
 * One pinned HTTP hop: resolve+validate once, connect only to those
 * addresses, stream the body under a hard cap (abort oversized, never
 * buffer unbounded), overall deadline covering headers AND body.
 * `decompress` (safeFetch) inflates gzip/deflate/br under the same cap;
 * raw transport keeps bytes as sent.
 */
async function pinnedRequest(url, { method = 'GET', headers = {}, body, timeoutMs, maxBytes, decompress = false }) {
  if (url.username || url.password) throw errors.validation('URLs with embedded credentials are refused; use a header or vault reference', { field: 'url' });
  const allowPrivate = config.ALLOW_PRIVATE_NETWORK_TARGETS;
  // Test/dev flag only (never production): local mock targets, no pinning.
  const addresses = allowPrivate ? null : await resolvePublicAddresses(url.hostname);
  const lib = url.protocol === 'https:' ? https : http;
  const payload = bodyToBuffer(body);
  const finalHeaders = normalizeHeaders(headers);
  const hasHeader = (name) => Object.keys(finalHeaders).some((k) => k.toLowerCase() === name);
  if (payload && !hasHeader('content-length')) finalHeaders['Content-Length'] = String(payload.length);
  if (decompress && !hasHeader('accept-encoding')) finalHeaders['Accept-Encoding'] = 'gzip, deflate, br';

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => { if (!settled) { settled = true; reject(err); } };
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    const req = lib.request(url, {
      method: String(method).toUpperCase(),
      headers: finalHeaders,
      ...(addresses ? { lookup: createPinnedLookup(addresses) } : {}),
    }, (res) => {
      const declared = Number(res.headers['content-length']);
      const encoding = String(res.headers['content-encoding'] ?? '').toLowerCase();
      if (Number.isFinite(declared) && declared > maxBytes && !encoding) {
        req.destroy();
        fail(errors.fileTooLarge(`The response was too large (over the ${maxBytes}-byte cap)`));
        return;
      }
      let stream = res;
      if (decompress && encoding) {
        const inflate = encoding.includes('br') ? zlib.createBrotliDecompress()
          : encoding.includes('gzip') ? zlib.createGunzip()
            : encoding.includes('deflate') ? zlib.createInflate() : null;
        if (inflate) {
          inflate.on('error', () => fail(errors.platformUnreachable(url.hostname)));
          stream = res.pipe(inflate);
        }
      }
      const chunks = [];
      let size = 0;
      stream.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          // Honest cap error, aborted mid-stream — never an OOM buffer.
          req.destroy();
          res.destroy();
          fail(errors.fileTooLarge(`The response was too large (over the ${maxBytes}-byte cap)`));
          return;
        }
        chunks.push(chunk);
      });
      stream.on('end', () => {
        const buf = Buffer.concat(chunks);
        const responseHeaders = { ...res.headers };
        if (Array.isArray(responseHeaders['set-cookie'])) {
          responseHeaders['set-cookie'] = responseHeaders['set-cookie'].join(', ');
        }
        done({ status: res.statusCode ?? 0, headers: responseHeaders, body: buf });
      });
      stream.on('error', (err) => {
        if (err?.code && err?.status) return fail(err);
        fail(errors.platformUnreachable(url.hostname));
      });
    });
    const timer = setTimeout(() => {
      req.destroy();
      fail(errors.server('The request timed out'));
    }, timeoutMs);
    timer.unref?.();
    req.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      if (err?.code && err?.status) return fail(err);
      fail(errors.platformUnreachable(url.hostname));
    });
    req.on('close', () => clearTimeout(timer));
    if (payload) req.write(payload);
    req.end();
  });
}

function parseFetchUrl(rawUrl) {
  const raw = String(rawUrl ?? '');
  if (/[\s\\\u0000-\u001f\u007f]/.test(raw)) throw errors.validation('That is not a valid URL', { field: 'url' });
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw errors.validation('That is not a valid URL', { field: 'url' });
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw errors.validation('Only http(s) URLs can be fetched', { field: 'url' });
  if (url.username || url.password) throw errors.validation('URLs with embedded credentials are refused; use a header or vault reference', { field: 'url' });
  return url;
}

/**
 * fetch() with SSRF protection: only http/https, every redirect hop
 * re-resolved + pinned, credential headers stripped cross-origin and on
 * downgrade, streamed size cap, overall time cap. Tests may allow
 * 127.0.0.1 mock targets via ALLOW_PRIVATE_NETWORK_TARGETS (never prod).
 */
export async function safeFetch(rawUrl, { method = 'GET', headers = {}, body, timeoutMs = config.HTTP_TOOL_TIMEOUT_MS, maxBytes = config.HTTP_TOOL_MAX_BYTES, maxRedirects = 5, returnRedirects = false } = {}) {
  let url = parseFetchUrl(rawUrl);
  let currentMethod = String(method).toUpperCase();
  let currentBody = body;
  let currentHeaders = normalizeHeaders(headers);
  for (let hops = 0; ; hops += 1) {
    const res = await pinnedRequest(url, {
      method: currentMethod, headers: currentHeaders, body: currentBody,
      timeoutMs, maxBytes, decompress: true,
    });
    const location = res.headers.location;
    if (returnRedirects || ![301, 302, 303, 307, 308].includes(res.status) || !location) {
      return { status: res.status, headers: res.headers, body: res.body, text: () => res.body.toString('utf8') };
    }
    if (hops >= maxRedirects) throw errors.validation('Too many redirects', { field: 'url' });
    const next = parseFetchUrl(new URL(location, url).toString());
    currentHeaders = headersForRedirect(currentHeaders, url, next);
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
      currentMethod = 'GET';
      currentBody = undefined;
      for (const k of Object.keys(currentHeaders)) {
        if (/^content-(length|type)$/i.test(k)) delete currentHeaders[k];
      }
    }
    url = next;
  }
}

/**
 * One raw HTTP hop (no redirect following): SSRF-checked + pinned,
 * streamed time/size caps. Uses node:http/https directly because
 * fetch() forbids TRACE/CONNECT — a TRACE method check is a legitimate
 * hunt probe. Callers wrap this with brakes.scopeCheckedFetch, which
 * scope-checks every hop (method-aware) and strips credentials on
 * cross-origin redirects before handing the URL here.
 */
export async function rawHttpTransport(target, { method = 'GET', headers = {}, body = undefined, timeoutMs = config.HTTP_TOOL_TIMEOUT_MS, maxBytes = config.HTTP_TOOL_MAX_BYTES } = {}) {
  const url = parseFetchUrl(target);
  const res = await pinnedRequest(url, { method, headers, body, timeoutMs, maxBytes, decompress: false });
  return { status: res.status, headers: res.headers, body: res.body.toString('utf8') };
}
