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
 * Modes: live-pair for safe methods (GET/HEAD/OPTIONS/TRACE; POST only
 * with drop-param / benign-value / strip-auth). State-changing methods
 * are never replayed fresh: artefact-pair judges existing differential
 * artefacts only, and fails closed (candidate) when no pair exists.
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
import { canonicalizeTarget, normalizeActor, normalizeRiskFamily } from './huntGraph.js';

export const BLIND_CHECK_VERSION = 1;
export const BLIND_CONTROLS = Object.freeze(['strip-auth', 'mutate-id', 'drop-param', 'benign-value']);
export const BLIND_MAX_ATTEMPTS = 3;
export const BLIND_ATTEMPT_SUMMARIES_CAP = 5;

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE']);
const POST_CONTROLS = new Set(['drop-param', 'benign-value', 'strip-auth']);
const AUTH_HEADER_RE = /^(authorization|cookie|x-api-key|api-key|x-auth|proxy-authorization|x-csrf.*|x-xsrf.*|.*token.*|.*secret.*|.*session.*)$/i;
const EXCLUDED_EVIDENCE_TOOLS = new Set(['retest', 'blind-treatment', 'blind-control']);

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

const ACCESS_FAMILY_RE = /(access-control|idor|auth-session|authentication|session|broken-access|authorization)/;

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

// ---------------------------------------------------------------------------
// Control construction (pure, code-built — the agent only names the kind)
// ---------------------------------------------------------------------------

function stripAuthHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (!AUTH_HEADER_RE.test(k)) out[k] = v;
  }
  return out;
}

const ID_SEGMENT_RE = /^(\d{1,18}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|[a-z0-9]*\d[a-z0-9_-]{5,})$/i;
const ID_PARAM_RE = /(^id$|_id$|Id$|uuid|guid)/i;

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
      url.searchParams.set(param, randomReplacement(url.searchParams.get(param)));
    } else {
      const queryKey = [...url.searchParams.entries()]
        .find(([k, v]) => ID_PARAM_RE.test(k) || ID_SEGMENT_RE.test(v))?.[0];
      const segIdx = segments.findIndex((s) => ID_SEGMENT_RE.test(decodeURIComponent(s || '')));
      if (queryKey) url.searchParams.set(queryKey, randomReplacement(url.searchParams.get(queryKey)));
      else if (segIdx >= 0) segments[segIdx] = randomReplacement(decodeURIComponent(segments[segIdx]));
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
  const liveAllowed = SAFE_METHODS.has(method) || (method === 'POST' && POST_CONTROLS.has(controlKind));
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
  const targetHost = target ? canonOf(target)?.host : null;
  if (!requestCanon) return { blindCheck: finish(check, 'blocked', ['retest-url-invalid']), retest: null };
  if (targetHost && requestCanon.host !== targetHost) {
    return { blindCheck: finish(check, 'failed', ['unbound-evidence']), retest: null };
  }

  // --- Select the bound artefact in code ---------------------------------
  const eligible = (artefacts ?? []).filter((a) => a?.id
    && !EXCLUDED_EVIDENCE_TOOLS.has(a.tool)
    && Date.parse(a.capturedAt ?? '') <= attemptStart
    && String(a.request?.method ?? 'GET').toUpperCase() === method
    && sameCanonical(canonOf(a.request?.url), requestCanon)
    && (!targetHost || canonOf(a.request?.url)?.host === targetHost));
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
  const actorMatches = eligible.filter((a) => normalizeActor(a.actor) === claimActor && a.actor != null);
  if (!actorMatches.length) {
    return { blindCheck: finish(check, 'failed', ['actor-mismatch']), retest: null };
  }
  check.checks.actorMatch = true;
  const markerMatches = actorMatches.filter((a) => artefactBody(a).includes(marker));
  if (!markerMatches.length) {
    return { blindCheck: finish(check, 'failed', ['marker-not-in-bound-evidence']), retest: null };
  }
  // Artefact-pair mode can only judge differential artefacts: prefer one
  // as the bound treatment when several artefacts match.
  const orderedMatches = liveAllowed
    ? markerMatches
    : [...markerMatches.filter(isDifferentialArtefact), ...markerMatches.filter((a) => !isDifferentialArtefact(a))];
  const bound = orderedMatches.find((a) => !reusedByOther(a)) ?? null;
  if (!bound) {
    return { blindCheck: finish(check, 'failed', ['evidence-reuse']), retest: null };
  }
  check.boundEvidenceId = bound.id;
  check.checks.boundEvidence = true;
  check.checks.markerInBound = true;

  if (!liveAllowed && !isDifferentialArtefact(bound)) {
    // State-changing method with no differential pair to judge: blocked,
    // zero fresh requests, candidate at best.
    return { blindCheck: finish(check, 'blocked', ['artefact-pair-required']), retest: null };
  }

  // --- Access-control / auth-session: reference actor A must hold it too --
  const family = normalizeRiskFamily(bugClass) ?? '';
  if (ACCESS_FAMILY_RE.test(family)) {
    if (claimActor === 'A') {
      return { blindCheck: finish(check, 'failed', ['treatment-actor-not-attacker']), retest: null };
    }
    const reference = (artefacts ?? []).find((a) => a?.id && a.id !== bound.id
      && isDifferentialArtefact(a)
      && normalizeActor(a.actor) === 'A'
      && sameCanonical(canonOf(a.request?.url), requestCanon)
      && artefactBody(a).includes(marker));
    check.checks.referenceMarker = Boolean(reference);
    if (!reference) {
      return {
        blindCheck: finish(check, liveAllowed ? 'failed' : 'blocked',
          liveAllowed ? ['missing-reference-artefact'] : ['artefact-pair-required', 'missing-reference-artefact']),
        retest: null,
      };
    }
  }

  if (!liveAllowed) {
    return artefactPair(userId, chatId, { check, bound, artefacts, request, requestCanon, marker, controlKind, claimActor, param: blind.param ?? null });
  }
  return livePair(userId, chatId, {
    check, bound, request, method, marker, controlKind, claimActor,
    param: blind.param ?? null, blind, assertScope, transport, governor, resolveSecret,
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
    scopeCheck ??= (target) => scope.assertInScope(userId, target, { chatId, method });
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
  const controlMatchesKind = (a) => {
    const reqUrl = String(a.request?.url ?? '');
    const boundUrl = String(bound.request?.url ?? '');
    if (controlKind === 'strip-auth') return normalizeActor(a.actor) === 'unauth';
    if (controlKind === 'mutate-id') return reqUrl !== boundUrl;
    if (controlKind === 'drop-param') {
      if (!param) return true;
      try { return !new URL(reqUrl).searchParams.has(param); } catch { return false; }
    }
    if (controlKind === 'benign-value') {
      return !reqUrl.includes(marker) && !String(a.request?.body?.text ?? '').includes(marker);
    }
    return false;
  };
  const controls = (artefacts ?? []).filter((a) => a?.id && a.id !== bound.id
    && isDifferentialArtefact(a)
    && a.actor != null && normalizeActor(a.actor) !== claimActor
    && sameCanonical(canonOf(a.request?.url), requestCanon)
    && controlMatchesKind(a));
  if (!controls.length) {
    return { blindCheck: finish(check, 'blocked', ['artefact-pair-required']), retest: null };
  }
  const control = controls.find((a) => !artefactBody(a).includes(marker)) ?? controls[0];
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
  check.checks.treatmentStatus = true;
  check.checks.treatmentMarker = artefactBody(bound).includes(marker);
  check.checks.controlMarkerAbsent = !artefactBody(control).includes(marker);
  const cmp = compareResponses(
    { status: bound.response?.status, body: artefactBody(bound) },
    { status: control.response?.status, body: artefactBody(control) },
  );
  check.checks.controlDiffers = cmp.statusSame === false || cmp.dataSame === false;
  const retest = retestFromTreatment(check, bound, request, bound.response?.status, claimActor, evidenceRef(bound), marker);
  const reasons = [];
  if (!check.checks.controlMarkerAbsent) reasons.push('marker-in-control');
  if (!check.checks.controlDiffers) reasons.push('control-did-not-differ');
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
  'treatment-actor-not-attacker': 'For access-control/auth-session, the treatment actor must be unauth or B (A seeing A\u2019s own data proves nothing).',
  'missing-reference-artefact': 'Run differential_test including actor A so a reference artefact shows the marker belongs to A, then pass all its evidenceRefs.',
  'artefact-pair-required': 'State-changing methods are never replayed fresh. Supply differential_test evidenceRefs (treatment + control actors) for an artefact-pair judgement.',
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
