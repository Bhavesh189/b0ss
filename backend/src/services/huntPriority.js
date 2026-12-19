/**
 * Hunt priority — program-economics frontier / coverage ordering (Cycle 4).
 *
 * A pure, deterministic ordering layer: no I/O, no LLM, no clock reads and no
 * imports from the graph/coverage modules. Callers gather bounded inputs
 * (scope economics, leads, hypotheses, findings, governor state, recent
 * submission states, coverage activity) and hand them to
 * buildPriorityContext(); the scorers then rank frontier cells, coverage
 * items and extracted leads so the hunt works the highest-value surface
 * first without ever changing a denominator, an accounting rule or a
 * completion decision.
 *
 * The number produced is a "priority score" (0..100, one decimal) with a
 * bounded breakdown and at most three reasons from a fixed vocabulary. It is
 * never a payout, a probability or a money amount, and no amount, scope
 * instruction, lead text or finding text is ever copied into a result.
 * Malformed or missing input is neutral, never an exception: unknown
 * economics score the midpoint, so an unlinked program is neither rewarded
 * nor punished for data B0SS does not have.
 */

// ---------------------------------------------------------------------------
// Fixed tables (original B0SS calibration)
// ---------------------------------------------------------------------------

/** Frontier risk family -> { severity potential, base cost }. */
export const FRONTIER_FAMILY_PRIORITY = Object.freeze(Object.assign(Object.create(null), {
  injection: { severity: 38, cost: 10 },
  'access-control': { severity: 36, cost: 6 },
  'auth-session': { severity: 34, cost: 7 },
  'ssrf-redirect': { severity: 30, cost: 8 },
  ssrf: { severity: 30, cost: 8 },
  'file-handling': { severity: 30, cost: 8 },
  'business-logic': { severity: 26, cost: 8 },
  'api-exposure': { severity: 24, cost: 5 },
  xss: { severity: 22, cost: 6 },
  general: { severity: 14, cost: 6 },
  'info-disclosure': { severity: 12, cost: 3 },
  'headers-config': { severity: 6, cost: 2 },
}));

/**
 * Playbook severity potential overrides — all 42 playbooks. A playbook not
 * in this table falls back to its frontier family's severity.
 */
export const PLAYBOOK_SEVERITY = Object.freeze(Object.assign(Object.create(null), {
  sqli: 38, 'command-injection': 38,
  'idor-access-control': 36, injection: 36, ssti: 36,
  'insecure-deserialization': 36, 'api-bola': 36, 'broken-function-auth': 36,
  'auth-session': 34, ssrf: 34, nosqli: 34, 'file-upload': 34, jwt: 34,
  'api-broken-auth': 34, 'http-request-smuggling': 34,
  xxe: 32, oauth: 32,
  'directory-traversal': 30, 'graphql-api': 30, 'api-mass-assignment': 30,
  'business-logic': 28, 'web-cache-poisoning': 28, 'api-unsafe-consumption': 28,
  'subdomain-takeover': 26, 'race-conditions': 26, 'prototype-pollution': 26,
  'host-header': 24, websockets: 24, 'crypto-failures': 24,
  'vulnerable-components': 24, 'api-excessive-data-exposure': 24,
  xss: 22,
  'dom-xss': 20,
  csrf: 18, 'api-improper-assets': 18,
  'security-misconfiguration': 16,
  'headers-cors-cookies': 14, 'info-disclosure': 14, 'api-rate-limit': 14,
  'open-redirect': 12,
  clickjacking: 10,
  'logging-monitoring': 8,
}));

/** Playbook base cost (explicit, 2..10) before expensive-tool additions. */
export const PLAYBOOK_COST = Object.freeze(Object.assign(Object.create(null), {
  'headers-cors-cookies': 3, 'auth-session': 6, 'idor-access-control': 5,
  xss: 6, ssrf: 7, 'open-redirect': 3, injection: 9, 'info-disclosure': 5,
  'subdomain-takeover': 6, 'business-logic': 7, sqli: 8, nosqli: 8, xxe: 7,
  ssti: 8, 'command-injection': 8, csrf: 4, clickjacking: 2, 'dom-xss': 6,
  'directory-traversal': 5, 'file-upload': 7, jwt: 5, oauth: 7,
  'http-request-smuggling': 9, 'web-cache-poisoning': 7, 'host-header': 5,
  websockets: 7, 'graphql-api': 6, 'race-conditions': 8,
  'prototype-pollution': 6, 'insecure-deserialization': 8,
  'crypto-failures': 5, 'security-misconfiguration': 4,
  'vulnerable-components': 5, 'logging-monitoring': 3, 'api-bola': 5,
  'api-broken-auth': 6, 'api-excessive-data-exposure': 4, 'api-rate-limit': 4,
  'api-mass-assignment': 6, 'api-improper-assets': 5,
  'api-unsafe-consumption': 7, 'broken-function-auth': 5,
}));

/** Playbook -> canonical frontier family (signal matching + actor matrix). */
const PLAYBOOK_FAMILY = Object.freeze(Object.assign(Object.create(null), {
  'headers-cors-cookies': 'headers-config', clickjacking: 'headers-config',
  'security-misconfiguration': 'headers-config',
  'auth-session': 'auth-session', jwt: 'auth-session', oauth: 'auth-session',
  csrf: 'auth-session',
  'idor-access-control': 'access-control', 'api-bola': 'access-control',
  'broken-function-auth': 'access-control', 'api-mass-assignment': 'access-control',
  xss: 'xss', 'dom-xss': 'xss',
  ssrf: 'ssrf-redirect', 'open-redirect': 'ssrf-redirect',
  'api-unsafe-consumption': 'ssrf-redirect', 'host-header': 'ssrf-redirect',
  injection: 'injection', sqli: 'injection', nosqli: 'injection',
  ssti: 'injection', 'command-injection': 'injection', xxe: 'injection',
  'http-request-smuggling': 'injection', 'prototype-pollution': 'injection',
  'insecure-deserialization': 'injection',
  'info-disclosure': 'info-disclosure', 'subdomain-takeover': 'info-disclosure',
  'logging-monitoring': 'info-disclosure', 'vulnerable-components': 'info-disclosure',
  'crypto-failures': 'info-disclosure', 'api-improper-assets': 'info-disclosure',
  'business-logic': 'business-logic', 'race-conditions': 'business-logic',
  'web-cache-poisoning': 'business-logic', 'api-rate-limit': 'business-logic',
  'file-upload': 'file-handling', 'directory-traversal': 'file-handling',
  'graphql-api': 'api-exposure', websockets: 'api-exposure',
  'api-broken-auth': 'api-exposure', 'api-excessive-data-exposure': 'api-exposure',
}));

/** Actor fit (0..8) per canonical family: who can actually reach the bug. */
const ACTOR_MATRIX = Object.freeze(Object.assign(Object.create(null), {
  'access-control': { unauth: 7, A: 5, B: 8 },
  'auth-session': { unauth: 8, A: 6, B: 4 },
  injection: { unauth: 8, A: 7, B: 7 },
  xss: { unauth: 6, A: 7, B: 8 },
  'ssrf-redirect': { unauth: 7, A: 8, B: 6 },
  'file-handling': { unauth: 6, A: 8, B: 7 },
  'business-logic': { unauth: 4, A: 8, B: 7 },
  'api-exposure': { unauth: 7, A: 6, B: 8 },
  'info-disclosure': { unauth: 8, A: 5, B: 5 },
  'headers-config': { unauth: 4, A: 4, B: 4 },
  general: { unauth: 6, A: 6, B: 6 },
}));

/** Severity cap -> severity points ceiling. Unknown cap: no ceiling. */
const CAP_POINTS = Object.freeze(Object.assign(Object.create(null), { critical: 38, high: 30, medium: 20, low: 10, info: 2 }));

/** Expensive tools add to a playbook's cost, capped at +3 in total. */
const EXPENSIVE_TOOLS = Object.freeze(Object.assign(Object.create(null), {
  nuclei: 1.5, ffuf: 1, dalfox: 1, katana: 1, subdomain_enum: 1,
  port_scan: 1, browser_open: 0.5,
}));

/** The fixed reason vocabulary. Nothing outside this set is ever emitted. */
export const PRIORITY_REASONS = Object.freeze([
  'severity-potential', 'severity-capped', 'bounty-eligible',
  'ineligible-asset', 'program-offers-bounties', 'program-range',
  'unknown-economics', 'rich-surface', 'sensitive-surface', 'actor-fit',
  'board-lead', 'extracted-lead', 'open-hypothesis', 'finding-chain',
  'differential-hint', 'playbook-consulted', 'coverage-gap', 'low-cost',
  'high-cost', 'recent-refutation', 'submission-history',
  'governor-backoff', 'ageing-lead',
]);

const ACTOR_ORDER = Object.assign(Object.create(null), { unauth: 0, A: 1, B: 2 });
const LIST_CAP = 200;
const SUBMISSION_CAP = 50;

// ---------------------------------------------------------------------------
// Small pure helpers (never throw on malformed input)
// ---------------------------------------------------------------------------

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const arr = (v, cap = LIST_CAP) => (Array.isArray(v) ? v.slice(0, cap) : []);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo));
const round1 = (v) => Math.round(clamp(v, -1000, 1000) * 10) / 10;
const slug = (v) => String(v ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
const triState = (v) => (v === true ? true : v === false ? false : null);

function timeMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime();
  if (typeof v === 'string' && v) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

/** Hostname from an identifier / target / asset key, '' when none. */
function hostOf(value) {
  let raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return '';
  raw = raw.replace(/^(host|endpoint):/, '').replace(/^\*\./, '');
  try {
    return new URL(raw.includes('://') ? raw : `https://${raw}`).hostname.replace(/\.$/, '');
  } catch {
    return raw.split('/')[0].split(':')[0].replace(/\.$/, '');
  }
}

/** URL path from a target / asset key ('/' when none), query dropped. */
function pathOf(value) {
  let raw = String(value ?? '').trim();
  if (!raw) return '/';
  raw = raw.replace(/^(host|endpoint):/, '');
  try {
    const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
    return (url.pathname || '/').replace(/\/+$/, '') || '/';
  } catch {
    const i = raw.indexOf('/');
    return i === -1 ? '/' : (raw.slice(i).split('?')[0].replace(/\/+$/, '') || '/');
  }
}

function isWildcard(identifier) {
  return String(identifier ?? '').trim().startsWith('*.');
}

/** Canonical frontier family for a playbook id / family slug. */
export function canonicalFamily(value) {
  const s = slug(value);
  if (!s) return 'general';
  if (PLAYBOOK_FAMILY[s]) return PLAYBOOK_FAMILY[s];
  if (FRONTIER_FAMILY_PRIORITY[s]) return s === 'ssrf' ? 'ssrf-redirect' : s;
  if (/header|cors|cookie|clickjack|misconfig/.test(s)) return 'headers-config';
  if (/auth|session|login|oauth|jwt|csrf/.test(s)) return 'auth-session';
  if (/idor|access|bola|mass-assignment/.test(s)) return 'access-control';
  if (/xss/.test(s)) return 'xss';
  if (/ssrf|redirect/.test(s)) return 'ssrf-redirect';
  if (/inject|sqli|nosql|ssti|xxe|deserial|smuggling|prototype/.test(s)) return 'injection';
  if (/upload|file|traversal/.test(s)) return 'file-handling';
  if (/business|race|cache|rate/.test(s)) return 'business-logic';
  if (/api|graphql|websocket/.test(s)) return 'api-exposure';
  if (/info|disclosure|takeover|logging|component|crypto/.test(s)) return 'info-disclosure';
  return 'general';
}

function normalizeActor(value) {
  const v = String(value ?? '').trim();
  if (/^a$/i.test(v) || /^user[-_ ]?a$/i.test(v)) return 'A';
  if (/^b$/i.test(v) || /^user[-_ ]?b$/i.test(v)) return 'B';
  return 'unauth';
}

/**
 * A verified bounty range, or null. Only finite amounts with a 3-letter
 * currency survive; anything else (policy text, mixed shapes, negatives)
 * is unknown economics, never parsed or guessed.
 */
export function normalizeBountyRange(range) {
  if (!isObj(range)) return null;
  const currency = String(range.currency ?? '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  const minRaw = range.min ?? range.minimum_amount ?? range.minimum;
  const maxRaw = range.max ?? range.maximum_amount ?? range.maximum;
  if ((minRaw != null && num(minRaw) === null) || (maxRaw != null && num(maxRaw) === null)) return null;
  const min = num(minRaw);
  const max = num(maxRaw);
  if (min === null && max === null) return null;
  if (min !== null && max !== null && max < min) return null;
  if ((max ?? min) <= 0) return null;
  return { min, max, currency };
}

/** Normalised maxSeverity: explicit value or null (missing/invalid). */
export function normalizeMaxSeverity(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return ['none', 'low', 'medium', 'high', 'critical', 'info'].includes(v) ? v : null;
}

// ---------------------------------------------------------------------------
// Context building
// ---------------------------------------------------------------------------

function normalizeScopeAsset(a) {
  if (!isObj(a)) return null;
  const identifier = String(a.identifier ?? a.asset ?? a.target ?? '').trim().slice(0, 300);
  if (!identifier) return null;
  return {
    identifier,
    host: hostOf(identifier),
    wildcard: isWildcard(identifier),
    assetType: a.assetType ? String(a.assetType).toLowerCase().slice(0, 32) : null,
    programId: a.programId != null ? String(a.programId) : null,
    platform: a.platform ? String(a.platform).toLowerCase().slice(0, 32) : null,
    programHandle: a.programHandle ?? a.handle ? String(a.programHandle ?? a.handle).slice(0, 128) : null,
    programName: a.programName ? String(a.programName).slice(0, 128) : null,
    maxSeverity: normalizeMaxSeverity(a.maxSeverity),
    eligibleForBounty: triState(a.eligibleForBounty),
    offersBounties: triState(a.offersBounties),
    bountyRange: normalizeBountyRange(a.bountyRange),
    huntProgram: a.huntProgram === true,
    endpointCount: Number.isFinite(a.endpointCount) ? Math.max(0, a.endpointCount) : null,
    categories: arr(a.categories, 16).map((c) => slug(c)).filter(Boolean),
  };
}

function normalizeProgram(p) {
  if (!isObj(p)) return null;
  return {
    programId: (p.programId ?? p.id) != null ? String(p.programId ?? p.id) : null,
    platform: p.platform ? String(p.platform).toLowerCase().slice(0, 32) : null,
    programHandle: p.programHandle ?? p.handle ? String(p.programHandle ?? p.handle).slice(0, 128) : null,
    offersBounties: triState(p.offersBounties),
    bountyRange: normalizeBountyRange(p.bountyRange),
  };
}

const targetOf = (x) => String(x?.target ?? x?.asset ?? x?.identifier ?? x?.url ?? '').slice(0, 500);

/**
 * Build the bounded, deterministic priority context from caller-gathered
 * inputs. Every list is capped (200, submissions 50), every text field that
 * could carry lead/finding/instruction content is dropped, and malformed
 * entries are ignored. `now` is caller-supplied (no clock read here); when
 * absent, ages are unknown and decay stays neutral.
 */
export function buildPriorityContext(input = {}) {
  const src = isObj(input) ? input : {};
  const scope = isObj(src.scope) ? src.scope : {};
  const assets = arr(src.scopeAssets ?? src.assets ?? scope.assets).map(normalizeScopeAsset).filter(Boolean);
  const programs = arr(src.programs ?? scope.programs).map(normalizeProgram).filter(Boolean);
  const huntProgramRaw = src.huntProgram ?? scope.huntProgram ?? null;
  const huntProgram = isObj(huntProgramRaw) ? normalizeProgram({
    ...huntProgramRaw,
    programId: huntProgramRaw.programId ?? huntProgramRaw.id ?? null,
  }) : null;
  // Hunt-program assets inherit the program's economics when the asset
  // itself does not carry them (older saved scopes).
  for (const a of assets) {
    if (a.huntProgram && huntProgram) {
      if (a.offersBounties === null) a.offersBounties = huntProgram.offersBounties;
      if (!a.bountyRange) a.bountyRange = huntProgram.bountyRange;
      if (!a.programHandle) a.programHandle = huntProgram.programHandle;
      if (!a.platform) a.platform = huntProgram.platform;
    }
  }

  const extractedLeads = arr(src.extractedLeads ?? src.leads).filter(isObj).map((l) => ({
    id: l.id != null ? String(l.id) : null,
    kind: slug(l.kind) || 'url',
    target: targetOf(l),
    host: hostOf(targetOf(l)),
    path: pathOf(targetOf(l)),
    status: slug(l.status) || 'open',
    priority: [1, 2, 3].includes(l.priority) ? l.priority : null,
    at: timeMs(l.at ?? l.createdAt),
    droppedAt: timeMs(l.droppedAt),
  }));
  const boardLeads = arr(src.boardLeads).filter(isObj).map((l) => ({
    id: l.id != null ? String(l.id) : null,
    target: targetOf(l),
    host: hostOf(targetOf(l)),
    path: pathOf(targetOf(l)),
    status: slug(l.status) || 'open',
    family: slug(l.family ?? l.playbookId) || null,
    playbookId: slug(l.playbookId) || null,
    severityGuess: normalizeMaxSeverity(l.severityGuess ?? l.severity),
    hasEvidence: l.hasEvidence === true || (typeof l.evidence === 'string' && l.evidence.trim().length > 0),
    at: timeMs(l.updatedAt ?? l.createdAt ?? l.at),
  }));
  const hypotheses = arr(src.hypotheses).filter(isObj).map((h) => {
    const anchor = Array.isArray(h.anchors) ? h.anchors[0] : (h.target ?? h.asset ?? '');
    return {
      id: h.id != null ? String(h.id) : null,
      target: String(anchor ?? '').slice(0, 500),
      host: hostOf(anchor),
      path: pathOf(anchor),
      status: slug(h.status) || 'open',
      family: slug(h.family ?? h.playbookId ?? h.bugClass) || null,
      severity: normalizeMaxSeverity(h.severity),
      at: timeMs(h.updatedAt ?? h.closedAt ?? h.createdAt ?? h.at),
    };
  });
  const findings = arr(src.findings).filter(isObj).map((f) => ({
    target: targetOf(f),
    host: hostOf(targetOf(f)),
    path: pathOf(targetOf(f)),
    family: slug(f.bugClass ?? f.family ?? f.playbookId) || null,
    severity: normalizeMaxSeverity(f.severity),
    verificationClass: slug(f.verificationClass) || 'suspected',
    retestOutcome: slug(f.retestOutcome ?? f.retest?.outcome) || null,
    blindOutcome: slug(f.blindOutcome ?? f.blindCheck?.outcome) || null,
    at: timeMs(f.updatedAt ?? f.createdAt ?? f.at),
  }));
  const submissions = arr(src.submissions, SUBMISSION_CAP).filter(isObj).map((s) => ({
    asset: s.asset ? String(s.asset).slice(0, 300) : null,
    host: hostOf(s.asset),
    programId: s.programId != null ? String(s.programId) : null,
    platformState: slug(s.platformState ?? s.state) || null,
    at: timeMs(s.updatedAt ?? s.at),
  }));
  const coverageActivity = arr(src.coverageActivity).filter(isObj).map((a) => ({
    tool: String(a.tool ?? '').slice(0, 64),
    host: hostOf(a.host ?? a.target ?? a.url),
    playbookId: slug(a.playbookId) || null,
    differentialHint: a.differentialHint === true || (Number.isFinite(a.hintCount) && a.hintCount > 0),
    family: slug(a.riskFamily ?? a.family) || null,
  }));
  const differentialHints = arr(src.differentialHints).filter(isObj).map((d) => ({
    target: targetOf(d),
    host: hostOf(targetOf(d)),
    path: pathOf(targetOf(d)),
    family: slug(d.family ?? d.riskFamily) || 'access-control',
  }));
  // Graph endpoint surface per host (paths only — sensitive-category scan).
  const endpointsByHost = new Map();
  for (const e of arr(src.endpoints ?? src.graphAssets)) {
    const raw = typeof e === 'string' ? e : (e?.key ?? e?.target ?? e?.identifier ?? '');
    const host = hostOf(raw);
    if (!host) continue;
    const path = pathOf(raw);
    if (path === '/' && !(typeof e === 'object' && e?.kind === 'endpoint')) continue;
    if (!endpointsByHost.has(host)) endpointsByHost.set(host, []);
    const list = endpointsByHost.get(host);
    if (list.length < 100) list.push(path);
  }
  // Governor snapshot: { hosts: { host: { tokens, strikes, blockedUntil } } }
  const governorHosts = new Map();
  const gov = isObj(src.governor) ? src.governor : {};
  const govHosts = isObj(gov.hosts) ? gov.hosts : {};
  for (const [host, state] of Object.entries(govHosts).slice(0, LIST_CAP)) {
    if (!isObj(state)) continue;
    governorHosts.set(hostOf(host) || host.toLowerCase(), {
      tokens: Number.isFinite(state.tokens) ? state.tokens : null,
      strikes: Number.isFinite(state.strikes) ? Math.max(0, state.strikes) : 0,
      blockedUntil: Number.isFinite(state.blockedUntil) ? state.blockedUntil : 0,
      updatedAt: Number.isFinite(state.updatedAt) ? state.updatedAt : null,
    });
  }
  // Per-asset coverage counts when the caller knows them.
  const coverageByAsset = new Map();
  const covSrc = isObj(src.coverageByAsset) ? src.coverageByAsset : {};
  for (const [key, v] of Object.entries(covSrc).slice(0, LIST_CAP)) {
    if (!isObj(v)) continue;
    coverageByAsset.set(String(key), {
      unresolved: Number.isFinite(v.unresolved) ? Math.max(0, v.unresolved) : null,
      total: Number.isFinite(v.total) ? Math.max(0, v.total) : null,
    });
  }

  return {
    __priorityContext: true,
    now: timeMs(src.now),
    assets,
    programs,
    huntProgram,
    extractedLeads,
    boardLeads,
    hypotheses,
    findings,
    submissions,
    coverageActivity,
    differentialHints,
    endpointsByHost,
    governorHosts,
    coverageByAsset,
  };
}

function ensureContext(ctx) {
  if (ctx?.__priorityContext) return ctx;
  return buildPriorityContext(isObj(ctx) ? ctx : {});
}

// ---------------------------------------------------------------------------
// Asset matching + program economics
// ---------------------------------------------------------------------------

/**
 * Scope assets matching a candidate host, best match first: exact
 * identifier/host, then wildcard covering the host. Deterministic order
 * (identifier, then program) so equal inputs always rank identically.
 */
function matchingAssets(ctx, host, identifier = null) {
  if (!host && !identifier) return [];
  const idLower = identifier ? String(identifier).trim().toLowerCase() : null;
  const scored = [];
  for (const a of ctx.assets) {
    let rank = null;
    if (idLower && a.identifier.toLowerCase() === idLower) rank = 0;
    else if (host && !a.wildcard && a.host === host) rank = 1;
    else if (host && a.wildcard && a.host && (host === a.host || host.endsWith(`.${a.host}`))) rank = 2;
    else if (host && !a.wildcard && a.host && host.endsWith(`.${a.host}`)) rank = 3;
    if (rank !== null) scored.push({ asset: a, rank });
  }
  scored.sort((x, y) => x.rank - y.rank
    || x.asset.identifier.localeCompare(y.asset.identifier)
    || String(x.asset.programId ?? '').localeCompare(String(y.asset.programId ?? '')));
  return scored;
}

/**
 * Economics for one candidate: the best-matching scope asset, with the
 * conservative rule that among exact-host matches the LOWEST known severity
 * cap wins (never rank on the most generous program covering a host).
 * No match: everything unknown (neutral).
 */
function economicsFor(ctx, host, identifier = null, inline = null) {
  const matches = matchingAssets(ctx, host, identifier);
  let asset = matches[0]?.asset ?? null;
  // Conservative cap: lowest known cap among exact (rank <= 1) matches.
  let cap = null;
  let capEligible = null;
  for (const { asset: a, rank } of matches) {
    if (rank > 1) continue;
    const pts = capPoints(a.maxSeverity, a.eligibleForBounty);
    if (pts !== null && (cap === null || pts < cap)) {
      cap = pts;
      capEligible = a.eligibleForBounty;
    }
  }
  if (!asset && isObj(inline)) asset = normalizeScopeAsset(inline);
  if (!asset) {
    return {
      asset: null, eligibleForBounty: null, offersBounties: null,
      bountyRange: null, platform: null, programId: null, capPoints: cap,
      maxSeverity: null, assetType: null,
    };
  }
  return {
    asset,
    eligibleForBounty: asset.eligibleForBounty,
    offersBounties: asset.offersBounties,
    bountyRange: asset.bountyRange,
    platform: asset.platform,
    programId: asset.programId,
    capPoints: cap !== null ? cap : capPoints(asset.maxSeverity, asset.eligibleForBounty),
    capEligible,
    maxSeverity: asset.maxSeverity,
    assetType: asset.assetType,
  };
}

/**
 * Severity-cap points, or null when the cap is unknown. Legacy `none`
 * (written when the platform gave no severity) is unknown unless the asset
 * is explicitly ineligible — only explicit none + ineligible caps at 0.
 */
function capPoints(maxSeverity, eligibleForBounty) {
  const sev = normalizeMaxSeverity(maxSeverity);
  if (!sev) return null;
  if (sev === 'none') return eligibleForBounty === false ? 0 : null;
  return CAP_POINTS[sev] ?? null;
}

const rangeMetric = (range) => Math.log10(1 + (range.max ?? range.min));

/**
 * Program component (0..18): eligible 7/3.5/0 + offers 4/2/0 + range
 * 0..7. The range is normalised ONLY against distinct programs on the same
 * platform in the same currency (log metric, no FX); a lone program, a
 * mixed-currency field or an invalid range stays neutral at 3.5, and a
 * program that does not offer bounties ignores its range entirely.
 */
function programPoints(ctx, econ) {
  const eligible = econ.eligibleForBounty === true ? 7 : econ.eligibleForBounty === false ? 0 : 3.5;
  const offers = econ.offersBounties === true ? 4 : econ.offersBounties === false ? 0 : 2;
  let range = 3.5;
  let rangeRanked = false;
  if (econ.offersBounties === false) {
    range = 0;
  } else if (econ.bountyRange && econ.platform) {
    // Distinct peer programs (by id/handle/range) in the same group.
    const peers = new Map();
    const consider = (platform, rangeValue, key) => {
      if (platform !== econ.platform || !rangeValue) return;
      if (rangeValue.currency !== econ.bountyRange.currency) return;
      peers.set(key, rangeMetric(rangeValue));
    };
    for (const p of ctx.programs) {
      consider(p.platform, p.bountyRange, `p:${p.programId ?? p.programHandle ?? rangeMetric(p.bountyRange ?? { max: 0 })}`);
    }
    for (const a of ctx.assets) {
      consider(a.platform, a.bountyRange, `a:${a.programId ?? a.programHandle ?? a.identifier}`);
    }
    if (ctx.huntProgram) consider(ctx.huntProgram.platform, ctx.huntProgram.bountyRange, 'hunt');
    const metrics = [...peers.values()];
    const mine = rangeMetric(econ.bountyRange);
    if (!metrics.includes(mine)) metrics.push(mine);
    const lo = Math.min(...metrics);
    const hi = Math.max(...metrics);
    if (metrics.length >= 2 && hi > lo) {
      range = 7 * ((mine - lo) / (hi - lo));
      rangeRanked = true;
    }
  }
  return { points: eligible + offers + range, eligible, offers, range, rangeRanked };
}

// ---------------------------------------------------------------------------
// Surface / actor
// ---------------------------------------------------------------------------

const SENSITIVE_CATEGORIES = [
  ['admin', /admin|manage|internal|debug|console/],
  ['auth', /auth|login|oauth|sso|token|password|session|mfa|otp/],
  ['payment', /pay|billing|checkout|invoice|wallet|transfer|order/],
  ['account', /account|profile|user|settings|member/],
  ['file', /upload|file|download|export|import|attachment/],
  ['api', /api|graphql|webhook|v\d+\b/],
];

function surfacePoints(ctx, host, identifier, assetType, inline = null) {
  const type = assetType ?? (isObj(inline) ? inline.assetType : null);
  const typePoints = type === 'api' ? 5
    : type === 'url' ? 4
      : type === 'wildcard' ? 3
        : type ? 2 : 3; // explicit other type 2, unknown neutral 3
  const endpoints = host ? (ctx.endpointsByHost.get(host) ?? []) : [];
  let endpointCount = endpoints.length;
  const inlineCount = isObj(inline) && Number.isFinite(inline.endpointCount) ? inline.endpointCount : null;
  if (inlineCount !== null) endpointCount = Math.max(endpointCount, inlineCount);
  const richness = Math.min(4, Math.log2(1 + endpointCount));
  const haystacks = [...endpoints, pathOf(identifier ?? '')];
  const categories = new Set(isObj(inline) && Array.isArray(inline.categories) ? inline.categories.map(slug) : []);
  for (const [name, re] of SENSITIVE_CATEGORIES) {
    if (haystacks.some((h) => re.test(h))) categories.add(name);
  }
  const sensitive = Math.min(3, categories.size * 0.75);
  return { points: Math.min(12, typePoints + richness + sensitive), typePoints, richness, sensitive };
}

function actorPoints(family, actor, playbookId = null) {
  const matrix = ACTOR_MATRIX[canonicalFamily(playbookId ?? family)] ?? ACTOR_MATRIX.general;
  if (actor) return matrix[normalizeActor(actor)] ?? 6;
  // No actor named (coverage item / lead): potential is the best actor, -1.
  return Math.max(...Object.values(matrix)) - 1;
}

// ---------------------------------------------------------------------------
// Signals + penalties
// ---------------------------------------------------------------------------

const decay = (ctx, at, halfLifeDays) => {
  if (ctx.now === null || at === null || at === undefined) return 0.7; // age unknown: mild
  const days = Math.max(0, (ctx.now - at) / 86400000);
  return Math.max(0.2, 0.5 ** (days / halfLifeDays));
};

/** Family match factor: exact playbook/family 1, same canonical family 0.6, host-only 0.35. */
function familyFactor(signalFamily, candidateFamily, candidatePlaybook) {
  if (!signalFamily) return 0.35;
  if (candidatePlaybook && signalFamily === candidatePlaybook) return 1;
  if (signalFamily === candidateFamily) return 1;
  if (canonicalFamily(signalFamily) === canonicalFamily(candidatePlaybook ?? candidateFamily)) return 0.6;
  return 0.35;
}

const severityBonus = (sev) => (Object.assign(Object.create(null), { critical: 4, high: 3, medium: 2, low: 1, info: 0, none: 0 })[sev] ?? 0);

/**
 * Positive signals for a candidate, deduplicated by
 * source+host+family+target, combined strongest + 25% of the rest, cap 16.
 */
function signalPoints(ctx, cand) {
  const entries = [];
  const push = (value, reason, key) => {
    if (value > 0) entries.push({ value, reason, key });
  };
  const hostMatch = (h) => Boolean(cand.host && h && h === cand.host);

  for (const lead of ctx.boardLeads) {
    if (!hostMatch(lead.host)) continue;
    if (['refuted', 'dropped'].includes(lead.status)) continue;
    const base = Object.assign(Object.create(null), { escalated: 9, chained: 8, assigned: 7, open: 6, confirmed: 10 })[lead.status] ?? 0;
    if (!base) continue;
    const value = (base + (lead.hasEvidence ? 3 : 0) + severityBonus(lead.severityGuess))
      * familyFactor(lead.playbookId ?? lead.family, cand.family, cand.playbookId);
    push(value, 'board-lead', `board|${lead.host}|${lead.playbookId ?? lead.family ?? ''}|${lead.path}`);
  }
  for (const lead of ctx.extractedLeads) {
    if (lead.status !== 'open' || !hostMatch(lead.host)) continue;
    if (cand.selfLeadId && lead.id === cand.selfLeadId) continue;
    const kindBase = Object.assign(Object.create(null), { 'api-key': 10, endpoint: 8, param: 7, hypothesis: 6, comment: 5, url: 4 })[lead.kind] ?? 4;
    const priorityBonus = lead.priority === 1 ? 3 : lead.priority === 2 ? 1.5 : 0;
    const exactPath = cand.path && cand.path !== '/' && lead.path === cand.path;
    const value = exactPath ? kindBase + priorityBonus + 3 : (kindBase + priorityBonus) * 0.55;
    push(value, 'extracted-lead', `extracted|${lead.host}|${lead.kind}|${lead.path}`);
  }
  for (const hyp of ctx.hypotheses) {
    if (hyp.status !== 'open' || !hostMatch(hyp.host)) continue;
    const exact = cand.path && cand.path !== '/' && hyp.path === cand.path;
    const value = ((exact ? 9 : 6) + severityBonus(hyp.severity))
      * familyFactor(hyp.family, cand.family, cand.playbookId);
    push(value, 'open-hypothesis', `hypothesis|${hyp.host}|${hyp.family ?? ''}|${hyp.path}`);
  }
  for (const f of ctx.findings) {
    if (!hostMatch(f.host)) continue;
    const base = Object.assign(Object.create(null), { 'evidence-verified': 12, 'evidence-candidate': 10, 'legacy-verified': 8, suspected: 5 })[f.verificationClass] ?? 5;
    const value = (base + severityBonus(f.severity))
      * familyFactor(f.family, cand.family, cand.playbookId);
    push(value, 'finding-chain', `finding|${f.host}|${f.family ?? ''}|${f.path}`);
  }
  for (const d of ctx.differentialHints) {
    if (!hostMatch(d.host)) continue;
    push(11 * familyFactor(d.family, cand.family, cand.playbookId),
      'differential-hint', `differential|${d.host}|${d.family}|${d.path}`);
  }
  for (const act of ctx.coverageActivity) {
    if (!hostMatch(act.host)) continue;
    if (act.differentialHint) {
      push(11 * familyFactor(act.family ?? 'access-control', cand.family, cand.playbookId),
        'differential-hint', `differential|${act.host}|${act.family ?? 'access-control'}|`);
    }
    if (act.tool === 'get_playbook' && act.playbookId) {
      const matches = cand.playbookId
        ? act.playbookId === cand.playbookId
        : canonicalFamily(act.playbookId) === canonicalFamily(cand.family);
      if (matches) push(3, 'playbook-consulted', `consulted|${act.host}|${act.playbookId}|`);
    }
  }
  // Dedup: keep the strongest per key, then strongest + 25% of the rest.
  const byKey = new Map();
  for (const e of entries) {
    if (!byKey.has(e.key) || byKey.get(e.key).value < e.value) byKey.set(e.key, e);
  }
  const sorted = [...byKey.values()].sort((a, b) => b.value - a.value || a.key.localeCompare(b.key));
  if (!sorted.length) return { points: 0, reasons: [] };
  const total = sorted[0].value + 0.25 * sorted.slice(1).reduce((n, e) => n + e.value, 0);
  return { points: Math.min(16, total), reasons: sorted.map((e) => e.reason) };
}

/**
 * Penalties (cap 16, never exclude): age-decayed refuted/dropped work,
 * failed retest/blind, duplicate/not-applicable/informative submission
 * history (+ program duplicate rate), governor backoff/strikes/no tokens.
 */
function penaltyPoints(ctx, cand, econ) {
  const entries = [];
  const push = (value, reason, key) => {
    if (value > 0) entries.push({ value, reason, key });
  };
  const hostMatch = (h) => Boolean(cand.host && h && h === cand.host);

  for (const lead of ctx.boardLeads) {
    if (!hostMatch(lead.host)) continue;
    if (lead.status === 'refuted') push(6 * decay(ctx, lead.at, 30) * familyFactor(lead.playbookId ?? lead.family, cand.family, cand.playbookId), 'recent-refutation', `board-refuted|${lead.host}|${lead.path}`);
    if (lead.status === 'dropped') push(4 * decay(ctx, lead.at, 30) * familyFactor(lead.playbookId ?? lead.family, cand.family, cand.playbookId), 'recent-refutation', `board-dropped|${lead.host}|${lead.path}`);
  }
  for (const lead of ctx.extractedLeads) {
    if (lead.status !== 'dropped' || !hostMatch(lead.host)) continue;
    push(4 * decay(ctx, lead.droppedAt ?? lead.at, 30), 'recent-refutation', `extracted-dropped|${lead.host}|${lead.kind}|${lead.path}`);
  }
  for (const hyp of ctx.hypotheses) {
    if (!hostMatch(hyp.host)) continue;
    if (hyp.status === 'refuted') push(6 * decay(ctx, hyp.at, 30) * familyFactor(hyp.family, cand.family, cand.playbookId), 'recent-refutation', `hyp-refuted|${hyp.host}|${hyp.path}`);
    if (hyp.status === 'dropped') push(4 * decay(ctx, hyp.at, 30) * familyFactor(hyp.family, cand.family, cand.playbookId), 'recent-refutation', `hyp-dropped|${hyp.host}|${hyp.path}`);
  }
  for (const f of ctx.findings) {
    if (!hostMatch(f.host)) continue;
    const factor = familyFactor(f.family, cand.family, cand.playbookId);
    if (['failed', 'not-reproduced', 'error'].includes(f.retestOutcome)) {
      push(7 * decay(ctx, f.at, 45) * factor, 'recent-refutation', `retest|${f.host}|${f.path}`);
    }
    if (f.blindOutcome === 'failed') push(6 * decay(ctx, f.at, 45) * factor, 'recent-refutation', `blind|${f.host}|${f.path}`);
    if (f.blindOutcome === 'blocked') push(3 * decay(ctx, f.at, 45) * factor, 'recent-refutation', `blind-blocked|${f.host}|${f.path}`);
  }
  let programTotal = 0;
  let programBad = 0;
  for (const s of ctx.submissions) {
    const sameProgram = econ.programId && s.programId && String(s.programId) === String(econ.programId);
    if (sameProgram) {
      programTotal += 1;
      if (['duplicate', 'not-applicable'].includes(s.platformState)) programBad += 1;
    }
    if (!hostMatch(s.host) && !sameProgram) continue;
    const base = Object.assign(Object.create(null), { duplicate: 6, 'not-applicable': 5, informative: 3, spam: 6 })[s.platformState] ?? 0;
    if (base) push(base * decay(ctx, s.at, 90), 'submission-history', `submission|${s.host || s.programId}|${s.platformState}`);
  }
  if (programTotal >= 3 && programBad > 0) {
    push(6 * (programBad / programTotal), 'submission-history', `dup-rate|${econ.programId}`);
  }
  const gov = cand.host ? ctx.governorHosts.get(cand.host) : null;
  if (gov) {
    const backedOff = ctx.now !== null
      ? gov.blockedUntil > ctx.now
      : gov.blockedUntil > 0 && gov.updatedAt !== null && gov.blockedUntil > gov.updatedAt;
    if (backedOff) push(8, 'governor-backoff', `gov-backoff|${cand.host}`);
    if (gov.strikes > 0) push(Math.min(6, gov.strikes * 2), 'governor-backoff', `gov-strikes|${cand.host}`);
    if (gov.tokens !== null && gov.tokens < 1) push(4, 'governor-backoff', `gov-tokens|${cand.host}`);
  }
  const byKey = new Map();
  for (const e of entries) {
    if (!byKey.has(e.key) || byKey.get(e.key).value < e.value) byKey.set(e.key, e);
  }
  const sorted = [...byKey.values()].sort((a, b) => b.value - a.value || a.key.localeCompare(b.key));
  if (!sorted.length) return { points: 0, reasons: [] };
  const total = sorted[0].value + 0.25 * sorted.slice(1).reduce((n, e) => n + e.value, 0);
  return { points: Math.min(16, total), reasons: sorted.map((e) => e.reason) };
}

// ---------------------------------------------------------------------------
// Scoring core
// ---------------------------------------------------------------------------

function coverageGapPoints(ctx, cand) {
  let unresolved = Number.isFinite(cand.unresolved) ? cand.unresolved : null;
  let total = Number.isFinite(cand.total) ? cand.total : null;
  if ((unresolved === null || total === null) && cand.assetKey) {
    const known = ctx.coverageByAsset.get(cand.assetKey) ?? ctx.coverageByAsset.get(cand.host);
    if (known) {
      unresolved = unresolved ?? known.unresolved;
      total = total ?? known.total;
    }
  }
  if (unresolved === null || !total) return 3; // unknown: neutral half
  return 6 * clamp(unresolved / total, 0, 1);
}

function assemble(parts, reasonCandidates) {
  const breakdown = {
    severity: round1(clamp(parts.severity, 0, 38)),
    program: round1(clamp(parts.program, 0, 18)),
    surface: round1(clamp(parts.surface, 0, 12)),
    actor: round1(clamp(parts.actor, 0, 8)),
    signal: round1(clamp(parts.signal, 0, 16)),
    coverageGap: round1(clamp(parts.coverageGap, 0, 6)),
    cost: round1(clamp(parts.cost, 0, 13)),
    penalty: round1(clamp(parts.penalty, 0, 16)),
  };
  const raw = breakdown.severity + breakdown.program + breakdown.surface
    + breakdown.actor + breakdown.signal + breakdown.coverageGap
    - breakdown.cost - breakdown.penalty;
  const seen = new Set();
  const reasons = [];
  for (const r of reasonCandidates) {
    if (!PRIORITY_REASONS.includes(r) || seen.has(r)) continue;
    seen.add(r);
    reasons.push(r);
    if (reasons.length >= 3) break;
  }
  return { score: round1(clamp(raw, 0, 100)), label: 'priority score', reasons, breakdown };
}

function reasonCandidatesFor({ severity, cap, program, econ, surface, actor, signal, coverageGap, cost, penalty }) {
  const out = [];
  out.push(...signal.reasons);
  if (penalty.points >= 4) out.push(...penalty.reasons);
  if (econ.eligibleForBounty === false) out.push('ineligible-asset');
  if (cap !== null && severity >= cap && cap <= 20) out.push('severity-capped');
  if (severity >= 26) out.push('severity-potential');
  if (econ.eligibleForBounty === true) out.push('bounty-eligible');
  if (program.rangeRanked && program.range >= 5) out.push('program-range');
  else if (econ.offersBounties === true) out.push('program-offers-bounties');
  if (econ.eligibleForBounty === null && econ.offersBounties === null) out.push('unknown-economics');
  if (surface.sensitive >= 1.5) out.push('sensitive-surface');
  if (surface.points >= 8) out.push('rich-surface');
  if (coverageGap >= 4.5) out.push('coverage-gap');
  if (actor >= 7) out.push('actor-fit');
  if (cost >= 9) out.push('high-cost');
  else if (cost <= 3) out.push('low-cost');
  return out;
}

function scoreCandidate(cand, ctx) {
  const econ = economicsFor(ctx, cand.host, cand.identifier, cand.inlineAsset);
  const cap = econ.capPoints;
  const severity = cap === null ? cand.severityBase : Math.min(cand.severityBase, cap);
  const program = programPoints(ctx, econ);
  const surface = surfacePoints(ctx, cand.host, cand.identifier, econ.assetType, cand.inlineAsset);
  const actor = actorPoints(cand.family, cand.actor, cand.playbookId);
  const signal = signalPoints(ctx, cand);
  const coverageGap = coverageGapPoints(ctx, cand);
  const penalty = penaltyPoints(ctx, cand, econ);
  const result = assemble(
    {
      severity, program: program.points, surface: surface.points, actor,
      signal: signal.points, coverageGap, cost: cand.cost, penalty: penalty.points,
    },
    reasonCandidatesFor({
      severity, cap, program, econ, surface, actor, signal, coverageGap,
      cost: cand.cost, penalty,
    }),
  );
  return result;
}

/** Score one frontier cell { assetKey, riskFamily, actor, status, ... }. */
export function scoreFrontierCell(cell, context) {
  try {
    const ctx = ensureContext(context);
    const c = isObj(cell) ? cell : {};
    const family = slug(c.riskFamily ?? c.family) || 'general';
    const table = FRONTIER_FAMILY_PRIORITY[family]
      ?? FRONTIER_FAMILY_PRIORITY[canonicalFamily(family)]
      ?? FRONTIER_FAMILY_PRIORITY.general;
    const assetKey = String(c.assetKey ?? c.asset ?? '');
    return scoreCandidate({
      host: hostOf(assetKey) || hostOf(c.asset),
      identifier: c.identifier ?? null,
      path: pathOf(assetKey),
      assetKey,
      family,
      playbookId: FRONTIER_FAMILY_PRIORITY[family] ? null
        : (PLAYBOOK_SEVERITY[family] !== undefined ? family : null),
      actor: c.actor ?? null,
      // Frontier families carry their own severity; a playbook id used as a
      // family uses the playbook override.
      severityBase: FRONTIER_FAMILY_PRIORITY[family]?.severity
        ?? PLAYBOOK_SEVERITY[family] ?? table.severity,
      cost: table.cost,
      unresolved: c.unresolvedForAsset ?? c.unresolved,
      total: c.totalForAsset ?? c.total,
      inlineAsset: c.assetMeta ?? null,
    }, ctx);
  } catch {
    return assemble({ severity: 14, program: 9.5, surface: 3, actor: 5, signal: 0, coverageGap: 3, cost: 6, penalty: 0 }, ['unknown-economics']);
  }
}

/** Score one coverage item { playbookId, asset, tools?, assetMeta? }. */
export function scoreCoverageItem(item, context) {
  try {
    const ctx = ensureContext(context);
    const it = isObj(item) ? item : {};
    const playbookId = slug(it.playbookId ?? it.playbook) || null;
    const family = canonicalFamily(playbookId ?? it.family);
    const expensive = arr(it.tools, 32).reduce(
      (n, t) => n + (EXPENSIVE_TOOLS[String(t)] ?? 0), 0);
    const cost = Math.min(13, (PLAYBOOK_COST[playbookId] ?? FRONTIER_FAMILY_PRIORITY[family]?.cost ?? 6)
      + Math.min(3, expensive));
    return scoreCandidate({
      host: hostOf(it.asset ?? it.identifier),
      identifier: it.asset ?? it.identifier ?? null,
      path: pathOf(it.asset ?? it.identifier ?? ''),
      assetKey: it.asset ?? it.identifier ?? null,
      family,
      playbookId,
      actor: null, // actor potential (best actor - 1)
      severityBase: PLAYBOOK_SEVERITY[playbookId]
        ?? FRONTIER_FAMILY_PRIORITY[family]?.severity ?? 14,
      cost,
      unresolved: it.unresolvedForAsset ?? it.unresolved,
      total: it.totalForAsset ?? it.total,
      inlineAsset: it.assetMeta ?? null,
    }, ctx);
  } catch {
    return assemble({ severity: 14, program: 9.5, surface: 3, actor: 5, signal: 0, coverageGap: 3, cost: 6, penalty: 0 }, ['unknown-economics']);
  }
}

const LEAD_KIND_PRIORITY = Object.freeze(Object.assign(Object.create(null), {
  'api-key': { severity: 30, cost: 4, family: 'info-disclosure' },
  endpoint: { severity: 24, cost: 5, family: 'api-exposure' },
  param: { severity: 26, cost: 6, family: 'injection' },
  comment: { severity: 18, cost: 3, family: 'info-disclosure' },
  url: { severity: 14, cost: 4, family: 'general' },
  hypothesis: { severity: 20, cost: 6, family: 'general' },
}));

/**
 * Score one extracted lead. The priority score carries kind/priority signal
 * plus bounded program economics; orderingScore adds the ageing bonus
 * (1/day, cap 12) on top — failure penalties are already subtracted inside
 * the score, so a repeatedly-refuted host sinks instead of ageing upward.
 */
export function scoreExtractedLead(lead, context) {
  try {
    const ctx = ensureContext(context);
    const l = isObj(lead) ? lead : {};
    const kind = slug(l.kind) || 'url';
    const table = LEAD_KIND_PRIORITY[kind] ?? LEAD_KIND_PRIORITY.url;
    const target = targetOf(l);
    const result = scoreCandidate({
      host: hostOf(target),
      identifier: null,
      path: pathOf(target),
      assetKey: target,
      family: table.family,
      playbookId: null,
      actor: null,
      severityBase: table.severity,
      cost: table.cost,
      selfLeadId: l.id != null ? String(l.id) : null,
      inlineAsset: l.assetMeta ?? null,
    }, ctx);
    // The lead itself is a signal: kind + explicit priority.
    const kindSignal = Object.assign(Object.create(null), { 'api-key': 10, endpoint: 8, param: 7, hypothesis: 6, comment: 5, url: 4 })[kind] ?? 4;
    const prioritySignal = l.priority === 1 ? 3 : l.priority === 2 ? 1.5 : 0;
    const signal = Math.min(16, Math.max(result.breakdown.signal, kindSignal + prioritySignal)
      + (result.breakdown.signal > 0 ? 0.25 * Math.min(result.breakdown.signal, kindSignal) : 0));
    const breakdown = { ...result.breakdown, signal: round1(signal) };
    const raw = breakdown.severity + breakdown.program + breakdown.surface
      + breakdown.actor + breakdown.signal + breakdown.coverageGap
      - breakdown.cost - breakdown.penalty;
    const score = round1(clamp(raw, 0, 100));
    const at = timeMs(l.at ?? l.createdAt);
    const ageDays = ctx.now !== null && at !== null ? Math.max(0, (ctx.now - at) / 86400000) : 0;
    const ageBonus = round1(Math.min(12, Math.floor(ageDays)));
    const reasons = [...result.reasons];
    if (ageBonus >= 3 && !reasons.includes('ageing-lead')) {
      reasons.splice(Math.min(2, reasons.length), 0, 'ageing-lead');
    }
    return {
      score,
      label: 'priority score',
      reasons: reasons.slice(0, 3),
      breakdown,
      ageBonus,
      orderingScore: round1(clamp(score + ageBonus, 0, 112)),
    };
  } catch {
    const base = assemble({ severity: 14, program: 9.5, surface: 3, actor: 5, signal: 4, coverageGap: 3, cost: 4, penalty: 0 }, ['unknown-economics']);
    return { ...base, ageBonus: 0, orderingScore: base.score };
  }
}

/**
 * Static (pre-freeze) asset priority: program economics (0..18) + severity
 * cap (0..12, unknown neutral 6) + asset type (0..5). Dynamic signals,
 * penalties and coverage never enter here, so checklist/frontier membership
 * is decided on program value alone and cannot drift mid-hunt.
 */
export function staticAssetPriority(asset, context) {
  try {
    const ctx = ensureContext(context);
    const normalized = normalizeScopeAsset(isObj(asset) ? asset : {});
    if (!normalized) {
      return { score: 0, label: 'priority score', reasons: ['unknown-economics'], breakdown: { program: 0, severityCap: 0, surfaceType: 0 } };
    }
    const econ = economicsFor(ctx, normalized.host, normalized.identifier, normalized);
    // Prefer the asset's own economics over a same-host match's.
    const own = {
      ...econ,
      eligibleForBounty: normalized.eligibleForBounty ?? econ.eligibleForBounty,
      offersBounties: normalized.offersBounties ?? econ.offersBounties,
      bountyRange: normalized.bountyRange ?? econ.bountyRange,
      platform: normalized.platform ?? econ.platform,
      programId: normalized.programId ?? econ.programId,
    };
    const program = programPoints(ctx, own);
    const cap = capPoints(normalized.maxSeverity, normalized.eligibleForBounty);
    const severityCap = cap === null ? 6 : (cap / 38) * 12;
    const type = normalized.assetType;
    const surfaceType = type === 'api' ? 5 : type === 'url' ? 4 : type === 'wildcard' ? 3 : type ? 2 : 3;
    const reasons = [];
    if (own.eligibleForBounty === false) reasons.push('ineligible-asset');
    else if (own.eligibleForBounty === true) reasons.push('bounty-eligible');
    if (program.rangeRanked && program.range >= 5) reasons.push('program-range');
    else if (own.offersBounties === true) reasons.push('program-offers-bounties');
    if (cap !== null && cap <= 10) reasons.push('severity-capped');
    else if (cap !== null && cap >= 30) reasons.push('severity-potential');
    if (own.eligibleForBounty === null && own.offersBounties === null) reasons.push('unknown-economics');
    return {
      score: round1(program.points + severityCap + surfaceType),
      label: 'priority score',
      reasons: reasons.slice(0, 3),
      breakdown: {
        program: round1(program.points),
        severityCap: round1(severityCap),
        surfaceType: round1(surfaceType),
      },
    };
  } catch {
    return { score: 0, label: 'priority score', reasons: ['unknown-economics'], breakdown: { program: 0, severityCap: 0, surfaceType: 0 } };
  }
}

// ---------------------------------------------------------------------------
// Ordering: fairness tuple + interleave
// ---------------------------------------------------------------------------

function candidateFields(c) {
  const o = isObj(c) ? c : {};
  const priority = isObj(o.priority) ? o.priority : o;
  const breakdown = isObj(priority.breakdown) ? priority.breakdown : {};
  return {
    statusTier: Number.isFinite(o.statusTier) ? o.statusTier
      : o.status === 'untested' ? 0
        : o.status === 'blocked' || o.status === 'skipped' ? 1 : 0,
    accounted: Number.isFinite(o.accountedCount) ? o.accountedCount
      : Number.isFinite(o.resolvedCount) ? o.resolvedCount : 0,
    score: Number.isFinite(priority.score) ? priority.score
      : Number.isFinite(o.priorityScore) ? o.priorityScore : 0,
    severity: Number.isFinite(breakdown.severity) ? breakdown.severity : 0,
    signal: Number.isFinite(breakdown.signal) ? breakdown.signal : 0,
    cost: Number.isFinite(breakdown.cost) ? breakdown.cost : 0,
    asset: String(o.assetKey ?? o.asset ?? o.identifier ?? ''),
    family: String(o.riskFamily ?? o.playbookId ?? o.family ?? ''),
    actor: ACTOR_ORDER[normalizeActor(o.actor)] ?? 0,
    key: String(o.key ?? o.id ?? ''),
  };
}

/**
 * Fairness-first comparison shared by frontier and coverage candidates:
 * status tier (untested before legacy reason-less closes), then
 * accounted/resolved count for the asset ascending (least-covered first —
 * no asset monopolises the nudge), then priority score, severity and
 * signal descending, cost ascending, and deterministic asset / family /
 * actor / key tiebreaks.
 */
export function comparePriorityCandidates(a, b) {
  const x = candidateFields(a);
  const y = candidateFields(b);
  return x.statusTier - y.statusTier
    || x.accounted - y.accounted
    || y.score - x.score
    || y.severity - x.severity
    || y.signal - x.signal
    || x.cost - y.cost
    || x.asset.localeCompare(y.asset)
    || x.family.localeCompare(y.family)
    || x.actor - y.actor
    || x.key.localeCompare(y.key);
}

/**
 * Round-robin interleave by asset, preserving within-asset order and
 * first-appearance asset order. Applied before slicing a candidate list so
 * the visible head always spans assets instead of marching one asset.
 */
export function interleaveByAsset(candidates, keyOf = null) {
  const list = Array.isArray(candidates) ? candidates : [];
  const keyFn = typeof keyOf === 'function'
    ? keyOf
    : (c) => String(c?.assetKey ?? c?.asset ?? c?.identifier ?? c?.host ?? '');
  const groups = new Map();
  for (const item of list) {
    let key;
    try { key = String(keyFn(item) ?? ''); } catch { key = ''; }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  const queues = [...groups.values()];
  const out = [];
  let remaining = list.length;
  while (remaining > 0) {
    for (const queue of queues) {
      if (!queue.length) continue;
      out.push(queue.shift());
      remaining -= 1;
    }
  }
  return out;
}
