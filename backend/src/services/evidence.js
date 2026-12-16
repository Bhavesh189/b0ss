/**
 * Evidence-bound findings — proof, not attestation (architecture upgrade).
 *
 * A finding only earns "verified" the evidence-bound way when four things
 * exist, all checked in code (assessVerifiedGate):
 *   1. reproduction steps (text a human could follow),
 *   2. at least one captured evidence artefact bound to the target
 *      (request/response, credential-redacted before it ever touches disk,
 *      content-hashed; a retest artefact never counts as this leg),
 *   3. a retest record: the bound request replayed through a scope check,
 *      with the outcome recorded, and
 *   4. a passed blind check (blindCheck.js): a code-run treatment/control
 *      pair where the marker appears in the treatment and is absent from
 *      a code-constructed control. Steps + evidence + reproduced retest
 *      without the blind pair is only evidence-candidate — including
 *      pre-blind records, which read as candidate, never grandfathered.
 * Legacy records (reproduced flag + steps, no artefacts) still read back and
 * still count as legacy-verified — see verificationClass / countFindings —
 * so old hunts and the existing verify_finding tool keep working. They are
 * self-attested reproduction only: never presented as plain confirmed /
 * evidence-verified, and they do not teach the learning memory.
 *
 * Artefacts live beside findings.json:
 *   workspace/evidence/<chatId>/http/<evidenceId>.json
 * (inside the per-user workspace, so Library/quota/wipe/export already cover
 * them). Bodies are excerpt-capped; the hash covers the redacted artefact.
 */
import crypto from 'node:crypto';
import { getStore, safeSegment } from '../storage/userData.js';
import { errors } from '../lib/errors.js';
import { id as newId } from '../lib/crypto.js';
import { redactSecrets } from '../lib/redact.js';
import { canonicalizeTarget, hashValue, normalizeRiskFamily, stableStringify } from './huntGraph.js';
import { scopeCheckedFetch } from './brakes.js';
import { assertQuota } from '../storage/workspace.js';

export const EVIDENCE_CAPS = Object.freeze({
  bodyChars: 32768, // per request/response excerpt stored
  headerValueChars: 512,
  headers: 64,
  urlChars: 1024,
});

const SENSITIVE_HEADER_RE = /^(authorization|cookie|set-cookie|x-api-key|api-key|x-auth|proxy-authorization|x-csrf|x-xsrf|.*token.*|.*secret.*|.*password.*|.*session.*)$/i;
const SENSITIVE_FIELD_RE = /(password|passwd|secret|token|api[_-]?key|authorization|cookie|session|otp|pin|cvv|card)/i;

// ---------------------------------------------------------------------------
// Redaction (pure) — credentials must never reach disk
// ---------------------------------------------------------------------------

export function redactHeaders(headers = {}) {
  const out = {};
  const entries = headers instanceof Map
    ? [...headers.entries()]
    : Array.isArray(headers)
      ? headers.map((h) => (Array.isArray(h) ? h : [h?.name, h?.value]))
      : Object.entries(headers ?? {});
  for (const [rawName, rawValue] of entries.slice(0, EVIDENCE_CAPS.headers)) {
    const name = String(rawName ?? '').toLowerCase().trim();
    if (!name) continue;
    out[name] = SENSITIVE_HEADER_RE.test(name)
      ? '[redacted]'
      : redactSecrets(String(rawValue ?? '')).slice(0, EVIDENCE_CAPS.headerValueChars);
  }
  return out;
}

/** URL with credentials and sensitive query values removed. */
export function redactUrl(rawUrl) {
  const raw = String(rawUrl ?? '');
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_FIELD_RE.test(key)) url.searchParams.set(key, '[redacted]');
    }
    return redactSecrets(url.toString()).slice(0, EVIDENCE_CAPS.urlChars);
  } catch {
    return redactSecrets(raw).slice(0, EVIDENCE_CAPS.urlChars);
  }
}

/** Body text with secret shapes and sensitive form/JSON fields masked. */
export function redactBody(body) {
  if (body == null) return '';
  let text = Buffer.isBuffer(body) ? body.toString('utf8') : typeof body === 'string' ? body : stableStringify(body);
  // JSON / form fields: "password": "x", password=x, "token":"x" …
  text = text.replace(
    /(["']?(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|session|otp)["']?\s*[:=]\s*["']?)([^"'\s,&}]+)/gi,
    '$1[redacted]',
  );
  return redactSecrets(text);
}

function excerpt(body) {
  const redacted = redactBody(body);
  const bytes = Buffer.byteLength(typeof body === 'string' || Buffer.isBuffer(body) ? body : stableStringify(body ?? ''), 'utf8');
  return {
    text: redacted.slice(0, EVIDENCE_CAPS.bodyChars),
    bytes,
    truncated: redacted.length > EVIDENCE_CAPS.bodyChars,
    // Hash of the REDACTED text: verifiable later without storing secrets.
    sha256: crypto.createHash('sha256').update(redacted).digest('hex'),
  };
}

// ---------------------------------------------------------------------------
// Capture / read artefacts
// ---------------------------------------------------------------------------

export function evidenceDirRel(chatId) {
  return `workspace/evidence/${safeSegment(chatId)}/http`;
}

function evidenceFile(userId, chatId, evidenceId) {
  return getStore().userPath(userId, `${evidenceDirRel(chatId)}/${safeSegment(evidenceId)}.json`);
}

/**
 * Persist one redacted request/response pair and return its reference.
 * The ref is what a finding stores; the artefact is what a triager reads.
 */
export async function captureHttpEvidence(userId, chatId, {
  request = {}, response = {}, tool = null, actor = null, at = null, note = null,
} = {}) {
  const evidenceId = newId('ev');
  const capturedAt = at ? new Date(at).toISOString() : new Date().toISOString();
  const artefact = {
    id: evidenceId,
    kind: 'http',
    chatId: String(chatId),
    capturedAt,
    tool: tool ? String(tool).slice(0, 64) : null,
    actor: actor ? String(actor).slice(0, 16) : null,
    note: note ? String(note).slice(0, 500) : null,
    request: {
      method: String(request.method ?? 'GET').toUpperCase().slice(0, 10),
      url: redactUrl(request.url ?? ''),
      headers: redactHeaders(request.headers),
      body: excerpt(request.body ?? ''),
    },
    response: {
      status: Number.isFinite(response.status) ? response.status : null,
      headers: redactHeaders(response.headers),
      body: excerpt(response.body ?? response.text ?? ''),
    },
  };
  artefact.hash = hashValue({ request: artefact.request, response: artefact.response });
  await assertQuota(userId, Buffer.byteLength(JSON.stringify(artefact), 'utf8'));
  const file = evidenceFile(userId, chatId, evidenceId);
  await getStore().withLock(file, () => getStore().writeJsonFile(file, artefact));
  return evidenceRef(artefact);
}

/** The small reference stored on a finding (no bodies). */
export function evidenceRef(artefact) {
  return {
    id: artefact.id,
    kind: artefact.kind ?? 'http',
    path: `evidence/${artefact.chatId}/http/${artefact.id}.json`,
    hash: artefact.hash,
    method: artefact.request?.method ?? null,
    url: artefact.request?.url ?? null,
    status: artefact.response?.status ?? null,
    actor: artefact.actor ?? null,
    tool: artefact.tool ?? null,
    capturedAt: artefact.capturedAt,
  };
}

/** Read an artefact back and verify its content hash. */
export async function readEvidence(userId, chatId, refOrId) {
  const evidenceId = typeof refOrId === 'string' ? refOrId : refOrId?.id;
  if (!evidenceId) throw errors.validation('An evidence id or reference is required');
  const artefact = await getStore().readJsonFile(evidenceFile(userId, chatId, evidenceId), null).catch(() => null);
  if (!artefact) return { ok: false, evidence: null, hashOk: false };
  const recomputed = hashValue({ request: artefact.request, response: artefact.response });
  return { ok: true, evidence: artefact, hashOk: recomputed === artefact.hash };
}

// ---------------------------------------------------------------------------
// Fingerprint + dedup (pure)
// ---------------------------------------------------------------------------

const FAMILY_ALIASES = [
  [/(idor|access-control|broken-access|authorization|privilege)/, 'access-control'],
  [/(auth|session|jwt|oauth|login)/, 'auth-session'],
  [/(xss|cross-site-scripting)/, 'xss'],
  [/(sqli|sql-injection|injection)/, 'injection'],
  [/(ssrf|redirect)/, 'ssrf-redirect'],
  [/(info|disclosure|exposure|leak)/, 'info-disclosure'],
  [/(header|cors|config)/, 'headers-config'],
  [/(file|upload|traversal)/, 'file-handling'],
  [/(business|logic|race)/, 'business-logic'],
];

/** Canonical bug family: relabelling IDOR as access-control is the same
 * bug; distinct families stay distinct. */
export function canonicalFamily(bugClass) {
  const slug = normalizeRiskFamily(bugClass) ?? 'general';
  for (const [re, family] of FAMILY_ALIASES) if (re.test(slug)) return family;
  return slug;
}

const OBJECT_SEGMENT_RE = /^(\d{1,18}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})$/i;
const OBJECT_PARAM_RE = /(^id$|_id$|Id$|uuid|guid)/i;

/** Concrete object identity in a target URL, hashed — never stored raw. */
function objectIdentity(target) {
  try {
    const url = new URL(String(target).includes('://') ? String(target) : `https://${target}`);
    const parts = [];
    for (const seg of url.pathname.split('/').filter(Boolean)) {
      if (OBJECT_SEGMENT_RE.test(decodeURIComponent(seg))) parts.push(`seg:${hashValue(seg).slice(0, 16)}`);
    }
    for (const [k, v] of [...url.searchParams.entries()].sort()) {
      if (OBJECT_PARAM_RE.test(k)) parts.push(`${k}:${hashValue(v).slice(0, 16)}`);
    }
    return parts.join(',');
  } catch { return ''; }
}

/**
 * Stable identity of a finding: canonical family + method + canonical
 * asset + concrete object identity + parameter names (+ the vulnerable
 * parameter when known). Family+target alone merged distinct bugs —
 * GET vs DELETE on one object, IDOR on /users/2 vs /users/3, XSS in ?q
 * vs ?name are different findings. Title is only a fallback when there
 * is no target, so rewording a title does not create a duplicate.
 */
export function findingFingerprint({ bugClass = null, target = null, title = null, method = null, param = null } = {}) {
  const canon = target ? canonicalizeTarget(target, { method }) : null;
  const family = canonicalFamily(bugClass);
  const verb = String(method ?? 'GET').toUpperCase().slice(0, 10);
  const basis = canon
    ? `${family}|${verb}|${canon.key}|obj:${objectIdentity(target)}|param:${param ? String(param).slice(0, 64) : ''}`
    : `${family}|${verb}|title:${String(title ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 120)}`;
  return `fp_${hashValue(basis).slice(0, 24)}`;
}

function recordFingerprint(record) {
  return record?.fingerprint ?? findingFingerprint({
    ...(record ?? {}),
    method: record?.method ?? record?.retest?.method ?? null,
    param: record?.param ?? record?.blindCheck?.param ?? null,
  });
}

const CLASS_STRENGTH = Object.freeze({
  'evidence-verified': 4,
  'evidence-candidate': 3,
  'legacy-verified': 2,
  suspected: 1,
});

const STRENGTH = (r) => (r?.kind === 'finding' ? (CLASS_STRENGTH[verificationClass(r)] ?? 1) : 0);

/** One record per fingerprint, keeping the strongest class
 * (blind-passed 4 > candidate 3 > legacy 2 > suspected 1). */
export function dedupeFindings(records = []) {
  const byFingerprint = new Map();
  for (const record of records ?? []) {
    if (!record || record.kind === 'observation') continue;
    const fp = recordFingerprint(record);
    const existing = byFingerprint.get(fp);
    if (!existing || STRENGTH(record) > STRENGTH(existing)) byFingerprint.set(fp, record);
  }
  return [...byFingerprint.values()];
}

// ---------------------------------------------------------------------------
// The verified gate (pure assessment + scope-checked retest)
// ---------------------------------------------------------------------------

/** Refs that can serve as the captured-evidence leg: a retest or
 * blind-captured artefact can never be its own evidence. */
export function evidenceLegRefs(evidenceRefs = []) {
  return (Array.isArray(evidenceRefs) ? evidenceRefs : [])
    .filter((r) => r?.id && r?.hash && !['retest', 'blind-treatment', 'blind-control'].includes(r.tool));
}

function hasSteps(record) {
  return String(record?.reproduction ?? '').trim().length > 0;
}

function hasReproducedRetest(record) {
  return record?.retest?.scopeChecked === true && record?.retest?.outcome === 'reproduced';
}

/** A retest that would "reproduce" against any page (no expected status,
 * no expected body, no blind marker judgement) is tautological and
 * earns nothing — not even candidate. */
function retestIsTautological(record) {
  const retest = record?.retest;
  if (!retest || retest.blind === true) return false;
  return retest.expect?.status == null && !retest.expect?.bodyContainsHash;
}

/** Evidence/retest/target binding: when URLs are present they must agree
 * on host + path template (+ method for retest vs evidence). A homepage
 * artefact + a retest of some other URL is not a candidate for this
 * finding. Missing URL fields (legacy constructed records) do not fail. */
function refsBindToRecord(record, refs) {
  const targetCanon = record?.target ? canonicalizeTarget(record.target) : null;
  const retestCanon = record?.retest?.url ? canonicalizeTarget(record.retest.url) : null;
  const retestMethod = record?.retest?.method ? String(record.retest.method).toUpperCase() : null;
  return refs.some((ref) => {
    const refCanon = ref?.url ? canonicalizeTarget(ref.url) : null;
    if (refCanon && targetCanon
      && (refCanon.host !== targetCanon.host
        || (targetCanon.pathTemplate !== '/' && refCanon.pathTemplate !== targetCanon.pathTemplate))) return false;
    if (refCanon && retestCanon
      && (refCanon.host !== retestCanon.host || refCanon.pathTemplate !== retestCanon.pathTemplate
        || refCanon.params.join('&') !== retestCanon.params.join('&'))) return false;
    if (ref?.method && retestMethod && String(ref.method).toUpperCase() !== retestMethod) return false;
    return true;
  });
}

/** Blind pair passed and bound to an evidence ref on this record. */
export function isBlindPassed(record) {
  const blind = record?.blindCheck;
  if (!blind || blind.outcome !== 'passed' || !blind.boundEvidenceId) return false;
  if (blind.checks?.scopeChecked !== true) return false;
  return evidenceLegRefs(record.evidenceRefs).some((r) => r.id === blind.boundEvidenceId);
}

/**
 * The only confirmed class: steps + bound captured evidence + reproduced
 * scope-checked retest + a passed blind treatment/control pair.
 */
export function isEvidenceBoundVerified(record) {
  if (!Boolean(
    record?.kind === 'finding' &&
    record?.status === 'verified' &&
    hasSteps(record) &&
    evidenceLegRefs(record.evidenceRefs).length > 0 &&
    hasReproducedRetest(record) &&
    isBlindPassed(record),
  )) return false;
  const boundRef = evidenceLegRefs(record.evidenceRefs)
    .find((r) => r.id === record.blindCheck.boundEvidenceId);
  if (boundRef?.actor && record.blindCheck.claimActor
    && String(boundRef.actor).toLowerCase() !== String(record.blindCheck.claimActor).toLowerCase()) return false;
  return refsBindToRecord(record, boundRef ? [boundRef] : []);
}

/**
 * Steps + captured evidence + reproduced retest, but the blind pair is
 * absent, failed or blocked. Pre-blind evidence records land here on
 * read — no grandfathering into evidence-verified.
 */
export function isEvidenceCandidate(record) {
  return Boolean(
    record?.kind === 'finding' &&
    !isEvidenceBoundVerified(record) &&
    hasSteps(record) &&
    evidenceLegRefs(record.evidenceRefs).length > 0 &&
    hasReproducedRetest(record) &&
    !retestIsTautological(record) &&
    refsBindToRecord(record, evidenceLegRefs(record.evidenceRefs)),
  );
}

/**
 * The one classification every surface (report, summary, tool note, API)
 * must use, so a self-attestation can never be dressed up as proof:
 *   'evidence-verified'  — blind treatment/control pair passed on bound
 *                          captured proof. The only confirmed class, and
 *                          the only one that teaches the learning memory.
 *   'evidence-candidate' — captured proof + reproduced retest, blind pair
 *                          absent/failed/blocked. NOT confirmed.
 *   'legacy-verified'    — status 'verified' on the reproduced flag +
 *                          steps alone, with no captured proof bound.
 *   'suspected'          — everything else. Never a confirmed bug.
 * Derived from the stored record on every read; never trusted from a
 * stored `verificationClass` field, which could be stale or forged.
 */
export function verificationClass(record) {
  if (isEvidenceBoundVerified(record)) return 'evidence-verified';
  if (isEvidenceCandidate(record)) return 'evidence-candidate';
  if (record?.kind === 'finding' && record?.status === 'verified'
    && hasSteps(record) && record?.reproduced !== false) return 'legacy-verified';
  return 'suspected';
}

/** A copy of the record carrying its derived verificationClass. The stored
 * record is never mutated, and the class is not persisted as authoritative
 * data — it is recomputed from status/evidence/retest/blind on each read. */
export function annotateFinding(record) {
  if (!record || typeof record !== 'object') return record;
  return { ...record, verificationClass: verificationClass(record) };
}

/**
 * Program-checked gate. Returns { ok, missing[] } — never trusts a bare
 * "reproduced: true" claim when evidence is being asserted, and the
 * blind leg is mandatory: without a passed blind pair bound to one of
 * the evidence refs the best a record can be is evidence-candidate.
 */
export function assessVerifiedGate({ reproduction = '', steps = null, evidenceRefs = [], retest = null, blindCheck = null } = {}) {
  const missing = [];
  const stepsText = String(steps ?? reproduction ?? '').trim();
  if (!stepsText) missing.push('reproduction-steps');
  const refs = evidenceLegRefs(evidenceRefs);
  if (!refs.length) missing.push('evidence');
  if (!retest) missing.push('retest');
  else {
    if (retest.scopeChecked !== true) missing.push('retest-scope-check');
    if (retest.outcome !== 'reproduced') missing.push('retest-reproduced');
    if (retest.blind !== true && retest.expect?.status == null && !retest.expect?.bodyContainsHash) {
      missing.push('retest-expectation');
    }
  }
  const blindOk = Boolean(
    blindCheck?.outcome === 'passed' &&
    blindCheck?.checks?.scopeChecked === true &&
    blindCheck?.boundEvidenceId &&
    refs.some((r) => r.id === blindCheck.boundEvidenceId),
  );
  if (!blindOk) missing.push('blind-check');
  return { ok: missing.length === 0, missing };
}

/**
 * Replay a bound request through a scope check and record the outcome.
 * `assertScope(userId, url, {chatId})` and `transport(url, opts)` are
 * injectable for tests; by default the real scope guard + safeFetch are
 * loaded lazily (keeps this module importable without Mongo).
 * expect: { status?, bodyContains? } — what "reproduced" means for this bug.
 * The retest evidence artefact is captured (redacted) either way.
 */
export async function performRetest(userId, chatId, {
  request = {}, expect = {}, actor = null, assertScope = null, transport = null, capture = true,
} = {}) {
  const url = String(request.url ?? '');
  if (!url) throw errors.validation('A retest needs the bound request URL');
  const method = String(request.method ?? 'GET').toUpperCase();
  if (transport) {
    // Injected transport (tests / caller-owned fetch): scope first, always —
    // a retest must never become an out-of-scope request. A scope refusal
    // throws; it is never recorded as a mere retest "error".
    const scopeCheck = assertScope ?? (async (uid, target, opts) => {
      const scope = await import('./scope.js');
      return scope.assertInScope(uid, target, opts);
    });
    await scopeCheck(userId, url, { chatId, method });
  }
  let response;
  try {
    if (transport) {
      response = await transport(url, { method, headers: request.headers ?? {}, body: request.body });
    } else {
      // Default path: scope-checked fetch, so every redirect hop is checked
      // before it is followed (safeFetch alone would not scope-check hops).
      const scope = await import('./scope.js');
      response = await scopeCheckedFetch(url, {
        method,
        headers: request.headers ?? {},
        body: request.body,
        assertScope: assertScope
          ? (target, hopMethod) => assertScope(userId, target, { chatId, method: hopMethod ?? method })
          : (target, hopMethod) => scope.assertInScope(userId, target, { chatId, method: hopMethod ?? method }),
        // Raw transport: fetch() forbids TRACE, a legitimate retest method.
        transport: (target, opts) => scope.rawHttpTransport(target, opts),
      });
    }
  } catch (err) {
    if (err?.code === 'forbidden') throw err; // out-of-scope hop: refuse, don't record
    return {
      at: new Date().toISOString(), scopeChecked: true, outcome: 'error',
      method, url: redactUrl(url), status: null, actor,
      error: String(err?.message ?? err).slice(0, 300), evidenceRef: null,
    };
  }
  const bodyText = typeof response.body === 'string' ? response.body : response.text?.() ?? '';
  const statusOk = expect.status == null || response.status === expect.status;
  const bodyOk = !expect.bodyContains || bodyText.includes(String(expect.bodyContains));
  const reproduced = statusOk && bodyOk;
  const ref = capture
    ? await captureHttpEvidence(userId, chatId, {
        request, response: { status: response.status, headers: response.headers, body: bodyText },
        tool: 'retest', actor, note: reproduced ? 'retest: reproduced' : 'retest: not reproduced',
      })
    : null;
  return {
    at: new Date().toISOString(),
    scopeChecked: true,
    outcome: reproduced ? 'reproduced' : 'not-reproduced',
    method,
    url: redactUrl(url),
    status: response.status ?? null,
    actor,
    // Deprecated agent expectation: judged for the candidate leg only,
    // stored as hash+length so a marker/secret is never persisted raw.
    expect: {
      status: expect.status ?? null,
      bodyContainsHash: expect.bodyContains ? hashValue(String(expect.bodyContains)) : null,
      bodyContainsLen: expect.bodyContains ? String(expect.bodyContains).length : 0,
    },
    evidenceRef: ref,
  };
}

// ---------------------------------------------------------------------------
// Canonical counting (pure) — one definition of "how many findings"
// ---------------------------------------------------------------------------

/**
 * The single counting helper reports/summaries should use. Distinguishes
 * evidence-bound verified from legacy self-attested verified, and dedupes
 * by fingerprint so the same bug recorded twice counts once.
 */
export function countFindings(records = []) {
  const all = Array.isArray(records) ? records : [];
  const findings = all.filter((r) => r?.kind === 'finding');
  const observations = all.filter((r) => r?.kind === 'observation');
  const verified = findings.filter((r) => r.status === 'verified');
  const evidenceBound = findings.filter(isEvidenceBoundVerified);
  const candidates = findings.filter(isEvidenceCandidate);
  const legacy = findings.filter((r) => verificationClass(r) === 'legacy-verified');
  const unique = dedupeFindings(findings);
  const uniqueByClass = (cls) => unique.filter((r) => verificationClass(r) === cls).length;
  const uniqueEvidenceBoundVerified = uniqueByClass('evidence-verified');
  const uniqueEvidenceCandidate = uniqueByClass('evidence-candidate');
  const uniqueLegacyVerified = uniqueByClass('legacy-verified');
  // Suspected = unique suspected findings (deduped by fingerprint, keeping
  // the strongest record) + every observation. Observations are not
  // findings and carry no fingerprint, so each one counts once.
  const uniqueSuspected = uniqueByClass('suspected') + observations.length;
  // Verified tiers only (blind-passed + legacy): a candidate is not
  // verified, however strong its captured proof looks.
  const uniqueVerified = uniqueEvidenceBoundVerified + uniqueLegacyVerified;
  return {
    total: all.length,
    findings: findings.length,
    observations: observations.length,
    verified: verified.length,
    evidenceBoundVerified: evidenceBound.length,
    evidenceCandidate: candidates.length,
    legacyVerified: legacy.length,
    unverified: all.length - verified.length,
    uniqueFindings: unique.length,
    uniqueVerified,
    uniqueEvidenceBoundVerified,
    uniqueEvidenceCandidate,
    uniqueLegacyVerified,
    uniqueSuspected,
    // Unique counts split by verificationClass — the split reports,
    // summaries and the API should display.
    verificationClasses: {
      evidenceVerified: uniqueEvidenceBoundVerified,
      evidenceCandidate: uniqueEvidenceCandidate,
      legacyVerified: uniqueLegacyVerified,
      suspected: uniqueSuspected,
    },
  };
}
