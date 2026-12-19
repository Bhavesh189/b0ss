/**
 * Blind reproduction gate (Cycle 3) — code-run treatment/control pair.
 *
 * A reproduced retest alone is tautological: the agent chose the request,
 * the expectation and the evidence, so "retest: true" against any page
 * used to earn evidence-verified. The blind pair removes the agent from
 * the judgement:
 *
 *   treatment — a fresh replay of the bound request as the claimed actor.
 *               Passes only when the status equals the bound artefact's
 *               status AND a specific marker (proposed by the agent,
 *               validated in code, stored only as a hash) is present.
 *   control   — a code-constructed mutation of the same request
 *               (strip-auth / mutate-id / drop-param / benign-value).
 *               Passes only when the marker is ABSENT and the response
 *               differs from the treatment. A public page, a stored
 *               reflection or a homepage therefore cannot pass: whatever
 *               the treatment shows, the control shows too.
 *
 * The bound evidence artefact is selected in code from the supplied refs:
 * its canonical host + path template + parameter names must match the
 * retest URL, its host must match the finding target, its actor must be
 * the claimed treatment actor, it must pre-date the attempt, it must not
 * be a retest/blind-captured artefact (the retest can never be its own
 * evidence leg), and it must not already back a different fingerprint in
 * this chat. For access-control / auth-session families the marker must
 * also appear in a reference actor-A differential artefact while the
 * treatment actor is unauth or B — A's own data seen by A proves nothing.
 *
 * Modes: live-pair for safe methods only (GET/HEAD/OPTIONS — never POST,
 * which a treatment+control pair would duplicate, and never TRACE).
 * State-changing methods are never replayed fresh: artefact-pair judges
 * existing differential artefacts only, and fails closed (candidate)
 * when no pair exists.
 *
 * Control semantics are code-derived, not model-chosen: strip-auth and
 * mutate-id only prove a bug when the treatment actor is B/unauth and a
 * fresh actor-A reference artefact for the exact same object contains
 * the marker (A seeing A's own private data, or B seeing B's own object
 * while a random id 404s, proves access control works — not a bug —
 * whatever family label the model picks). drop-param / benign-value
 * only prove input-driven families, bound to the parameter carrying the
 * payload; a plain reflected token is not proof (XSS needs an unescaped
 * active payload, other input families need a marker that is NOT in the
 * request). Artefacts must be fresh (72h), exactly bound to the request
 * URL/body, and the latest matching artefact decides — an older
 * positive can never be cherry-picked past a newer negative.
 *
 * Safety: every hop goes through scopeCheckedFetch (assertInScope per
 * hop, shared noise governor, 429/503 backoff, no retry through a 429),
 * at most two sequential requests per attempt, mutated URLs are
 * re-asserted to the same host + path template, a forbidden hop throws
 * instead of being recorded as a mere failure, credentials are used for
 * the replay and never stored, and the marker is stored as hash+length
 * only (scrubbed even from the blind-captured artefacts).
 *
 * This module is original B0SS code; the mechanism is a treatment/control
 * pair judged entirely in code — no LLM judge, no extra model call.
 */
import crypto from 'node:crypto';
import { scopeCheckedFetch } from './brakes.js';
import { captureHttpEvidence, evidenceRef, redactUrl } from './evidence.js';
import { compareResponses } from './differential.js';
import { canonicalizeTarget, normalizeActor, normalizeRiskFamily, stableStringify } from './huntGraph.js';
import { stripAuthHeaders } from './authzMatrix.js';

export { stripAuthHeaders };

export const BLIND_CHECK_VERSION = 1;
export const BLIND_CONTROLS = Object.freeze(['strip-auth', 'mutate-id', 'drop-param', 'benign-value']);
export const BLIND_MAX_ATTEMPTS = 3;
export const BLIND_ATTEMPT_SUMMARIES_CAP = 5;

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const EXCLUDED_EVIDENCE_TOOLS = new Set(['retest', 'blind-treatment', 'blind-control']);
export const BLIND_ARTEFACT_MAX_AGE_MS = 72 * 60 * 60 * 1000;

// Input-driven families: the only ones a drop-param / benign-value
// control can prove (the parameter causes the marker). Every other
// family must use a cross-account control (strip-auth / mutate-id with
// an actor-A reference) or stay candidate.
const INPUT_FAMILY_RE = /(xss|cross-site-scripting|injection|sqli|sql|ssrf|redirect|file|upload|traversal|template|ssti|command|xxe|deserialization|prototype-pollution)/;
const XSS_FAMILY_RE = /(xss|cross-site-scripting)/;

// Generic markers prove nothing: they appear on public pages, error pages
// and login walls alike. A marker made only of such words is rejected.
const GENERIC_MARKER_WORDS = new Set([
  'html', 'head', 'body', 'error', 'errors', 'welcome', 'home', 'homepage',
  'login', 'logout', 'sign', 'in', 'up', 'user', 'users', 'account',
  'dashboard', 'profile', 'settings', 'admin', 'success', 'successful',
  'ok', 'true', 'false', 'null', 'undefined', 'yes', 'no', 'page',
  'loading', 'please', 'wait', 'search', 'results', 'result', 'data',
  'name', 'email', 'password', 'title', 'content', 'message', 'status',
  'code', 'id', 'test', 'testing', 'example', 'sample', 'demo', 'the',
  'and', 'for', 'with', 'this', 'that', 'you', 'your', 'are', 'not',
  'found', 'access', 'denied', 'forbidden', 'unauthorized', 'invalid',
  'valid', 'created', 'updated', 'deleted', 'saved', 'done', 'complete',
  'completed', 'hello', 'world', 'index', 'main', 'default', 'view',
  'list', 'item', 'items', 'object', 'response', 'request', 'server',
  'application', 'app', 'site', 'website', 'web', 'api', 'json', 'text',
]);

/** Marker stored form: hash + length only, never the raw marker. */
export function markerHashOf(marker) {
  return crypto.createHash('sha256').update(String(marker ?? '')).digest('hex');
}

/**
 * Validate an agent-proposed marker. Returns { ok, reasons[] }.
 * Specificity: >= 8 chars, or canary/email-like; generic stoplist words
 * (alone or combined) never qualify however long the phrase is.
 */
export function validateMarker(marker) {
  const raw = String(marker ?? '');
  const reasons = [];
  if (!raw.trim()) return { ok: false, reasons: ['marker-required'] };
  const emailLike = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(raw.trim());
  const canaryLike = /canary[-_]?[a-z0-9]{4,}/i.test(raw) || /^[a-z0-9]{6,}[-_][a-z0-9]{4,}$/i.test(raw.trim());
  if (raw.length < 8 && !emailLike && !canaryLike) reasons.push('marker-too-short');
  const words = raw.toLowerCase().split(/[^a-z0-9@.]+/).filter(Boolean);
  if (!emailLike && words.length && words.every((w) => GENERIC_MARKER_WORDS.has(w.replace(/[^a-z]/g, '')) || /^\d+$/.test(w))) {
    reasons.push('marker-generic');
  }
  if (/^(.)\1+$/.test(raw.trim())) reasons.push('marker-generic');
  return { ok: reasons.length === 0, reasons: [...new Set(reasons)] };
}

/** Remove every raw-marker occurrence before anything is persisted. */
function scrubMarker(value, marker) {
  if (!marker || value == null) return value;
  if (typeof value === 'string') return value.split(marker).join('[marker-redacted]');
  return value;
}

function canonOf(url) {
  return canonicalizeTarget(url);
}

function sameCanonical(a, b) {
  return Boolean(a && b && a.host === b.host && a.pathTemplate === b.pathTemplate
    && a.params.join('&') === b.params.join('&'));
}

function artefactBody(artefact) {
  return String(artefact?.response?.body?.text ?? '');
}

function isDifferentialArtefact(artefact) {
  return artefact?.tool === 'differential';
}

function parseUrl(raw) {
  try { return new URL(String(raw ?? '')); } catch { return null; }
}

function queryEntries(url) {
  return [...url.searchParams.entries()].sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv));
}

/** Exact request binding: same origin + pathname + query values.
 * A redacted query value in a captured artefact cannot be compared, so
 * that one value is skipped — names and every other value must match.
 * Template equality alone (/users/2 bound to /users/999) is not binding. */
function exactUrlMatch(aRaw, bRaw) {
  const a = parseUrl(aRaw);
  const b = parseUrl(bRaw);
  if (!a || !b) return false;
  if (a.origin !== b.origin || a.pathname !== b.pathname) return false;
  const aq = queryEntries(a);
  const bq = queryEntries(b);
  if (aq.length !== bq.length) return false;
  return aq.every(([k, v], i) => k === bq[i][0]
    && (v === bq[i][1] || v === '[redacted]' || bq[i][1] === '[redacted]'));
}

function bodyObject(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { /* form body below */ }
  if (/^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(text.trim())) {
    return Object.fromEntries(new URLSearchParams(text).entries());
  }
  return null;
}

function bodiesEqual(aText, bText) {
  const a = String(aText ?? '');
  const b = String(bText ?? '');
  if (!a.trim() && !b.trim()) return true;
  if (!a.trim() || !b.trim()) return false;
  if (a.includes('[redacted]') || b.includes('[redacted]')) return true; // cannot compare masked fields
  const ao = bodyObject(a);
  const bo = bodyObject(b);
  if (ao && bo) return stableStringify(ao) === stableStringify(bo);
  return a.trim() === b.trim();
}

/** Artefact request body binds to the replay request body. */
function artefactBodyMatches(artefact, request) {
  return bodiesEqual(artefact?.request?.body?.text ?? '', typeof request?.body === 'string' ? request.body : '');
}

function artefactFresh(artefact, attemptStart) {
  const at = Date.parse(artefact?.capturedAt ?? '');
  return Number.isFinite(at) && at <= attemptStart + 60_000 && attemptStart - at <= BLIND_ARTEFACT_MAX_AGE_MS;
}

function latestArtefact(list) {
  return [...list].sort((a, b) => Date.parse(a.capturedAt ?? 0) - Date.parse(b.capturedAt ?? 0)).at(-1) ?? null;
}

/** Marker carried by the request itself (reflected input, not proof). */
function markerInRequest(request, marker) {
  if (!marker) return false;
  const url = String(request?.url ?? '');
  let decoded = url;
  try { decoded = decodeURIComponent(url); } catch { /* keep raw */ }
  if (url.includes(marker) || decoded.includes(marker) || url.includes(encodeURIComponent(marker))) return true;
  if (typeof request?.body === 'string' && request.body.includes(marker)) return true;
  return Object.values(request?.headers ?? {}).some((v) => String(v).includes(marker));
}

function markerInArtefactRequest(artefact, marker) {
  return markerInRequest(
    { url: artefact?.request?.url ?? '', body: artefact?.request?.body?.text ?? '', headers: artefact?.request?.headers ?? {} },
    marker,
  );
}

/** Value of a named parameter in query or body, or undefined. */
function paramValue(request, name) {
  if (!name) return undefined;
  const url = parseUrl(request?.url);
  if (url?.searchParams.has(name)) return url.searchParams.get(name);
  const obj = bodyObject(typeof request?.body === 'string' ? request.body : '');
  if (obj && name in obj) return String(obj[name]);
  return undefined;
}

/** An XSS marker proves only as an unescaped active payload, never as a
 * plain reflected token. */
function isActivePayload(marker) {
  return /<[^>\s][^>]*>/.test(marker) || /["'`]\s*(?:>|on\w+\s*=|javascript:)/i.test(marker);
}

// ---------------------------------------------------------------------------
// Control construction (pure, code-built — the agent only names the kind)
// ---------------------------------------------------------------------------


const ID_SEGMENT_RE = /^(\d{1,18}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|[a-z0-9]*\d[a-z0-9_-]{5,})$/i;
const ID_PARAM_RE = /(^id$|_id$|Id$|uuid|guid)/i;

/** Decode percent-escapes; malformed escapes (%zz) keep the raw text —
 * target URLs carry them, and a URIError here would crash control
 * construction instead of mutating the id or returning an error code. */
function safeDecode(value) {
  try { return decodeURIComponent(value); } catch { return String(value ?? ''); }
}

function randomReplacement(value) {
  const v = String(value);
  if (/^\d+$/.test(v)) return String(900000000 + crypto.randomInt(99999999));
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(v)) return crypto.randomUUID();
  if (/^[0-9a-f]+$/i.test(v)) return crypto.randomBytes(Math.ceil(v.length / 2)).toString('hex').slice(0, v.length);
  return `${v.replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'id'}${crypto.randomBytes(6).toString('hex')}`;
}

/** Param whose query/body value carries the marker (reflected input). */
function inferParam(request, marker) {
  try {
    const url = new URL(request.url);
    for (const [k, v] of url.searchParams.entries()) if (marker && v.includes(marker)) return k;
  } catch { /* fall through */ }
  if (typeof request.body === 'string' && marker && request.body.includes(marker)) {
    try {
      const parsed = JSON.parse(request.body);
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) if (String(v).includes(marker)) return k;
      }
    } catch { /* form body below */ }
    try {
      for (const [k, v] of new URLSearchParams(request.body).entries()) if (v.includes(marker)) return k;
    } catch { /* no param to infer */ }
  }
  return null;
}

function mutateBodyParam(body, param, replacement /* null = drop */) {
  if (typeof body !== 'string' || !body || !param) return { body, changed: false };
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && param in parsed) {
      if (replacement === null) delete parsed[param];
      else parsed[param] = replacement;
      return { body: JSON.stringify(parsed), changed: true };
    }
  } catch { /* not JSON */ }
  try {
    const form = new URLSearchParams(body);
    if (form.has(param)) {
      if (replacement === null) form.delete(param);
      else form.set(param, replacement);
      return { body: form.toString(), changed: true };
    }
  } catch { /* not a form */ }
  return { body, changed: false };
}

/**
 * Build the control request. Returns { request, actor } or
 * { error: reasonCode } when the control cannot be constructed.
 * The mutated URL always stays on the same host + path template.
 */
export function buildControlRequest(control, request, { marker = null, param = null, claimActor = 'unauth' } = {}) {
  const method = String(request.method ?? 'GET').toUpperCase();
  const headers = { ...(request.headers ?? {}) };
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return { error: 'control-url-invalid' };
  }
  const baseCanon = canonOf(request.url);

  if (control === 'strip-auth') {
    return {
      request: { method, url: request.url, headers: stripAuthHeaders(headers), body: request.body },
      actor: 'unauth',
    };
  }

  if (control === 'mutate-id') {
    const segments = url.pathname.split('/');
    // Named param first, then an id-like query value, then an id-like segment.
    if (param && url.searchParams.has(param)) {
      // mutate-id semantics: only an id slot may be mutated. Mutating an
      // arbitrary parameter (q, sort, tab) proves nothing about access.
      if (!ID_PARAM_RE.test(param) && !ID_SEGMENT_RE.test(url.searchParams.get(param) ?? '')) {
        return { error: 'mutate-id-param-not-id' };
      }
      url.searchParams.set(param, randomReplacement(url.searchParams.get(param)));
    } else {
      const queryKey = [...url.searchParams.entries()]
        .find(([k, v]) => ID_PARAM_RE.test(k) || ID_SEGMENT_RE.test(v))?.[0];
      const segIdx = segments.findIndex((s) => ID_SEGMENT_RE.test(safeDecode(s || '')));
      if (queryKey) url.searchParams.set(queryKey, randomReplacement(url.searchParams.get(queryKey)));
      else if (segIdx >= 0) segments[segIdx] = randomReplacement(safeDecode(segments[segIdx]));
      else return { error: 'mutate-id-no-id-found' };
      url.pathname = segments.join('/');
    }
    const mutated = url.toString();
    const canon = canonOf(mutated);
    if (!canon || canon.host !== baseCanon.host || canon.pathTemplate !== baseCanon.pathTemplate) {
      return { error: 'control-url-escaped-template' };
    }
    return { request: { method, url: mutated, headers, body: request.body }, actor: claimActor };
  }

  if (control === 'drop-param' || control === 'benign-value') {
    const name = param || inferParam(request, marker);
    if (!name) return { error: 'param-required' };
    const nonce = `b0ssbenign${crypto.randomBytes(6).toString('hex')}`;
    let changed = false;
    if (url.searchParams.has(name)) {
      if (control === 'drop-param') url.searchParams.delete(name);
      else url.searchParams.set(name, nonce);
      changed = true;
    }
    const bodyResult = mutateBodyParam(request.body, name, control === 'drop-param' ? null : nonce);
    let body = bodyResult.body;
    changed = changed || bodyResult.changed;
    if (!changed && control === 'benign-value' && marker
      && typeof body === 'string' && body.includes(marker)) {
      // Marker occurrence in a free-form body: replace it with the nonce.
      body = body.split(marker).join(nonce);
      changed = true;
    }
    if (!changed) return { error: 'param-not-found' };
    const mutated = url.toString();
    const canon = canonOf(mutated);
    if (!canon || canon.host !== baseCanon.host || canon.pathTemplate !== baseCanon.pathTemplate) {
      return { error: 'control-url-escaped-template' };
    }
    return { request: { method, url: mutated, headers, body }, actor: claimActor };
  }

  return { error: 'control-unknown' };
}

// ---------------------------------------------------------------------------
// Attempt serialisation: one blind attempt at a time per fingerprint.
// ---------------------------------------------------------------------------

const attemptChains = new Map();
function serialise(key, fn) {
  const prior = attemptChains.get(key) ?? Promise.resolve();
  const run = prior.then(fn, fn);
  const settled = run.then(() => {}, () => {});
  attemptChains.set(key, settled);
  settled.then(() => {
    if (attemptChains.get(key) === settled) attemptChains.delete(key);
  });
  return run;
}

function baseCheck({ mode, controlKind, claimActor, marker }) {
  return {
    version: BLIND_CHECK_VERSION,
    mode,
    outcome: 'blocked',
    at: new Date().toISOString(),
    claimActor: claimActor ?? null,
    controlKind: controlKind ?? null,
    boundEvidenceId: null,
    markerHash: marker ? markerHashOf(marker) : null,
    markerLen: marker ? String(marker).length : 0,
    treatment: null,
    control: null,
    checks: {
      boundEvidence: false, markerValid: false, markerInBound: false,
      referenceMarker: null, actorMatch: false, scopeChecked: false,
      treatmentStatus: false, treatmentMarker: false,
      controlMarkerAbsent: false, controlDiffers: false,
    },
    reasons: [],
  };
}

function finish(check, outcome, reasons) {
  check.outcome = outcome;
  check.reasons = [...new Set(reasons)];
  return check;
}

/**
 * Run one blind attempt. Never throws for a mere failure — outcomes are
 * passed / failed / blocked / error with reason codes — except a scope
 * refusal (forbidden), which always throws so an out-of-scope hop is
 * surfaced, never recorded as a finding.
 *
 * Returns { blindCheck, retest } where retest is the treatment recorded
 * in the legacy retest shape (for old readers / the candidate leg), or
 * null when no treatment ran.
 */
export async function runBlindCheck(userId, chatId, {
  bugClass = null,
  target = null,
  fingerprint = null,
  request = {},
  blind = {},
  artefacts = [],
  existingRecords = [],
  priorAttempts = 0,
  assertScope = null,
  transport = null,
  governor = null,
  resolveSecret = null,
} = {}) {
  const key = `${userId}:${chatId}:${fingerprint ?? target ?? request.url ?? 'blind'}`;
  return serialise(key, () => runBlindAttempt(userId, chatId, {
    bugClass, target, fingerprint, request, blind, artefacts,
    existingRecords, priorAttempts, assertScope, transport, governor, resolveSecret,
  }));
}

async function runBlindAttempt(userId, chatId, {
  bugClass, target, fingerprint, request, blind, artefacts,
  existingRecords, priorAttempts, assertScope, transport, governor, resolveSecret,
}) {
  const attemptStart = Date.now();
  const method = String(request.method ?? 'GET').toUpperCase();
  const controlKind = BLIND_CONTROLS.includes(blind.control) ? blind.control : null;
  const marker = blind.marker != null ? String(blind.marker) : '';
  const rawActor = blind.actor != null ? String(blind.actor).trim() : '';
  const claimActor = rawActor ? normalizeActor(rawActor) : null;
  const liveAllowed = SAFE_METHODS.has(method);
  const check = baseCheck({
    mode: liveAllowed ? 'live-pair' : 'artefact-pair',
    controlKind, claimActor, marker,
  });

  if (priorAttempts >= BLIND_MAX_ATTEMPTS) {
    // No attempt ran: the caller must not let this replace a prior result.
    return { blindCheck: finish(check, 'blocked', ['attempts-exhausted']), retest: null, attemptsExhausted: true };
  }
  if (!controlKind) return { blindCheck: finish(check, 'blocked', ['control-unknown']), retest: null };
  if (!rawActor) return { blindCheck: finish(check, 'blocked', ['actor-required']), retest: null };
  if (!claimActor) return { blindCheck: finish(check, 'blocked', ['actor-unknown']), retest: null };
  if (!request.url) return { blindCheck: finish(check, 'blocked', ['retest-url-required']), retest: null };

  const markerCheck = validateMarker(marker);
  check.checks.markerValid = markerCheck.ok;
  if (!markerCheck.ok) return { blindCheck: finish(check, 'failed', markerCheck.reasons), retest: null };

  const requestCanon = canonOf(request.url);
  const targetCanon = target ? canonOf(target) : null;
  if (!requestCanon) return { blindCheck: finish(check, 'blocked', ['retest-url-invalid']), retest: null };
  // Target binding is host + path template, not host alone: evidence for
  // /orders/{id} can never confirm a finding recorded against /users/{id}.
  if (targetCanon && (requestCanon.host !== targetCanon.host
    || (targetCanon.pathTemplate !== '/' && requestCanon.pathTemplate !== targetCanon.pathTemplate))) {
    return { blindCheck: finish(check, 'failed', ['unbound-evidence']), retest: null };
  }

  // --- Select the bound artefact in code ---------------------------------
  // Exact URL + body binding, fresh (72h), latest matching artefact
  // decides: an older positive is never cherry-picked past a newer
  // negative for the same actor + exact request.
  const eligible = (artefacts ?? []).filter((a) => a?.id
    && !EXCLUDED_EVIDENCE_TOOLS.has(a.tool)
    && String(a.request?.method ?? 'GET').toUpperCase() === method
    && exactUrlMatch(a.request?.url, request.url)
    && artefactBodyMatches(a, request));
  if (!eligible.length) {
    return { blindCheck: finish(check, 'failed', ['unbound-evidence']), retest: null };
  }
  const reusedByOther = (artefact) => (existingRecords ?? []).some((r) => {
    if (!r || r.kind !== 'finding') return false;
    const rfp = r.fingerprint ?? null;
    if (fingerprint && rfp === fingerprint) return false;
    return r.blindCheck?.boundEvidenceId === artefact.id
      || (Array.isArray(r.evidenceRefs) && r.evidenceRefs.some((ref) => ref?.id === artefact.id));
  });
  const actorMatches = eligible.filter((a) => a.actor != null && normalizeActor(a.actor) === claimActor
    && (liveAllowed || isDifferentialArtefact(a)));
  if (!actorMatches.length) {
    return { blindCheck: finish(check, liveAllowed ? 'failed' : 'blocked', [liveAllowed ? 'actor-mismatch' : 'artefact-pair-required']), retest: null };
  }
  check.checks.actorMatch = true;
  const freshMatches = actorMatches.filter((a) => artefactFresh(a, attemptStart));
  if (!freshMatches.length) {
    return { blindCheck: finish(check, 'failed', ['artefact-stale']), retest: null };
  }
  const bound = latestArtefact(freshMatches);
  if (!artefactBody(bound).includes(marker)) {
    return { blindCheck: finish(check, 'failed', ['marker-not-in-bound-evidence']), retest: null };
  }
  if (reusedByOther(bound)) {
    return { blindCheck: finish(check, 'failed', ['evidence-reuse']), retest: null };
  }
  check.boundEvidenceId = bound.id;
  check.checks.boundEvidence = true;
  check.checks.markerInBound = true;

  // --- Code-derived control semantics (family label cannot weaken) -------
  const family = normalizeRiskFamily(bugClass) ?? '';
  const isXss = XSS_FAMILY_RE.test(family);
  const isInput = INPUT_FAMILY_RE.test(family);
  const param = blind.param ?? null;
  const resolvedParam = param || inferParam(request, marker);
  const semanticFail = (reason) => ({ blindCheck: finish(check, 'failed', [reason]), retest: null });

  // A seeing A's own data proves nothing under any control or label.
  if (claimActor === 'A') return semanticFail('treatment-actor-not-attacker');

  if (controlKind === 'strip-auth' || controlKind === 'mutate-id') {
    // Cross-account controls: treatment must be B (strip-auth) or
    // B/unauth (mutate-id), the marker must not be reflected input, and
    // a fresh actor-A reference for the exact same object must hold the
    // marker — otherwise this is own-object access, not a bug.
    if (controlKind === 'strip-auth' && claimActor !== 'B') return semanticFail('control-actor-invalid');
    if (markerInRequest(request, marker) || markerInArtefactRequest(bound, marker)) {
      return semanticFail('marker-reflected-input');
    }
    const references = (artefacts ?? []).filter((a) => a?.id && a.id !== bound.id
      && isDifferentialArtefact(a)
      && normalizeActor(a.actor) === 'A'
      && String(a.request?.method ?? 'GET').toUpperCase() === method
      && exactUrlMatch(a.request?.url, request.url)
      && artefactBodyMatches(a, request)
      && artefactFresh(a, attemptStart));
    const reference = latestArtefact(references);
    check.checks.referenceMarker = Boolean(reference && artefactBody(reference).includes(marker)
      && !markerInArtefactRequest(reference, marker));
    if (!check.checks.referenceMarker) {
      return {
        blindCheck: finish(check, liveAllowed ? 'failed' : 'blocked',
          liveAllowed ? ['missing-reference-artefact'] : ['artefact-pair-required', 'missing-reference-artefact']),
        retest: null,
      };
    }
  } else {
    // drop-param / benign-value: input-driven families only, bound to
    // the parameter carrying the payload.
    if (!isInput) return semanticFail('control-family-mismatch');
    const name = resolvedParam;
    if (!name) return { blindCheck: finish(check, 'blocked', ['param-required']), retest: null };
    const value = paramValue(request, name);
    if (value === undefined) return { blindCheck: finish(check, 'blocked', ['param-not-found']), retest: null };
    if (isXss) {
      // Plain reflection is not XSS: the marker must be an active
      // payload carried by the bound parameter and reflected unescaped
      // (exact marker in the bound response, checked above).
      if (!value.includes(marker)) return semanticFail('param-not-bound');
      if (!isActivePayload(marker)) return semanticFail('reflection-not-proof');
    } else {
      // Other input families: the marker is result data the parameter
      // causes; a marker already in the request is mere reflection.
      if (markerInRequest(request, marker) || markerInArtefactRequest(bound, marker)) {
        return semanticFail('marker-reflected-input');
      }
      if (!String(value).trim()) return semanticFail('param-not-bound');
    }
  }

  if (!liveAllowed) {
    return artefactPair(userId, chatId, { check, bound, artefacts, request, requestCanon, marker, controlKind, claimActor, param: resolvedParam });
  }
  return livePair(userId, chatId, {
    check, bound, request, method, marker, controlKind, claimActor,
    param: resolvedParam, blind, assertScope, transport, governor, resolveSecret,
  });
}

function retestFromTreatment(check, bound, request, treatmentStatus, actor, treatmentRef, marker = null) {
  const reproduced = check.checks.treatmentStatus && check.checks.treatmentMarker;
  return {
    at: check.at,
    scopeChecked: check.checks.scopeChecked === true,
    outcome: reproduced ? 'reproduced' : 'not-reproduced',
    method: String(request.method ?? bound?.request?.method ?? 'GET').toUpperCase(),
    url: redactUrl(scrubMarker(request.url ?? bound?.request?.url ?? '', marker)),
    status: treatmentStatus ?? null,
    actor,
    // Agent expectations are deprecated and never stored raw.
    expect: { status: null, bodyContainsHash: null, bodyContainsLen: 0 },
    evidenceRef: treatmentRef ?? null,
    blind: true,
  };
}

async function livePair(userId, chatId, {
  check, bound, request, method, marker, controlKind, claimActor,
  param, blind, assertScope, transport, governor, resolveSecret,
}) {
  // Treatment credentials: raw headers (never stored) or a host-bound
  // vault ref resolved by the caller-provided resolver.
  const treatmentHeaders = { ...(request.headers ?? {}) };
  if (blind.vaultRef) {
    if (typeof resolveSecret !== 'function') {
      return { blindCheck: finish(check, 'blocked', ['vault-resolver-unavailable']), retest: null };
    }
    let secret;
    try {
      secret = await resolveSecret(blind.vaultRef, canonOf(request.url)?.host);
    } catch (err) {
      if (err?.code === 'forbidden') throw err;
      return { blindCheck: finish(check, 'error', ['vault-resolution-failed']), retest: null };
    }
    treatmentHeaders.Authorization = /^(Basic|Bearer|Token) /.test(secret) ? secret : `Bearer ${secret}`;
  }
  const treatmentRequest = { method, url: request.url, headers: treatmentHeaders, body: request.body };
  const controlBuilt = buildControlRequest(controlKind, treatmentRequest, { marker, param, claimActor });
  if (controlBuilt.error) {
    return { blindCheck: finish(check, 'blocked', [controlBuilt.error]), retest: null };
  }

  let scopeCheck = assertScope;
  let send = transport;
  if (!scopeCheck || !send) {
    const scope = await import('./scope.js');
    scopeCheck ??= (target, hopMethod) => scope.assertInScope(userId, target, { chatId, method: hopMethod ?? method });
    send ??= (target, opts) => scope.rawHttpTransport(target, opts);
  }
  const fetchPair = (req) => scopeCheckedFetch(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body,
    assertScope: scopeCheck,
    transport: send,
    governor,
    backoffStatuses: [429, 503],
  });

  const capturePair = async (req, res, tool, actor) => {
    if (!chatId) return null;
    return captureHttpEvidence(userId, chatId, {
      request: {
        method: req.method,
        url: scrubMarker(req.url, marker),
        headers: req.headers,
        body: scrubMarker(typeof req.body === 'string' ? req.body : '', marker),
      },
      response: {
        status: res.status,
        headers: res.headers,
        body: scrubMarker(typeof res.body === 'string' ? res.body : String(res.body ?? ''), marker),
      },
      tool,
      actor,
      note: tool === 'blind-treatment' ? 'blind treatment replay' : `blind control (${controlKind})`,
    });
  };

  // Treatment first, then control — sequential, <= 2 requests, no retry
  // through a 429/503 (the governor records the backoff; we stop).
  let treatmentRes;
  try {
    treatmentRes = await fetchPair(treatmentRequest);
  } catch (err) {
    if (err?.code === 'forbidden') throw err;
    const reason = err?.governorReason ? `governor-${err.governorReason}` : 'treatment-request-error';
    check.checks.scopeChecked = true;
    return { blindCheck: finish(check, 'error', [reason]), retest: null };
  }
  check.checks.scopeChecked = true;
  const treatmentBody = typeof treatmentRes.body === 'string' ? treatmentRes.body : String(treatmentRes.body ?? '');
  const treatmentRef = await capturePair(treatmentRequest, treatmentRes, 'blind-treatment', claimActor).catch(() => null);
  check.treatment = {
    evidenceRef: treatmentRef,
    status: treatmentRes.status ?? null,
    actor: claimActor,
    source: 'live',
  };
  check.checks.treatmentStatus = treatmentRes.status === bound.response?.status;
  check.checks.treatmentMarker = treatmentBody.includes(marker);
  const retest = retestFromTreatment(check, bound, treatmentRequest, treatmentRes.status, claimActor, treatmentRef, marker);
  if ([429, 503].includes(treatmentRes.status)) {
    return { blindCheck: finish(check, 'error', ['rate-limited']), retest };
  }

  let controlRes;
  try {
    controlRes = await fetchPair(controlBuilt.request);
  } catch (err) {
    if (err?.code === 'forbidden') throw err;
    const reason = err?.governorReason ? `governor-${err.governorReason}` : 'control-request-error';
    return { blindCheck: finish(check, 'error', [reason]), retest };
  }
  const controlBody = typeof controlRes.body === 'string' ? controlRes.body : String(controlRes.body ?? '');
  const controlRef = await capturePair(controlBuilt.request, controlRes, 'blind-control', controlBuilt.actor).catch(() => null);
  check.control = {
    evidenceRef: controlRef,
    status: controlRes.status ?? null,
    actor: controlBuilt.actor,
    source: 'live',
  };
  if ([429, 503].includes(controlRes.status)) {
    return { blindCheck: finish(check, 'error', ['rate-limited']), retest };
  }
  check.checks.controlMarkerAbsent = !controlBody.includes(marker);
  const cmp = compareResponses(
    { status: treatmentRes.status, body: treatmentBody },
    { status: controlRes.status, body: controlBody },
  );
  check.checks.controlDiffers = cmp.statusSame === false || cmp.dataSame === false;

  const reasons = [];
  if (!check.checks.treatmentStatus) reasons.push('treatment-status-mismatch');
  if (!check.checks.treatmentMarker) reasons.push('marker-absent-in-treatment');
  if (!check.checks.controlMarkerAbsent) reasons.push('marker-in-control');
  if (!check.checks.controlDiffers) reasons.push('control-did-not-differ');
  return {
    blindCheck: finish(check, reasons.length ? 'failed' : 'passed', reasons),
    retest,
  };
}

/**
 * State-changing methods: judge existing differential artefacts only.
 * Zero fresh requests. Treatment = bound artefact; control = another
 * differential artefact (different actor, same canonical target) whose
 * request matches the control kind's semantics and whose response lacks
 * the marker and differs.
 */
async function artefactPair(userId, chatId, {
  check, bound, artefacts, request, requestCanon, marker, controlKind, claimActor, param,
}) {
  check.mode = 'artefact-pair';
  if (!isDifferentialArtefact(bound)) {
    return { blindCheck: finish(check, 'blocked', ['artefact-pair-required']), retest: null };
  }
  const attemptStart = Date.parse(check.at) || Date.now();
  const boundUrl = parseUrl(bound.request?.url);
  const boundBody = bound.request?.body?.text ?? '';

  // Exact control relation to the bound treatment: same actor (except
  // strip-auth = unauth), same method, and exactly the one mutation the
  // control kind names — never "any different URL / any actor / no param".
  const queryMap = (url) => new Map(queryEntries(url));
  const sameQueryExcept = (a, b, exceptKey) => {
    const am = queryMap(a);
    const bm = queryMap(b);
    for (const [k, v] of am) {
      if (k === exceptKey) continue;
      if (bm.get(k) !== v) return false;
    }
    for (const k of bm.keys()) if (k !== exceptKey && !am.has(k)) return false;
    return true;
  };
  const bodyRelation = (controlBody) => {
    if (controlKind === 'strip-auth' || controlKind === 'mutate-id') {
      return bodiesEqual(boundBody, controlBody);
    }
    if (!param) return false;
    const bo = bodyObject(boundBody);
    const co = bodyObject(controlBody);
    if (!bo && !co) return bodiesEqual(boundBody, controlBody);
    if (!bo || !co) return false;
    const keys = new Set([...Object.keys(bo), ...Object.keys(co)]);
    for (const k of keys) {
      if (k === param) continue;
      if (stableStringify(bo[k] ?? null) !== stableStringify(co[k] ?? null)) return false;
    }
    if (controlKind === 'drop-param') return param in bo ? !(param in co) : true;
    // benign-value: param present in both, changed, marker-free.
    return param in bo && param in co
      && String(bo[param]) !== String(co[param])
      && !String(co[param]).includes(marker);
  };
  const controlMatchesKind = (a) => {
    const actor = normalizeActor(a.actor);
    if (controlKind === 'strip-auth' ? actor !== 'unauth' : actor !== claimActor) return false;
    if (String(a.request?.method ?? 'GET').toUpperCase()
      !== String(bound.request?.method ?? 'GET').toUpperCase()) return false;
    const url = parseUrl(a.request?.url);
    if (!url || !boundUrl || url.origin !== boundUrl.origin) return false;
    if (!bodyRelation(a.request?.body?.text ?? '')) return false;
    if (controlKind === 'strip-auth') return exactUrlMatch(a.request?.url, bound.request?.url);
    if (controlKind === 'mutate-id') {
      const canon = canonOf(a.request?.url);
      if (!canon || canon.pathTemplate !== requestCanon.pathTemplate
        || canon.params.join('&') !== requestCanon.params.join('&')) return false;
      // Exactly one id slot differs; every other component is identical.
      const aSeg = url.pathname.split('/');
      const bSeg = boundUrl.pathname.split('/');
      if (aSeg.length !== bSeg.length) return false;
      const segDiffs = aSeg.filter((seg, i) => seg !== bSeg[i]);
      const am = queryMap(url);
      const bm = queryMap(boundUrl);
      const queryDiffs = [...bm.keys()].filter((k) => am.get(k) !== bm.get(k));
      if (segDiffs.length + queryDiffs.length !== 1) return false;
      if (segDiffs.length === 1) {
        const idx = aSeg.findIndex((seg, i) => seg !== bSeg[i]);
        return ID_SEGMENT_RE.test(safeDecode(bSeg[idx] || ''))
          && sameQueryExcept(url, boundUrl, null);
      }
      const key = queryDiffs[0];
      return (ID_PARAM_RE.test(key) || ID_SEGMENT_RE.test(bm.get(key) ?? ''))
        && url.pathname === boundUrl.pathname;
    }
    if (!param) return false;
    if (url.pathname !== boundUrl.pathname) return false;
    if (controlKind === 'drop-param') {
      const inQuery = boundUrl.searchParams.has(param);
      const inBody = Boolean(bodyObject(boundBody) && param in bodyObject(boundBody));
      if (!inQuery && !inBody) return false;
      if (url.searchParams.has(param)) return false;
      return sameQueryExcept(url, boundUrl, param);
    }
    // benign-value
    const boundVal = boundUrl.searchParams.get(param);
    const controlVal = url.searchParams.get(param);
    if (boundVal != null || controlVal != null) {
      if (boundVal == null || controlVal == null || boundVal === controlVal) return false;
      if (controlVal.includes(marker)) return false;
    }
    return sameQueryExcept(url, boundUrl, param);
  };

  const matching = (artefacts ?? []).filter((a) => a?.id && a.id !== bound.id
    && isDifferentialArtefact(a) && controlMatchesKind(a));
  const controls = matching.filter((a) => artefactFresh(a, attemptStart));
  if (!controls.length) {
    return {
      blindCheck: finish(check, 'blocked',
        matching.length ? ['artefact-pair-required', 'artefact-stale'] : ['artefact-pair-required']),
      retest: null,
    };
  }
  // No cherry-picking: if any semantically matching fresh control still
  // contains the marker, the pair fails — the latest control is judged.
  const control = latestArtefact(controls);
  const anyMarkerControl = controls.some((a) => artefactBody(a).includes(marker));
  check.checks.scopeChecked = true; // artefacts were scope-checked at capture
  check.treatment = {
    evidenceRef: evidenceRef(bound),
    status: bound.response?.status ?? null,
    actor: claimActor,
    source: 'artefact',
  };
  check.control = {
    evidenceRef: evidenceRef(control),
    status: control.response?.status ?? null,
    actor: normalizeActor(control.actor),
    source: 'artefact',
  };
  // Not tautological: the bound treatment must itself be a success
  // response carrying the marker, and the retest leg only counts as
  // reproduced when the whole pair passes.
  check.checks.treatmentStatus = bound.response?.status >= 200 && bound.response?.status < 300;
  check.checks.treatmentMarker = artefactBody(bound).includes(marker);
  check.checks.controlMarkerAbsent = !anyMarkerControl && !artefactBody(control).includes(marker);
  const cmp = compareResponses(
    { status: bound.response?.status, body: artefactBody(bound) },
    { status: control.response?.status, body: artefactBody(control) },
  );
  check.checks.controlDiffers = cmp.statusSame === false || cmp.dataSame === false;
  const reasons = [];
  if (!check.checks.treatmentStatus) reasons.push('treatment-status-mismatch');
  if (!check.checks.treatmentMarker) reasons.push('marker-absent-in-treatment');
  if (!check.checks.controlMarkerAbsent) reasons.push('marker-in-control');
  if (!check.checks.controlDiffers) reasons.push('control-did-not-differ');
  const retest = retestFromTreatment(check, bound, request, bound.response?.status, claimActor, evidenceRef(bound), marker);
  if (reasons.length) retest.outcome = 'not-reproduced';
  return {
    blindCheck: finish(check, reasons.length ? 'failed' : 'passed', reasons),
    retest,
  };
}

/** Compact append-only attempt summary (capped on the record). */
export function blindAttemptSummary(check) {
  if (!check) return null;
  return {
    at: check.at,
    mode: check.mode,
    outcome: check.outcome,
    controlKind: check.controlKind,
    claimActor: check.claimActor,
    boundEvidenceId: check.boundEvidenceId,
    markerHash: check.markerHash,
    reasons: [...(check.reasons ?? [])].slice(0, 8),
  };
}

/** Human/tool-facing next-step guidance per reason code. */
export const BLIND_REASON_GUIDANCE = Object.freeze({
  'attempts-exhausted': 'Blind attempts for this fingerprint are exhausted (max 3 per hunt); the prior result stands.',
  'control-unknown': `Supply blind.control as one of: ${BLIND_CONTROLS.join(', ')}.`,
  'actor-required': 'Supply blind.actor (unauth, A or B) — the actor the treatment replays as.',
  'actor-unknown': 'blind.actor must be unauth, A or B.',
  'marker-required': 'Supply blind.marker: a specific value only the vulnerable response contains.',
  'marker-too-short': 'blind.marker must be at least 8 chars (or a canary/email-like value).',
  'marker-generic': 'blind.marker is generic page text; pick a specific value (an email, canary or object field) only the vulnerable response contains.',
  'unbound-evidence': 'No supplied evidence artefact matches the retest URL host + path template + parameters and the finding target host. Capture the bound request with http_fetch/differential_test and pass its evidenceRef.',
  'actor-mismatch': 'The bound evidence artefact was captured as a different actor than blind.actor. Capture it as the claimed actor (http_fetch actor, or differential_test) and retry.',
  'marker-not-in-bound-evidence': 'blind.marker does not appear in the bound evidence response. Pick a marker from that response.',
  'evidence-reuse': 'That evidence artefact already backs a different finding in this hunt; capture fresh evidence for this bug.',
  'treatment-actor-not-attacker': 'The treatment actor must be unauth or B (A seeing A\u2019s own data proves nothing, under any family label).',
  'control-actor-invalid': 'strip-auth only proves a bug as actor B against an actor-A reference marker; unauth stripped of auth is the same request.',
  'control-family-mismatch': 'drop-param/benign-value only prove input-driven families (xss/injection/ssrf/redirect/file); use strip-auth/mutate-id with an actor-A reference, or stay candidate.',
  'marker-reflected-input': 'blind.marker appears in the request itself, so its presence in the response is reflection, not proof. Pick result data only the vulnerable response contains.',
  'reflection-not-proof': 'A plain reflected token is not XSS. Use an active payload marker reflected unescaped, or stay candidate.',
  'param-not-bound': 'blind.param does not carry the payload/marker, so dropping or replacing it proves nothing about this bug.',
  'artefact-stale': 'The bound/reference/control evidence is older than 72h (or from the future). Capture fresh differential evidence and retry.',
  'mutate-id-param-not-id': 'mutate-id can only mutate an id-like parameter or path segment.',
  'missing-reference-artefact': 'Run differential_test including actor A so a reference artefact shows the marker belongs to A, then pass all its evidenceRefs.',
  'artefact-pair-required': 'POST and state-changing methods are never replayed fresh (a pair would duplicate the mutation), and TRACE is never replayed. Supply differential_test evidenceRefs (treatment + control actors) for an artefact-pair judgement.',
  'mutate-id-no-id-found': 'mutate-id needs an id-like path segment or query value in the bound URL.',
  'param-required': 'Supply blind.param naming the parameter to drop/replace.',
  'param-not-found': 'blind.param was not found in the bound URL query or body.',
  'control-url-escaped-template': 'The constructed control escaped the bound host/path template and was refused.',
  'treatment-status-mismatch': 'The treatment replay returned a different status than the bound evidence.',
  'marker-absent-in-treatment': 'The marker was absent from the fresh treatment replay — the bug did not reproduce.',
  'marker-in-control': 'The marker also appears in the control response, so it does not prove the bug (public/stored/generic data).',
  'control-did-not-differ': 'The control response did not differ from the treatment.',
  'rate-limited': 'The target rate-limited the pair (429/503); no retry was made. Work another lead and retry later.',
  'governor-rate': 'The noise governor braked the pair; retry later.',
  'governor-backoff': 'The noise governor is in 429/503 backoff for this host; retry later.',
  'treatment-request-error': 'The treatment replay errored before a judgement could be made.',
  'control-request-error': 'The control replay errored before a judgement could be made.',
  'vault-resolution-failed': 'The vault reference could not be resolved for this host.',
  'vault-resolver-unavailable': 'A vaultRef was supplied but no resolver is available in this context.',
  'retest-url-required': 'Supply retest.url (the bound request) with the blind check.',
  'retest-url-invalid': 'retest.url is not a valid URL.',
  'control-url-invalid': 'The bound URL could not be parsed for control construction.',
});

export function blindGuidance(reasons = []) {
  return reasons.map((r) => BLIND_REASON_GUIDANCE[r] ?? r).join(' ');
}
