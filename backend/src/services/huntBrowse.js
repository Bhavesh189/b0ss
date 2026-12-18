/**
 * Browse-first mandatory phase (Cycle 19).
 *
 * Bhavesh's spec: at hunt start B0SS first browses the whole target like
 * a real human user — what the site does, its features and flows — and
 * only then attacks. This module is the pure, code-enforced state for
 * that phase: graph.browseFirst, per in-scope web asset ("host entry"),
 * with pages/flows/blocked/waiver accounting.
 *
 * Honesty rules (Cycles 8/14/16 pattern): a page/flow only counts toward
 * the gate when it is TOOL-derived — auto-ingested from a settled
 * read-only tool round, or recorded with a captured evidenceRef the tool
 * layer hash-verified against the same host. Model-claimed browse is
 * stored (provenance 'claimed', visible to the manager) and satisfies
 * nothing. Completion is computed here from recorded facts, never from
 * a model's "I browsed it" summary.
 *
 * Safety: browsing is read-only navigation (GET/HEAD). State-changing
 * methods are refused as browse observations; the tool layer additionally
 * gates attack tools while browse-first is unaccounted. Stored titles /
 * snippets are redacted (secrets + PII), truncated, and never page
 * bodies. URL patterns strip ids, query values and secret segments, so
 * dedup is by canonical pattern and credentials never persist.
 *
 * Bounds (1 GB VM): hosts/pages/flows/blocked are capped; attempts per
 * host are bounded so a stalled browse closes blocked with a recorded
 * reason instead of trapping the hunt forever.
 */
import crypto from 'node:crypto';
import { errors } from '../lib/errors.js';
import { isSecretPathSegment, redactSecrets } from '../lib/redact.js';

export const BROWSE_VERSION = 1;

export const BROWSE_CAPS = Object.freeze({
  hosts: 12,
  pagesPerHost: 60,
  flowsPerHost: 40,
  blockedPerHost: 20,
  totalPages: 240,
  totalFlows: 160,
  linksPerPage: 24,
  formsPerPage: 12,
  apisPerPage: 24,
  evidenceRefsPerPage: 4,
  // Bounded browse budget: distinct tool patterns that satisfy a host,
  // and attempts after which a stalled host closes blocked (recorded).
  minToolPages: 3,
  maxAttemptsPerHost: 3,
  maxEpochs: 2,
  estTokensPerHost: 6000,
});

export const FLOW_KINDS = [
  'auth', 'password-reset', 'search', 'cart', 'checkout', 'payment',
  'profile', 'account', 'upload', 'download', 'admin', 'form', 'api',
  'content', 'comment', 'redirect', 'import-export', 'settings',
  'other', 'none',
];

export const WAIVER_BASES = [
  'api-only', 'no-web-ui', 'unreachable', 'botwall', 'login-wall',
  'user-skip', 'non-web-asset',
];

export const BLOCKED_REASONS = [
  'login-wall', 'captcha', 'botwall', 'unreachable', 'rate-limited',
  'forbidden', 'server-error', 'redirect-out-of-scope', 'no-credentials',
  'attempts-exhausted', 'other',
];

const clean = (v, max = 500) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const asArray = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
/**
 * Side-effect GETs (Cycle O): a GET is not automatically read-only.
 * /logout, /items/3/delete, /unsubscribe?token=..., ?action=delete and
 * _method=DELETE all mutate on a plain navigation — exactly what
 * browse-first must never do while "just looking around" (it can log
 * the hunter out, delete target data, or consume a one-time token).
 * Conservative verb-token match on path segments + action-style query
 * params. False positives only delay the URL until browse-first is
 * accounted and it becomes a deliberate testing action.
 */
const SIDE_EFFECT_VERBS = new Set([
  'logout', 'signout', 'delete', 'destroy', 'remove', 'unsubscribe',
  'deactivate', 'deregister', 'approve', 'reject', 'redeem', 'unfollow',
  'follow', 'like', 'unlike', 'vote', 'upvote', 'downvote', 'join',
  'leave', 'cancel', 'revoke', 'disable', 'enable', 'activate', 'claim',
  'accept', 'decline', 'block', 'unblock', 'archive', 'trash', 'purge',
  'buy', 'pay', 'confirm', 'verify',
]);
export function sideEffectGetReason(rawUrl) {
  let url;
  try { url = new URL(String(rawUrl ?? ''), 'https://browse.invalid/'); } catch { return null; }
  const methodOverride = url.searchParams.get('_method') ?? url.searchParams.get('method');
  if (methodOverride && !['GET', 'HEAD', 'OPTIONS'].includes(methodOverride.toUpperCase())) {
    return `method override _method=${methodOverride.toUpperCase()}`;
  }
  for (const key of ['action', 'do', 'op', 'operation']) {
    const value = (url.searchParams.get(key) ?? '').toLowerCase();
    const tokens = value.split(/[^a-z]+/).filter(Boolean);
    const verb = tokens.find((t) => SIDE_EFFECT_VERBS.has(t));
    if (verb) return `query ${key}=${value} performs "${verb}"`;
  }
  for (const key of url.searchParams.keys()) {
    if (SIDE_EFFECT_VERBS.has(key.toLowerCase())) return `query parameter "${key}" triggers a state change`;
  }
  // confirm/verify only mutate when they carry a one-time token/code;
  // a bare /verify page is a form view and stays browsable.
  const hasToken = ['token', 'code', 'key', 'signature', 'sig'].some((k) => url.searchParams.has(k));
  for (const segment of url.pathname.split('/').filter(Boolean)) {
    let decoded = segment;
    try { decoded = decodeURIComponent(segment); } catch { /* keep raw */ }
    const tokens = decoded.toLowerCase().replace(/\.[a-z0-9]{1,8}$/, '').split(/[^a-z]+/).filter(Boolean);
    // Compounds: sign-out / log-out / delete-account join to a verb.
    if (tokens.length > 1 && SIDE_EFFECT_VERBS.has(tokens.join(''))) {
      return `path segment "${decoded}" performs "${tokens.join('')}"`;
    }
    for (const token of tokens) {
      if (!SIDE_EFFECT_VERBS.has(token)) continue;
      if ((token === 'confirm' || token === 'verify') && !hasToken && tokens.length === 1) continue;
      return `path segment "${decoded}" performs "${token}"`;
    }
  }
  return null;
}

const nowIso = (at) => {
  const d = at ? new Date(at) : new Date();
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
};
const hash = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');

/** Concrete reason (shared bar with huntPlan.concreteReason, kept local
 * to avoid a huntPlan <-> huntBrowse import cycle). */
export function browseConcreteReason(value, min = 40) {
  const text = clean(value, 500);
  return text.length >= min && !/^(n\/?a|none|done|hard|blocked|skipped|no|yes|ok)[.! ]*$/i.test(text);
}

/**
 * Sanitise stored browse text: secrets + PII redacted, control/markdown
 * breakers stripped, truncated. Page bodies are never stored — titles
 * and one-line snippets only, and even those are treated as untrusted
 * target text everywhere they are rendered (framed in briefs).
 */
export function sanitizeBrowseText(value, max = 160) {
  let text = redactSecrets(String(value ?? ''));
  text = text
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\b(?:\+?\d[\s-]?){10,15}\b/g, '[phone]')
    .replace(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, '[card]')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, max);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_RE = /^[0-9a-f]{16,}$/i;
const TOKEN_RE = /^[A-Za-z0-9_-]{24,}$/;

function templateSegment(segment, prevSegment = '') {
  const seg = String(segment ?? '');
  if (!seg) return seg;
  if (isSecretPathSegment(seg, prevSegment)) return '{secret}';
  const dot = seg.lastIndexOf('.');
  const stem = dot > 0 ? seg.slice(0, dot) : seg;
  const ext = dot > 0 && /^[a-z0-9]{1,8}$/i.test(seg.slice(dot + 1)) ? seg.slice(dot) : '';
  const base = ext ? stem : seg;
  if (UUID_RE.test(base)) return `{uuid}${ext}`;
  if (/^\d+$/.test(base)) return `{id}${ext}`;
  if (HEX_RE.test(base)) return `{hex}${ext}`;
  if (TOKEN_RE.test(base) && /\d/.test(base) && /[a-z]/i.test(base)) return `{token}${ext}`;
  return seg.length > 64 ? `${seg.slice(0, 64)}…` : seg;
}

/**
 * Canonical browse pattern for a URL: host + templated path + sorted
 * query parameter NAMES (values dropped — they carry tokens/PII).
 * Returns null for non-http(s) / hostless / credential-bearing URLs
 * (userinfo is a credential, never stored or browsed as-is).
 */
export function canonicalBrowsePattern(input) {
  const raw = clean(input, 600);
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw.includes('://') ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return null;
  const parts = url.pathname.split('/').filter(Boolean).slice(0, 24);
  let prev = '';
  const templated = parts.map((p) => {
    let decoded = p;
    try { decoded = decodeURIComponent(p); } catch { /* keep raw */ }
    const out = templateSegment(decoded, prev);
    prev = decoded;
    return out;
  });
  const pathTemplate = templated.length ? `/${templated.join('/')}` : '/';
  const params = [...new Set([...url.searchParams.keys()]
    .map((k) => (isSecretPathSegment(k) ? '{param}' : k.slice(0, 64))))]
    .sort().slice(0, 32);
  const pattern = `${host}${pathTemplate}${params.length ? `?${params.join('&')}` : ''}`;
  return {
    host,
    port: url.port ? Number(url.port) : null,
    scheme: url.protocol.replace(':', ''),
    pathTemplate,
    params,
    pattern,
    assetKey: pathTemplate === '/' && !params.length ? `host:${host}` : `endpoint:${pattern}`,
    depth: templated.length,
  };
}

/** Deterministic flow classification from path/title/form signals. */
export function classifyFlows({ url = '', title = '', forms = [] } = {}) {
  const text = `${String(url).toLowerCase()} ${String(title).toLowerCase()}`;
  const kinds = new Set();
  const has = (re) => re.test(text);
  if (has(/login|signin|sign-in|auth|oauth|sso|register|signup|sign-up/)) kinds.add('auth');
  if (has(/password|reset|forgot|recover/)) kinds.add('password-reset');
  if (has(/search|[?&](q|query|search)(?=[=&\s]|$)/)) kinds.add('search');
  if (has(/cart|basket/)) kinds.add('cart');
  if (has(/checkout/)) kinds.add('checkout');
  if (has(/pay|billing|invoice|wallet|upi|card/)) kinds.add('payment');
  if (has(/profile|account|dashboard|settings|preferences/)) kinds.add('profile');
  if (has(/upload|import|attach/)) kinds.add('upload');
  if (has(/download|export|file|document|attachment/)) kinds.add('download');
  if (has(/admin|manage|console|internal|staff/)) kinds.add('admin');
  if (has(/\/api\/|graphql|rest|webhook/)) kinds.add('api');
  if (has(/comment|review|post|blog|article|feed|forum/)) kinds.add('content');
  if (has(/redirect|return|next=|continue=|callback/)) kinds.add('redirect');
  for (const form of asArray(forms)) {
    const ftext = `${String(form?.action ?? '').toLowerCase()} ${(asArray(form?.fields).join(' ')).toLowerCase()}`;
    if (/password|passwd/.test(ftext)) kinds.add('auth');
    if (/search|query|\bq\b/.test(ftext)) kinds.add('search');
    if (/file|upload|attach/.test(ftext)) kinds.add('upload');
    if (/card|pay|amount|price|quantity|coupon/.test(ftext)) kinds.add('payment');
    if (/email|name|address|phone/.test(ftext)) kinds.add('form');
  }
  if (asArray(forms).length && !kinds.size) kinds.add('form');
  return [...kinds].filter((k) => FLOW_KINDS.includes(k));
}

// ---------------------------------------------------------------------------
// State shape
// ---------------------------------------------------------------------------

export function emptyBrowseFirst() {
  return {
    version: BROWSE_VERSION,
    required: false,
    status: 'not-required', // pending|in-progress|complete|waived|blocked|not-required|grandfathered
    hosts: {}, // hostKey -> host entry
    hostOrder: [],
    // Cycle 27: hosts beyond the cap are recorded, never silently
    // dropped; accounted hosts archive so overflow rotates in.
    overflowHosts: [], // [{key, asset, assetType}] waiting for a slot
    archivedHosts: [], // [{key, asset, status}] accounted + rotated out
    userSkip: false,
    budget: {
      minToolPages: BROWSE_CAPS.minToolPages,
      maxAttemptsPerHost: BROWSE_CAPS.maxAttemptsPerHost,
      maxEpochs: BROWSE_CAPS.maxEpochs,
      estTokensPerHost: BROWSE_CAPS.estTokensPerHost,
    },
    createdAt: null,
    updatedAt: null,
    completedAt: null,
  };
}

function emptyHostEntry({ key, asset, assetType = 'url', wildcard = false, seedPattern = null, at = null }) {
  return {
    key,
    asset: clean(asset, 300),
    assetType: clean(assetType, 40) || 'url',
    wildcard: wildcard === true,
    seedPattern: seedPattern ?? null,
    status: 'pending', // pending|in-progress|complete|waived|blocked
    pages: [], // {pattern, assetKey, actor, provenance, status, title, forms, links, apis, evidenceRefs, visits, firstSeenAt, lastSeenAt}
    flows: [], // {id, kind, pattern, assetKey, actor, provenance, evidenceRefs, firstSeenAt, lastSeenAt}
    blocked: [], // {reason, pattern, actor, provenance, detail, at}
    inventory: null, // {exhausted, noFlows, reason, provenance, evidenceRefs, at}
    waiver: null, // {basis, reason, by, at, evidenceRefs}
    attempts: 0,
    epochs: [],
    lastAttemptAt: null,
    lastProgressAt: null,
    createdAt: nowIso(at),
    updatedAt: nowIso(at),
  };
}

/** Normalise a stored browseFirst document in place (caps enforced). */
export function ensureBrowseFirst(state) {
  const s = state && typeof state === 'object' ? state : emptyBrowseFirst();
  s.version = BROWSE_VERSION;
  s.required = s.required === true;
  if (!s.hosts || typeof s.hosts !== 'object' || Array.isArray(s.hosts)) s.hosts = {};
  if (!Array.isArray(s.hostOrder)) s.hostOrder = Object.keys(s.hosts);
  s.hostOrder = s.hostOrder.filter((k) => s.hosts[k]).slice(0, BROWSE_CAPS.hosts);
  for (const key of Object.keys(s.hosts)) {
    if (!s.hostOrder.includes(key)) delete s.hosts[key];
  }
  for (const host of Object.values(s.hosts)) {
    host.pages = asArray(host.pages).slice(0, BROWSE_CAPS.pagesPerHost);
    host.flows = asArray(host.flows).slice(0, BROWSE_CAPS.flowsPerHost);
    host.blocked = asArray(host.blocked).slice(-BROWSE_CAPS.blockedPerHost);
    host.attempts = Math.max(0, Math.round(Number(host.attempts) || 0));
    host.epochs = asArray(host.epochs).slice(-8);
  }
  if (!s.budget || typeof s.budget !== 'object') s.budget = emptyBrowseFirst().budget;
  s.userSkip = s.userSkip === true;
  s.overflowHosts = asArray(s.overflowHosts)
    .filter((h) => h && h.key && !s.hosts[h.key])
    .slice(0, 64)
    .map((h) => ({ key: clean(h.key, 320), asset: clean(h.asset, 300), assetType: clean(h.assetType, 40) || 'url' }));
  s.archivedHosts = asArray(s.archivedHosts)
    .filter((h) => h && h.key)
    .slice(-64)
    .map((h) => ({ key: clean(h.key, 320), asset: clean(h.asset, 300), status: clean(h.status, 30) || 'complete' }));
  recomputeBrowseStatus(s);
  return s;
}

function hostKeyForTarget(target) {
  const identifier = clean(target?.identifier ?? target?.asset ?? target, 300);
  if (!identifier) return null;
  const wildcard = /^(https?:\/\/)?\*\./i.test(identifier);
  const canon = canonicalBrowsePattern(identifier.replace(/^(https?:\/\/)?\*\./i, (m) => (m.includes('://') ? m.replace('*.', '') : '')));
  if (!canon) return null;
  // Asset-exact identity: scheme/port/path assets are distinct entries;
  // a bare host and its wildcard are distinct (apex != subdomains).
  const key = `${wildcard ? 'wildcard:' : ''}${identifier.toLowerCase()}`;
  return { key, identifier, wildcard, canon };
}

/**
 * Initialise (or extend) browse-first on a graph for a non-stop hunt.
 * Legacy hunts (graph already carries hunt activity, no browseFirst)
 * are grandfathered — old semantics, never trapped mid-hunt. A fresh
 * hunt with known web targets is required. Non-web assets never enter;
 * api assets enter but are waiver-eligible (api-only).
 * targets: [{identifier, assetType}] or identifier strings.
 */
export function ensureBrowseFirstIn(graph, {
  targets = [], required = true, legacyActivity = false,
  userSkip = false, at = null,
} = {}) {
  if (!graph || typeof graph !== 'object') return null;
  const ts = nowIso(at);
  if (graph.browseFirst && typeof graph.browseFirst === 'object') {
    const state = ensureBrowseFirst(graph.browseFirst);
    graph.browseFirst = state;
    if (userSkip && !state.userSkip) state.userSkip = true;
    // Scope can grow mid-hunt (program verified after start): new web
    // assets join as pending hosts while browse is still required and
    // not yet accounted; once accounted, a new host reopens the phase
    // only if it arrives before any attack intent was worked — the
    // caller passes legacyActivity for that case. Bounded by host cap.
    if (state.required && !legacyActivity) {
      addBrowseHosts(state, targets, ts);
    }
    archiveOverflowAsWaived(state);
    recomputeBrowseStatus(state, ts);
    return state;
  }
  const state = emptyBrowseFirst();
  state.createdAt = ts;
  state.updatedAt = ts;
  state.userSkip = userSkip === true;
  if (!required) {
    state.status = 'not-required';
    graph.browseFirst = state;
    return state;
  }
  if (legacyActivity) {
    state.required = false;
    state.status = 'grandfathered';
    graph.browseFirst = state;
    return state;
  }
  state.required = true;
  addBrowseHosts(state, targets, ts);
  archiveOverflowAsWaived(state);
  if (!state.hostOrder.length) {
    // Target not known yet: required, waiting for scope. The planner
    // emits no browse intent until a host exists; completion blocks
    // only once hosts are known (vacuous scope blocks separately).
    state.status = 'pending';
  }
  recomputeBrowseStatus(state, ts);
  graph.browseFirst = state;
  return state;
}

function archiveOverflowAsWaived(state) {
  if (!state.userSkip) return;
  for (const h of asArray(state.overflowHosts)) {
    state.archivedHosts.push({ key: h.key, asset: h.asset, status: 'waived' });
  }
  state.archivedHosts = asArray(state.archivedHosts).slice(-64);
  state.overflowHosts = [];
}

function addBrowseHosts(state, targets, ts) {
  state.overflowHosts = asArray(state.overflowHosts);
  state.archivedHosts = asArray(state.archivedHosts);
  const archivedKeys = new Set(state.archivedHosts.map((h) => h.key));
  const wanted = [];
  for (const target of asArray(targets)) {
    const assetType = clean(target?.assetType ?? 'url', 40) || 'url';
    if (!['url', 'wildcard', 'api'].includes(assetType)) continue;
    const parsed = hostKeyForTarget(target);
    if (!parsed || state.hosts[parsed.key] || archivedKeys.has(parsed.key)) continue;
    if (!wanted.some((w) => w.parsed.key === parsed.key)) wanted.push({ parsed, assetType });
  }
  // Rotation: a full window of accounted hosts archives (summary kept)
  // so overflow hosts enter instead of being silently dropped — the
  // browse analogue of the frontier rotation (Cycle 15/27).
  if (wanted.length && state.hostOrder.length >= BROWSE_CAPS.hosts
    && state.hostOrder.every((k) => browseHostAccounted(state.hosts[k], state.budget))) {
    for (const key of state.hostOrder) {
      const host = state.hosts[key];
      state.archivedHosts.push({ key, asset: host.asset, status: host.status });
      delete state.hosts[key];
    }
    state.archivedHosts = state.archivedHosts.slice(-64);
    state.hostOrder = [];
  }
  for (const { parsed, assetType } of wanted) {
    if (state.hostOrder.length >= BROWSE_CAPS.hosts) {
      if (!state.overflowHosts.some((h) => h.key === parsed.key)
        && state.overflowHosts.length < 64) {
        state.overflowHosts.push({ key: parsed.key, asset: parsed.identifier, assetType });
      }
      continue;
    }
    state.overflowHosts = state.overflowHosts.filter((h) => h.key !== parsed.key);
    state.hosts[parsed.key] = emptyHostEntry({
      key: parsed.key,
      asset: parsed.identifier,
      assetType,
      wildcard: parsed.wildcard,
      seedPattern: parsed.wildcard ? null : parsed.canon.pattern,
      at: ts,
    });
    state.hostOrder.push(parsed.key);
  }
}

/** Host entry a browsed URL belongs to (exact host, or wildcard subdomain). */
export function browseHostForUrl(state, url) {
  const canon = canonicalBrowsePattern(url);
  if (!canon || !state?.hosts) return null;
  for (const key of state.hostOrder ?? Object.keys(state.hosts)) {
    const host = state.hosts[key];
    if (!host) continue;
    const seed = canonicalBrowsePattern(String(host.asset).replace(/^(https?:\/\/)?\*\./i, (m) => (m.includes('://') ? m.replace('*.', '') : '')));
    if (!seed) continue;
    if (host.wildcard) {
      if (canon.host !== seed.host && canon.host.endsWith(`.${seed.host}`)) return host;
    } else if (canon.host === seed.host) {
      // Port/path-exact assets: a page outside the asset path does not
      // belong to this entry (scope layer already refused the fetch;
      // this keeps claimed records honest too).
      if (seed.port && canon.port && seed.port !== canon.port) continue;
      if (seed.pathTemplate !== '/'
        && !(canon.pathTemplate === seed.pathTemplate
          || canon.pathTemplate.startsWith(`${seed.pathTemplate}/`))) continue;
      return host;
    }
  }
  return null;
}

function toolPages(host) {
  return asArray(host?.pages).filter((p) => p.provenance === 'tool');
}
function toolFlows(host) {
  return asArray(host?.flows).filter((f) => f.provenance === 'tool' && f.kind !== 'none');
}

/** Whether one host entry is accounted for (complete/waived/blocked). */
export function browseHostAccounted(host, budget = null) {
  if (!host) return false;
  if (host.waiver?.basis && browseConcreteReason(host.waiver.reason, 40)) return true;
  const pages = toolPages(host);
  const flows = toolFlows(host);
  const inventory = host.inventory?.provenance === 'tool' ? host.inventory : null;
  const minPages = Math.max(1, Math.round(Number(budget?.minToolPages) || BROWSE_CAPS.minToolPages));
  const flowInventoryDone = flows.length > 0 || inventory?.noFlows === true;
  const seedVisited = !host.seedPattern
    || pages.some((p) => p.pattern === host.seedPattern)
    || pages.length > 0; // redirected seed: any tool page on the host counts
  if (seedVisited && flowInventoryDone
    && (pages.length >= minPages || inventory?.exhausted === true)) return true;
  // Blocked accounting: tool-recorded wall + bounded attempts, or the
  // attempt budget exhausted with a recorded reason. Prose alone (a
  // claimed blocked entry, no attempts) accounts for nothing.
  const toolBlocked = asArray(host.blocked).filter((b) => b.provenance === 'tool');
  const maxAttempts = Math.max(1, Math.round(Number(budget?.maxAttemptsPerHost) || BROWSE_CAPS.maxAttemptsPerHost));
  if (toolBlocked.length && (pages.length > 0 || (host.attempts ?? 0) >= 2)) return true;
  if ((host.attempts ?? 0) >= maxAttempts
    && asArray(host.blocked).some((b) => browseConcreteReason(b.detail, 40))) return true;
  return false;
}

export function recomputeBrowseStatus(state, at = null) {
  if (!state || typeof state !== 'object') return state;
  const ts = at ? nowIso(at) : null;
  const hosts = (state.hostOrder ?? []).map((k) => state.hosts[k]).filter(Boolean);
  for (const host of hosts) {
    if (host.waiver?.basis) host.status = 'waived';
    else if (browseHostAccounted(host, state.budget)) {
      const pages = toolPages(host);
      host.status = pages.length && (toolFlows(host).length || host.inventory?.provenance === 'tool')
        && (pages.length >= (state.budget?.minToolPages ?? BROWSE_CAPS.minToolPages)
          || host.inventory?.exhausted)
        ? 'complete' : 'blocked';
    } else if (host.pages?.length || host.attempts > 0) host.status = 'in-progress';
    else host.status = 'pending';
  }
  if (!state.required) {
    if (!['grandfathered', 'not-required'].includes(state.status)) state.status = 'not-required';
  } else if (!hosts.length) {
    state.status = 'pending';
  } else if (hosts.every((h) => browseHostAccounted(h, state.budget))
    && !asArray(state.overflowHosts).length) {
    state.status = hosts.every((h) => h.status === 'waived') ? 'waived'
      : hosts.some((h) => h.status === 'blocked') && !hosts.some((h) => h.status === 'complete')
        ? 'blocked' : 'complete';
    if (!state.completedAt) state.completedAt = ts ?? new Date().toISOString();
  } else {
    state.status = hosts.some((h) => h.status === 'in-progress' || h.status === 'complete')
      ? 'in-progress' : 'pending';
    state.completedAt = null;
  }
  if (ts) state.updatedAt = ts;
  return state;
}

/** Gate view: accounted only when required hosts all accounted (or legacy). */
export function browseGate(state) {
  if (!state || typeof state !== 'object') {
    return { required: false, accounted: true, legacy: true, hosts: [], unaccounted: [], status: 'legacy' };
  }
  const s = ensureBrowseFirst(state);
  const hosts = s.hostOrder.map((k) => s.hosts[k]).filter(Boolean);
  const unaccounted = hosts.filter((h) => !browseHostAccounted(h, s.budget));
  return {
    required: s.required === true,
    // No hosts known yet = target unknown; vacuous-scope rules own that
    // case, browse does not trap a hunt before scope exists.
    // Overflow hosts are unaccounted work: never report accounted
    // while scope hosts wait outside the browse window.
    accounted: !s.required
      || (hosts.length > 0 && unaccounted.length === 0 && asArray(s.overflowHosts).length === 0)
      || (hosts.length === 0 && asArray(s.overflowHosts).length === 0),
    legacy: s.status === 'grandfathered',
    status: s.status,
    hosts,
    unaccounted,
    totalHosts: hosts.length + asArray(s.overflowHosts).length + asArray(s.archivedHosts).length,
    accountedHosts: hosts.length - unaccounted.length + asArray(s.archivedHosts).length,
    overflowHosts: asArray(s.overflowHosts).length,
    archivedHosts: asArray(s.archivedHosts).length,
  };
}

export function browseSummary(state) {
  const gate = browseGate(state);
  const hosts = gate.hosts.map((h) => ({
    key: h.key,
    asset: h.asset,
    assetType: h.assetType,
    wildcard: h.wildcard,
    status: h.status,
    accounted: browseHostAccounted(h, state?.budget),
    toolPages: toolPages(h).length,
    claimedPages: asArray(h.pages).filter((p) => p.provenance !== 'tool').length,
    toolFlows: toolFlows(h).length,
    flowKinds: [...new Set(toolFlows(h).map((f) => f.kind))],
    blocked: asArray(h.blocked).map((b) => ({
      reason: b.reason, provenance: b.provenance, pattern: b.pattern ?? null,
    })),
    waiver: h.waiver ? { basis: h.waiver.basis, reason: sanitizeBrowseText(h.waiver.reason, 240) } : null,
    attempts: h.attempts ?? 0,
    actors: [...new Set(asArray(h.pages).map((p) => p.actor).filter(Boolean))],
  }));
  return {
    required: gate.required,
    accounted: gate.accounted,
    legacy: gate.legacy,
    status: gate.status,
    totalHosts: gate.totalHosts,
    accountedHosts: gate.accountedHosts,
    unaccountedHosts: gate.unaccounted.map((h) => h.key),
    overflowHosts: gate.overflowHosts ?? 0,
    archivedHosts: gate.archivedHosts ?? 0,
    toolPages: hosts.reduce((n, h) => n + h.toolPages, 0),
    toolFlows: hosts.reduce((n, h) => n + h.toolFlows, 0),
    blockedCount: hosts.reduce((n, h) => n + h.blocked.length, 0),
    waivedHosts: hosts.filter((h) => h.waiver).length,
    hosts,
  };
}

/** One-line code-generated brief for prompts/status (no model text). */
export function browseBriefLine(state) {
  if (!state) return '';
  const s = browseSummary(state);
  if (!s.required) return s.legacy ? 'Browse-first: grandfathered (legacy hunt, pre-Cycle-19).' : '';
  if (!s.totalHosts) return 'Browse-first: required, waiting for an in-scope web target.';
  const parts = s.hosts.map((h) =>
    `${h.asset} [${h.status} pages=${h.toolPages} flows=${h.flowKinds.join('+') || 'none'}${h.blocked.length ? ` blocked=${h.blocked.map((b) => b.reason).join('+')}` : ''}${h.waiver ? ` waived=${h.waiver.basis}` : ''}]`);
  return `Browse-first ${s.status}: ${s.accountedHosts}/${s.totalHosts} host(s) accounted — ${parts.join(' · ')}`;
}

// ---------------------------------------------------------------------------
// Recording observations
// ---------------------------------------------------------------------------

function normalizeForms(forms, pageCanon) {
  const out = [];
  for (const form of asArray(forms).slice(0, BROWSE_CAPS.formsPerPage)) {
    if (!form || typeof form !== 'object') continue;
    const actionRaw = clean(form.action ?? form.actionUrl ?? '', 600);
    let actionPattern = null;
    if (actionRaw) {
      try {
        const abs = new URL(actionRaw, `https://${pageCanon.host}/`).toString();
        actionPattern = canonicalBrowsePattern(abs)?.pattern ?? null;
      } catch { actionPattern = null; }
    }
    out.push({
      method: ['GET', 'POST'].includes(String(form.method ?? 'GET').toUpperCase())
        ? String(form.method).toUpperCase() : 'GET',
      actionPattern,
      // Field NAMES only — values are user data / credentials.
      fields: [...new Set(asArray(form.fields)
        .map((f) => clean(typeof f === 'string' ? f : f?.name, 64))
        .filter((f) => f && !isSecretPathSegment(f)))].slice(0, 24),
    });
  }
  return out;
}

function normalizePatterns(values, pageCanon, cap) {
  const out = [];
  for (const value of asArray(values)) {
    const raw = clean(typeof value === 'string' ? value : value?.url ?? value?.href, 600);
    if (!raw) continue;
    let abs = raw;
    try { abs = new URL(raw, `https://${pageCanon.host}/`).toString(); } catch { continue; }
    // Side-effect GET links (/logout, /delete/3...) are never recorded
    // as browse surface to follow — visiting them mutates (Cycle O).
    if (sideEffectGetReason(abs)) continue;
    const canon = canonicalBrowsePattern(abs);
    // Same-host patterns only: out-of-scope links are recorded as a
    // blocked redirect signal by the caller, never as browse surface.
    if (!canon || canon.host !== pageCanon.host) continue;
    if (!out.includes(canon.pattern)) out.push(canon.pattern);
    if (out.length >= cap) break;
  }
  return out;
}

/**
 * Record one browse observation on the graph. Provenance is decided by
 * the CALLER (tool layer / ingest), never by the observation payload:
 * 'tool' only for settled read-only tool rounds or evidence-verified
 * records. Returns { recorded, host, page, flows, accounted, reason }.
 * Throws validation on state-changing methods / unknown flow kinds.
 */
export function recordBrowseObservationIn(graph, obs = {}, {
  provenance = 'claimed', tool = null, at = null,
} = {}) {
  const state = graph?.browseFirst ? ensureBrowseFirst(graph.browseFirst) : null;
  if (!state) return { recorded: false, reason: 'browse-first not initialised for this hunt' };
  graph.browseFirst = state;
  const method = String(obs.method ?? 'GET').toUpperCase();
  if (!['GET', 'HEAD'].includes(method)) {
    throw errors.validation(
      `Browse-first is read-only navigation: method ${method} is a testing/state-changing action, not browsing. Record it under a testing intent after browse-first is accounted.`,
    );
  }
  const sideEffect = sideEffectGetReason(obs.url ?? obs.target ?? '');
  if (sideEffect) {
    throw errors.validation(
      `Browse-first is read-only navigation: this GET is state-changing (${sideEffect}), not browsing. Record it under a testing intent after browse-first is accounted.`,
    );
  }
  const canon = canonicalBrowsePattern(obs.url ?? obs.target ?? '');
  if (!canon) throw errors.validation('Browse observation needs a valid http(s) URL without credentials');
  const host = browseHostForUrl(state, obs.url ?? obs.target);
  if (!host) {
    return {
      recorded: false, reason: 'out-of-browse-scope',
      detail: `${canon.host} is not an in-scope browse host for this hunt — scope escape via link/redirect is never recorded as browse surface`,
    };
  }
  const ts = nowIso(at);
  const actor = ['unauth', 'A', 'B'].includes(obs.actor) ? obs.actor : 'unauth';
  const prov = provenance === 'tool' ? 'tool' : 'claimed';
  const evidenceRefs = [...new Set(asArray(obs.evidenceRefs)
    .map((r) => clean(typeof r === 'string' ? r : r?.id, 80)).filter(Boolean))]
    .slice(0, BROWSE_CAPS.evidenceRefsPerPage);
  const forms = normalizeForms(obs.forms, canon);
  const links = normalizePatterns(obs.links, canon, BROWSE_CAPS.linksPerPage);
  const apis = normalizePatterns(obs.apis ?? obs.apiUrls, canon, BROWSE_CAPS.apisPerPage);
  const title = sanitizeBrowseText(obs.title, 160) || null;
  const snippet = sanitizeBrowseText(obs.snippet ?? obs.summary, 240) || null;
  const status = Number.isFinite(Number(obs.status)) ? Math.round(Number(obs.status)) : null;

  const totalPages = Object.values(state.hosts).reduce((n, h) => n + h.pages.length, 0);
  let page = host.pages.find((p) => p.pattern === canon.pattern && p.actor === actor);
  let created = false;
  if (!page) {
    if (host.pages.length >= BROWSE_CAPS.pagesPerHost || totalPages >= BROWSE_CAPS.totalPages) {
      return { recorded: false, reason: 'browse-page-cap', host: host.key };
    }
    page = {
      pattern: canon.pattern, assetKey: canon.assetKey, actor,
      provenance: prov, status, title, snippet, forms, links, apis,
      evidenceRefs, tool: tool ? clean(tool, 40) : null,
      screenshotRef: obs.screenshotRef ? clean(obs.screenshotRef, 120) : null,
      visits: 0, firstSeenAt: ts, lastSeenAt: ts,
    };
    host.pages.push(page);
    created = true;
  }
  page.visits += 1;
  page.lastSeenAt = ts;
  if (prov === 'tool') page.provenance = 'tool'; // upgrade claimed -> tool, never downgrade
  if (status != null) page.status = status;
  if (title && !page.title) page.title = title;
  if (snippet && !page.snippet) page.snippet = snippet;
  if (forms.length && !page.forms?.length) page.forms = forms;
  page.links = [...new Set([...(page.links ?? []), ...links])].slice(0, BROWSE_CAPS.linksPerPage);
  page.apis = [...new Set([...(page.apis ?? []), ...apis])].slice(0, BROWSE_CAPS.apisPerPage);
  page.evidenceRefs = [...new Set([...(page.evidenceRefs ?? []), ...evidenceRefs])]
    .slice(0, BROWSE_CAPS.evidenceRefsPerPage);
  if (obs.screenshotRef && !page.screenshotRef) page.screenshotRef = clean(obs.screenshotRef, 120);

  // Flows: explicit kinds validated, plus deterministic classification.
  const explicit = asArray(obs.flowKinds ?? obs.flows)
    .map((f) => clean(typeof f === 'string' ? f : f?.kind, 40).toLowerCase())
    .filter(Boolean);
  for (const kind of explicit) {
    if (!FLOW_KINDS.includes(kind)) throw errors.validation(`Unknown browse flow kind: ${kind}`);
  }
  const kinds = [...new Set([...explicit, ...classifyFlows({ url: canon.pattern, title, forms })])];
  if (apis.length && !kinds.includes('api')) kinds.push('api');
  const totalFlows = Object.values(state.hosts).reduce((n, h) => n + h.flows.length, 0);
  const recordedFlows = [];
  for (const kind of kinds) {
    if (kind === 'none') continue;
    let flow = host.flows.find((f) => f.kind === kind && f.pattern === canon.pattern && f.actor === actor);
    if (!flow) {
      if (host.flows.length >= BROWSE_CAPS.flowsPerHost || totalFlows + recordedFlows.length >= BROWSE_CAPS.totalFlows) continue;
      flow = {
        id: `flow_${hash(`${host.key}|${kind}|${canon.pattern}|${actor}`).slice(0, 16)}`,
        kind, pattern: canon.pattern, assetKey: canon.assetKey, actor,
        provenance: prov, evidenceRefs: [...evidenceRefs],
        firstSeenAt: ts, lastSeenAt: ts,
      };
      host.flows.push(flow);
    }
    flow.lastSeenAt = ts;
    if (prov === 'tool') flow.provenance = 'tool';
    flow.evidenceRefs = [...new Set([...(flow.evidenceRefs ?? []), ...evidenceRefs])]
      .slice(0, BROWSE_CAPS.evidenceRefsPerPage);
    recordedFlows.push(flow);
  }

  // Blocked / wall accounting (login, captcha, botwall, unreachable…).
  let blockedReason = BLOCKED_REASONS.includes(obs.blockedReason) ? obs.blockedReason : null;
  if (!blockedReason && status != null) {
    if (status === 401) blockedReason = 'login-wall';
    else if (status === 403) blockedReason = 'forbidden';
    else if (status === 429) blockedReason = 'rate-limited';
    else if (status >= 500) blockedReason = 'server-error';
  }
  if (blockedReason) {
    const detail = sanitizeBrowseText(obs.blockedDetail ?? obs.reason
      ?? `${blockedReason} on ${canon.pattern}${status ? ` (status ${status})` : ''} while browsing as ${actor}`, 300);
    const existing = host.blocked.find((b) => b.reason === blockedReason && b.pattern === canon.pattern);
    if (existing) {
      existing.at = ts;
      if (prov === 'tool') existing.provenance = 'tool';
      if (detail.length > String(existing.detail ?? '').length) existing.detail = detail;
    } else {
      host.blocked.push({
        reason: blockedReason, pattern: canon.pattern, actor,
        provenance: prov, detail, evidenceRefs: [...evidenceRefs], at: ts,
      });
      host.blocked = host.blocked.slice(-BROWSE_CAPS.blockedPerHost);
    }
  }

  // Inventory close-out: exhausted / no-flows only counts tool-backed.
  if (obs.inventory && typeof obs.inventory === 'object') {
    const reason = sanitizeBrowseText(obs.inventory.reason, 300);
    if ((obs.inventory.exhausted === true || obs.inventory.noFlows === true)
      && browseConcreteReason(reason, 40)) {
      const prev = host.inventory;
      if (!prev || prov === 'tool' || prev.provenance !== 'tool') {
        host.inventory = {
          exhausted: obs.inventory.exhausted === true,
          noFlows: obs.inventory.noFlows === true,
          reason, provenance: prov, evidenceRefs: [...evidenceRefs], at: ts,
        };
      }
    }
  }

  host.updatedAt = ts;
  if (created || recordedFlows.length) host.lastProgressAt = ts;
  recomputeBrowseStatus(state, ts);
  return {
    recorded: true, created, host: host.key, page, flows: recordedFlows,
    accounted: browseHostAccounted(host, state.budget),
    gate: browseGate(state),
  };
}

/** Record a browse attempt (assignment/stall accounting, bounded). */
export function recordBrowseAttemptIn(graph, hostKey, { epoch = null, at = null } = {}) {
  const state = graph?.browseFirst ? ensureBrowseFirst(graph.browseFirst) : null;
  const host = state?.hosts?.[hostKey] ?? null;
  if (!host) return null;
  const ts = nowIso(at);
  host.attempts = (host.attempts ?? 0) + 1;
  host.lastAttemptAt = ts;
  if (Number.isInteger(epoch) && !host.epochs.includes(epoch)) {
    host.epochs = [...host.epochs, epoch].slice(-8);
  }
  host.updatedAt = ts;
  recomputeBrowseStatus(state, ts);
  return host;
}

/**
 * Waive browse-first for one host. Basis is validated in code:
 * api-only/no-web-ui need an api asset or tool evidence; unreachable/
 * botwall/login-wall need tool-recorded blocked entries (or attempts);
 * user-skip needs the code-set userSkip flag (user option/phrase),
 * never a model assertion.
 */
export function waiveBrowseHostIn(graph, hostKey, {
  basis, reason, by = 'worker', evidenceRefs = [], at = null,
} = {}) {
  const state = graph?.browseFirst ? ensureBrowseFirst(graph.browseFirst) : null;
  if (!state) throw errors.validation('Browse-first is not initialised for this hunt');
  const host = state.hosts?.[hostKey]
    ?? Object.values(state.hosts).find((h) => h.asset === hostKey || h.key.endsWith(String(hostKey)));
  if (!host) throw errors.validation(`Unknown browse host: ${hostKey}`);
  if (!WAIVER_BASES.includes(basis)) throw errors.validation(`Unknown browse waiver basis: ${basis}`);
  if (!browseConcreteReason(reason, 40)) {
    throw errors.validation('A browse waiver needs a concrete 40+ char recorded reason');
  }
  const refs = [...new Set(asArray(evidenceRefs)
    .map((r) => clean(typeof r === 'string' ? r : r?.id, 80)).filter(Boolean))].slice(0, 8);
  const toolBlocked = asArray(host.blocked).filter((b) => b.provenance === 'tool');
  if ((basis === 'api-only' || basis === 'no-web-ui')
    && host.assetType !== 'api' && !refs.length) {
    throw errors.validation(
      'api-only/no-web-ui waiver needs an api-type asset or captured evidenceRefs showing no web UI — prose alone waives nothing',
    );
  }
  if (basis === 'non-web-asset' && ['url', 'wildcard', 'api'].includes(host.assetType)) {
    throw errors.validation('non-web-asset waiver does not apply to a web asset');
  }
  if (['unreachable', 'botwall', 'login-wall'].includes(basis)
    && !toolBlocked.length && (host.attempts ?? 0) < 2 && !refs.length) {
    throw errors.validation(
      `${basis} waiver needs tool-recorded blocked evidence or 2+ browse attempts — browse it first, then waive with proof`,
    );
  }
  if (basis === 'user-skip' && state.userSkip !== true) {
    throw errors.validation(
      'user-skip waiver needs the user to actually skip browse-first (hunt option / explicit instruction) — a model cannot assert it',
    );
  }
  const ts = nowIso(at);
  host.waiver = {
    basis, reason: sanitizeBrowseText(reason, 400),
    by: clean(by, 60) || 'worker', evidenceRefs: refs, at: ts,
  };
  host.updatedAt = ts;
  recomputeBrowseStatus(state, ts);
  return { host: host.key, waiver: host.waiver, gate: browseGate(state) };
}

/**
 * Anti-stall close-out: a host whose browse attempts/epochs are bounded
 * out closes blocked with a recorded reason so the hunt proceeds
 * (honestly, never as "browsed"). Returns closed host keys.
 */
export function closeStalledBrowseHostsIn(graph, { at = null } = {}) {
  const state = graph?.browseFirst ? ensureBrowseFirst(graph.browseFirst) : null;
  if (!state?.required) return [];
  const ts = nowIso(at);
  const closed = [];
  for (const host of Object.values(state.hosts)) {
    if (browseHostAccounted(host, state.budget)) continue;
    const attemptsOut = (host.attempts ?? 0) >= (state.budget?.maxAttemptsPerHost ?? BROWSE_CAPS.maxAttemptsPerHost);
    const epochsOut = asArray(host.epochs).length >= (state.budget?.maxEpochs ?? BROWSE_CAPS.maxEpochs)
      && (host.attempts ?? 0) >= 2;
    if (!attemptsOut && !epochsOut) continue;
    const lastBlocked = asArray(host.blocked).at(-1);
    host.blocked.push({
      reason: 'attempts-exhausted',
      pattern: host.seedPattern ?? null,
      actor: 'unauth',
      provenance: lastBlocked?.provenance === 'tool' ? 'tool' : 'claimed',
      detail: sanitizeBrowseText(
        `Browse-first attempts exhausted for ${host.asset} after ${host.attempts} attempt(s)`
        + `${lastBlocked ? `; last blocker: ${lastBlocked.reason} — ${lastBlocked.detail}` : '; no page could be recorded'}`
        + '. Closed blocked with this recorded reason; attack intents proceed, browse is not claimed complete.',
        400,
      ),
      evidenceRefs: [],
      at: ts,
    });
    host.blocked = host.blocked.slice(-BROWSE_CAPS.blockedPerHost);
    host.updatedAt = ts;
    closed.push(host.key);
  }
  if (closed.length) recomputeBrowseStatus(state, ts);
  return closed;
}

/** Explicit user skip detection (code-decided, never model text). */
export function detectBrowseSkip(content) {
  const text = String(content ?? '').toLowerCase().replace(/\s+/g, ' ');
  if (!text) return false;
  return /\b(skip|skipping)\b[^.]{0,40}\b(browse|browsing|browse-first|recon|exploration)\b/.test(text)
    || /\b(browse|browsing)\b[^.]{0,20}\b(mat|nahi|nahin|skip|band)\b/.test(text)
    || /\b(direct|seedha|sidha)\b[^.]{0,20}\b(attack|hack|test)\b/.test(text)
    || /\bno browsing\b|\bbrowse-first (off|skip|band)\b/.test(text);
}

/**
 * Tool-layer gate predicate: is this call an attack/state-changing
 * action that must wait for browse-first accounting? Read-only
 * navigation/recon/recording always passes. Pure.
 */
export function browseGateBlocksTool(name, args = {}) {
  const tool = String(name ?? '');
  if (tool === 'http_fetch' || tool === 'http_probe') {
    const method = String(args.method ?? 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) return true;
    // A GET to /logout or /items/3/delete mutates despite the method.
    return Boolean(sideEffectGetReason(args.url ?? args.target ?? ''));
  }
  if (tool === 'browser_open') {
    // Read-only browsing: goto/wait/waitForSelector only. Click/fill/
    // type/press can submit, pay, delete or log out — testing actions.
    // A goto straight at a side-effect GET mutates just the same.
    return asArray(args.steps).some((s) => !['goto', 'wait', 'waitForSelector'].includes(s?.action)
      || (s?.action === 'goto' && Boolean(sideEffectGetReason(s?.url ?? s?.target ?? ''))));
  }
  return [
    'differential_test', 'differential_sweep', 'probe_input', 'run_command', 'run_script', 'verify_finding', 'business_logic',
    // Recording a reproduction is an attack/replay action, not browsing.
    'record_reproduction',
  ].includes(tool);
}
