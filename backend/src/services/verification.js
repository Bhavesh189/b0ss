/**
 * Finding verification — the line between "looks like a bug" and "is a bug".
 *
 * Every candidate finding is recorded in the hunt's evidence file
 * (evidence/<chatId>/findings.json) with a status, and read back with a
 * derived verificationClass (evidence.js — recomputed on read, never
 * persisted as authoritative data):
 *   evidence-verified — captured proof + reproduced retest + a passed
 *                       blind treatment/control pair (blindCheck.js).
 *                       The only class presented as confirmed.
 *   evidence-candidate— captured proof + reproduced retest, blind pair
 *                       absent/failed/blocked (incl. pre-blind records).
 *                       NOT confirmed.
 *   legacy-verified   — reproduced flag + steps, no captured artefacts.
 *                       Self-attested only; labelled as such everywhere.
 *   suspected         — unverified findings and observations. NEVER a bug.
 *
 * The hunt report (buildHuntReport / writeHuntReport) prints each class in
 * its own labelled section. A hunt with no evidence-verified findings still
 * ends with a report that says so — what was tested, what was not found,
 * what is left.
 *
 * Only evidence-verified (blind-passed) findings feed the learning memory
 * (see memory.js): a technique is recorded as "worked" per target type
 * only when the blind pair proved it, so later hunts try proven
 * techniques first. A candidate or legacy self-attestation teaches
 * nothing.
 */
import fsp from 'node:fs/promises';
import { id } from '../lib/crypto.js';
import { writeFile, noteQuotaDelta } from '../storage/workspace.js';
import { getStore, safeSegment, userData } from '../storage/userData.js';
import { errors } from '../lib/errors.js';
import { annotateFinding, assessVerifiedGate, countFindings, dedupeFindings, findingFingerprint, isBlindPassed, isEvidenceBoundVerified, isEvidenceCandidate, markEvidenceBound, redactUrl, verificationClass } from './evidence.js';
import { redactSecrets } from '../lib/redact.js';
import { blindAttemptSummary, BLIND_ATTEMPT_SUMMARIES_CAP } from './blindCheck.js';
import { authzReportAppendix } from './authzMatrix.js';
import { logicReportAppendix } from './huntLogic.js';
import { eliteMediaForFinding, listHuntMedia, markMediaBound, mediaPresentation } from './huntMedia.js';

// Canonical counting lives in evidence.js; re-exported so report/summary code
// has one import site for "how many findings, of what strength".
export { annotateFinding, countFindings, isBlindPassed, isEvidenceBoundVerified, isEvidenceCandidate, verificationClass };

export const EVIDENCE_DIR = 'evidence';

/** Workspace path of one hunt's evidence file. The chat id is a safe
 * segment: a crafted id can never walk into another hunt's directory. */
export function findingsPath(chatId) {
  return `${EVIDENCE_DIR}/${safeSegment(chatId)}/findings.json`;
}

function findingsFile(userId, chatId) {
  return getStore().userPath(userId, `workspace/${findingsPath(chatId)}`);
}

/** Bounded records per hunt: observations ring out first; findings are
 * never silently dropped — at the cap, recording fails visibly. */
export const FINDINGS_CAPS = Object.freeze({ records: 1000, observations: 500 });

/**
 * Guarded read (Cycle 17): corrupt findings quarantine + throw
 * storage_corrupt. The old catch-all returned [] and the next record
 * overwrote the remains with a one-item file — every prior finding
 * gone. Only a genuinely absent file reads as empty.
 */
async function readRecords(userId, chatId) {
  return getStore().readJsonGuarded(findingsFile(userId, chatId), [], {
    validate: (doc) => Array.isArray(doc),
  });
}

async function writeRecords(userId, chatId, records) {
  const file = findingsFile(userId, chatId);
  const before = await fsp.stat(file).then((s) => s.size).catch(() => 0);
  const text = JSON.stringify(records, null, 2);
  await getStore().writeJsonFile(file, records);
  noteQuotaDelta(userId, Buffer.byteLength(text) - before);
  return records;
}

/** Serialise findings read-modify-write (parallel workers used to lose
 * each other's records) with a brief retry on lock contention. */
async function withFindingsLock(userId, chatId, fn) {
  const store = getStore();
  const file = findingsFile(userId, chatId);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await store.withLock(file, fn);
    } catch (err) {
      if (err?.code !== 'storage_busy' || attempt >= 2) throw err;
      await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
    }
  }
}

/** User-visible quarantine state for this hunt's findings, or null. */
export async function findingsStorageStatus(userId, chatId) {
  const marker = await getStore().quarantineStatus(findingsFile(userId, chatId));
  return marker ? { kind: 'findings', corrupt: true, ...marker } : null;
}

/** Explicit recovery: 'restore' quarantined bytes or 'discard' the
 * marker to start fresh (bytes retained). Never implicit. */
export async function recoverFindings(userId, chatId, { action = 'discard' } = {}) {
  return getStore().recoverQuarantine(findingsFile(userId, chatId), { action });
}

function cleanStr(v, max = 2000) {
  return redactSecrets(String(v ?? '')).slice(0, max);
}

/** Stored target: credentials in query AND path never persist. */
function cleanTarget(v) {
  return v ? redactUrl(String(v)).slice(0, 300) : null;
}

/** Deep bound + redact for caller-supplied retest/blindCheck objects:
 * strings capped/redacted (URLs path-secret-safe), arrays/keys/depth
 * bounded, so a stored record can never balloon or carry a credential. */
function capDeep(value, depth = 0) {
  if (value == null || typeof value === 'boolean') return value ?? null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    return (/^https?:\/\//i.test(value) ? redactUrl(value) : redactSecrets(value)).slice(0, 1000);
  }
  if (depth > 6) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => capDeep(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 80)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[String(k).slice(0, 80)] = capDeep(v, depth + 1);
    }
    return out;
  }
  return null;
}

/** Evidence refs stored on a finding: allowlisted small fields only. */
function sanitizeEvidenceRef(ref) {
  if (!ref?.id) return null;
  return {
    id: String(ref.id).slice(0, 80),
    kind: ref.kind ? String(ref.kind).slice(0, 32) : 'http',
    path: ref.path ? String(ref.path).slice(0, 200) : null,
    hash: ref.hash ? String(ref.hash).slice(0, 128) : null,
    method: ref.method ? String(ref.method).toUpperCase().slice(0, 10) : null,
    url: ref.url ? redactUrl(ref.url).slice(0, 1024) : null,
    status: Number.isFinite(ref.status) ? ref.status : null,
    actor: ref.actor ? String(ref.actor).slice(0, 16) : null,
    tool: ref.tool ? String(ref.tool).slice(0, 64) : null,
    capturedAt: ref.capturedAt ? String(ref.capturedAt).slice(0, 40) : null,
  };
}

const sanitizeRefs = (refs) => (refs ?? []).map(sanitizeEvidenceRef).filter(Boolean);

/** Media refs stored on a finding: allowlisted small fields only (the
 * manifest on disk is the truth; a ref alone never proves media). */
function sanitizeMediaRef(ref) {
  if (!ref?.id || !/^med_[A-Za-z0-9_-]+$/.test(String(ref.id))) return null;
  return {
    id: String(ref.id).slice(0, 80),
    kind: 'reproduction-media',
    findingId: ref.findingId ? String(ref.findingId).slice(0, 80) : null,
    fingerprint: ref.fingerprint ? String(ref.fingerprint).slice(0, 80) : null,
    boundEvidenceId: ref.boundEvidenceId ? String(ref.boundEvidenceId).slice(0, 80) : null,
    outcome: ['reproduced', 'failed-attempt', 'partial', 'completed-no-expectation'].includes(ref.outcome)
      ? ref.outcome : 'failed-attempt',
    captureMethod: ['playwright-recordVideo', 'frame-sequence-ffmpeg', 'frame-sequence'].includes(ref.captureMethod)
      ? ref.captureMethod : 'frame-sequence',
    manifestPath: ref.manifestPath ? String(ref.manifestPath).slice(0, 240) : null,
    manifestHash: ref.manifestHash ? String(ref.manifestHash).slice(0, 128) : null,
    recordingPath: ref.recordingPath ? String(ref.recordingPath).slice(0, 240) : null,
    screenshots: Number.isFinite(ref.screenshots) ? Math.max(0, Math.min(ref.screenshots, 64)) : 0,
    bytes: Number.isFinite(ref.bytes) ? Math.max(0, ref.bytes) : 0,
    actor: ref.actor ? String(ref.actor).slice(0, 16) : null,
    capturedAt: ref.capturedAt ? String(ref.capturedAt).slice(0, 40) : null,
  };
}
const sanitizeMediaRefs = (refs) => (refs ?? []).map(sanitizeMediaRef).filter(Boolean);

/** Cap media refs at 5, reproduced recordings kept over failed attempts. */
function retainMediaRefs(refs, cap = 5) {
  const unique = (refs ?? []).filter((ref, i, all) => ref?.id && all.findIndex((r) => r.id === ref.id) === i);
  if (unique.length <= cap) return unique;
  const reproduced = unique.filter((r) => r.outcome === 'reproduced');
  const rest = unique.filter((r) => r.outcome !== 'reproduced');
  return [...reproduced, ...rest].slice(0, cap);
}

/** Enforce the records bound before a push: oldest observations ring
 * out; a file full of findings refuses visibly instead of dropping one. */
function admitRecord(records, kind) {
  const observations = records.filter((r) => r.kind === 'observation');
  if (kind === 'observation' && observations.length >= FINDINGS_CAPS.observations) {
    const idx = records.findIndex((r) => r.kind === 'observation');
    if (idx !== -1) records.splice(idx, 1);
  }
  if (records.length >= FINDINGS_CAPS.records) {
    const idx = records.findIndex((r) => r.kind === 'observation');
    if (idx !== -1) records.splice(idx, 1);
    else throw errors.fileTooLarge(`Findings storage for this hunt is full (${FINDINGS_CAPS.records} records); refusing to drop a finding`);
  }
}

/** Cap evidence refs at 50 WITHOUT ever dropping the blind-bound ref or
 * the blind treatment/control refs — slicing those away would silently
 * downgrade a blind-passed finding. */
export function retainEvidenceRefs(refs, blindCheck, cap = 50) {
  const unique = (refs ?? []).filter((ref, i, all) => ref?.id && all.findIndex((r) => r.id === ref.id) === i);
  if (unique.length <= cap) return unique;
  const keepIds = new Set([
    blindCheck?.boundEvidenceId,
    blindCheck?.treatment?.evidenceRef?.id,
    blindCheck?.control?.evidenceRef?.id,
  ].filter(Boolean));
  const kept = unique.filter((r) => keepIds.has(r.id));
  const rest = unique.filter((r) => !keepIds.has(r.id));
  return [...kept, ...rest.slice(-Math.max(0, cap - kept.length))];
}

/**
 * Learning memory: only a blind-passed evidence-verified finding teaches
 * a "worked" lesson. Candidate/legacy records must never train later
 * hunts. Callers invoke this only on the transition into blind-passed,
 * so re-recording the same bug teaches once.
 */
async function recordEvidenceLesson(userId, chatId, record) {
  if (!isEvidenceBoundVerified(record)) return;
  const { recordHuntLesson, targetTypeFor } = await import('./memory.js');
  await recordHuntLesson(userId, {
    targetType: targetTypeFor({ host: record.target }),
    technique: `${record.bugClass ?? 'general'}: ${record.title}`,
    outcome: 'worked',
    target: record.target,
    detail: `Evidence-verified ${record.severity} — ${record.title}`,
    chatId,
  }).catch(() => {});
}

/**
 * Records a candidate finding.
 *
 * Legacy path (kept for compatibility, labelled honestly): `reproduced`
 * true AND reproduction steps given earns status 'verified' with class
 * 'legacy-verified' — self-attested, no captured proof, not confirmed and
 * no learning lesson; anything else is 'unverified' / 'suspected'.
 *
 * Evidence-bound path: when the caller supplies evidenceRefs, a retest
 * and/or a blindCheck (or requireEvidenceGate), the program-checked gate
 * in evidence.js decides instead — steps + bound captured evidence + a
 * scope-checked retest that reproduced + a passed blind treatment/control
 * pair. Without the blind pair the record is evidence-candidate at best
 * (gateMissing names 'blind-check'); it is never silently upgraded and
 * teaches no lesson. Findings on this path are deduplicated by
 * fingerprint (bug class + canonical target): re-recording the same bug
 * merges evidence into the existing record and can upgrade it. The
 * latest blind attempt wins — a newer failed/blocked/error attempt
 * downgrades a prior pass (attempts-exhausted, where no attempt ran,
 * leaves the prior result standing) — and attempt summaries are
 * append-only, capped. A blind pass is bound to fingerprint +
 * boundEvidenceId + markerHash: it only survives merges that keep that
 * bound evidence on the record.
 */
export async function recordFinding(userId, chatId, input = {}) {
  // Bound + redact caller-supplied proof objects before they can reach
  // disk (Cycle 17): refs allowlisted, retest/blindCheck deep-capped.
  const clean = {
    ...input,
    evidenceRefs: input.evidenceRefs ? sanitizeRefs(input.evidenceRefs) : null,
    mediaRefs: input.mediaRefs ? sanitizeMediaRefs(input.mediaRefs) : null,
    retest: input.retest ? capDeep(input.retest) : null,
    blindCheck: input.blindCheck ? capDeep(input.blindCheck) : null,
  };
  const { result, lesson, boundIds } = await withFindingsLock(
    userId, chatId, () => recordFindingLocked(userId, chatId, clean),
  );
  // Side effects outside the findings lock: lesson memory + evidence
  // retention protection (bound artefacts are never evicted).
  if (lesson) await recordEvidenceLesson(userId, chatId, lesson);
  if (boundIds?.length) await markEvidenceBound(userId, chatId, boundIds);
  // A finding that just became evidence-verified protects its reproduced
  // recordings from retention eviction, like bound evidence.
  if (result && verificationClass(result) === 'evidence-verified') {
    for (const ref of result.mediaRefs ?? []) {
      if (ref.outcome === 'reproduced') await markMediaBound(userId, chatId, ref.id).catch(() => {});
    }
  }
  return result;
}

async function recordFindingLocked(userId, chatId, {
  title, bugClass = null, severity = 'low', target = null, evidence = '', reproduction = '', reproduced = false,
  evidenceRefs = null, retest = null, blindCheck = null, fingerprint = null, requireEvidenceGate = false,
  method = null, param = null, impact = null, remediation = null, mediaRefs = null,
} = {}) {
  const records = await readRecords(userId, chatId);
  const evidenceBound = requireEvidenceGate || (Array.isArray(evidenceRefs) && evidenceRefs.length > 0) || Boolean(retest) || Boolean(blindCheck);
  const gate = evidenceBound
    ? assessVerifiedGate({ reproduction, evidenceRefs: evidenceRefs ?? [], retest, blindCheck })
    : null;
  const verified = evidenceBound
    ? gate.ok
    : Boolean(reproduced) && cleanStr(reproduction, 500).trim().length > 0;
  const fpMethod = method ?? retest?.method ?? null;
  const fp = fingerprint ?? (evidenceBound ? findingFingerprint({ bugClass, target, title, method: fpMethod, param }) : null);

  if (fp) {
    const existing = records.find((r) => r.kind === 'finding' && (r.fingerprint ?? findingFingerprint({
      ...r, method: r.method ?? r.retest?.method ?? null, param: r.param ?? null,
    })) === fp);
    if (existing) {
      const wasBlindPassed = isEvidenceBoundVerified(existing);
      const mergedRefs = [...(existing.evidenceRefs ?? [])];
      const addRef = (ref) => {
        if (ref?.id && !mergedRefs.some((r) => r.id === ref.id)) mergedRefs.push(ref);
      };
      for (const ref of evidenceRefs ?? []) addRef(ref);
      if (blindCheck?.treatment?.evidenceRef) addRef(blindCheck.treatment.evidenceRef);
      if (blindCheck?.control?.evidenceRef) addRef(blindCheck.control.evidenceRef);
      existing.evidenceRefs = retainEvidenceRefs(mergedRefs, blindCheck ?? existing.blindCheck);
      if (retest) existing.retest = retest;
      existing.fingerprint = fp;
      // Merge refreshes descriptive fields: a re-recorded finding must
      // not keep the first record's stale title/severity/steps forever.
      if (title) existing.title = cleanStr(title, 200);
      if (bugClass) existing.bugClass = String(bugClass).slice(0, 80);
      if (severity) existing.severity = String(severity).toLowerCase();
      if (target) existing.target = cleanTarget(target);
      if (evidence) existing.evidence = cleanStr(evidence, 4000);
      if (reproduction) existing.reproduction = cleanStr(reproduction, 4000);
      if (impact) existing.impact = cleanStr(impact, 2000);
      if (remediation) existing.remediation = cleanStr(remediation, 2000);
      if (mediaRefs?.length) {
        existing.mediaRefs = retainMediaRefs([...(existing.mediaRefs ?? []), ...mediaRefs]);
      }
      existing.reproduced = Boolean(reproduced) || existing.reproduced === true;
      if (fpMethod) existing.method = String(fpMethod).toUpperCase();
      if (param) existing.param = String(param).slice(0, 64);
      // Latest blind attempt wins. attempts-exhausted ran no attempt, so
      // it must not downgrade (or replace) the standing result.
      const attemptRan = Boolean(blindCheck) && !(blindCheck.reasons ?? []).includes('attempts-exhausted');
      if (attemptRan) {
        existing.blindCheck = blindCheck;
        const summaries = [...(existing.blindAttempts ?? []), blindAttemptSummary(blindCheck)].filter(Boolean);
        existing.blindAttempts = summaries.slice(-BLIND_ATTEMPT_SUMMARIES_CAP);
      } else if (existing.blindCheck?.boundEvidenceId
        && !existing.evidenceRefs.some((r) => r.id === existing.blindCheck.boundEvidenceId)) {
        // The bound evidence left the record: the pass no longer binds.
        existing.blindCheck = { ...existing.blindCheck, outcome: 'blocked', reasons: ['bound-evidence-unbound'] };
      }
      const mergedGate = assessVerifiedGate({
        reproduction: existing.reproduction || reproduction,
        evidenceRefs: existing.evidenceRefs,
        retest: existing.retest ?? null,
        blindCheck: existing.blindCheck ?? null,
      });
      if (mergedGate.ok) {
        existing.status = 'verified';
        delete existing.gateMissing;
      } else {
        existing.gateMissing = mergedGate.missing;
        // A newer blind attempt that did not pass downgrades a prior
        // blind pass; a pre-existing legacy/candidate status is kept
        // (its class is derived honestly on read either way).
        if (attemptRan && wasBlindPassed) existing.status = 'unverified';
        else if (existing.status !== 'verified') existing.status = 'unverified';
      }
      existing.updatedAt = new Date().toISOString();
      // verificationClass is derived on read, never stored as authoritative.
      delete existing.verificationClass;
      await writeRecords(userId, chatId, records);
      return {
        result: { ...annotateFinding(existing), deduped: true },
        // Only the transition into blind-passed teaches the lesson.
        lesson: wasBlindPassed ? null : existing,
        boundIds: (existing.evidenceRefs ?? []).map((r) => r.id),
      };
    }
  }

  const record = {
    id: id('fnd'),
    kind: 'finding',
    title: cleanStr(title, 200),
    bugClass: bugClass ? String(bugClass).slice(0, 80) : null,
    severity: String(severity).toLowerCase(),
    target: cleanTarget(target),
    evidence: cleanStr(evidence, 4000),
    reproduction: cleanStr(reproduction, 4000),
    ...(impact ? { impact: cleanStr(impact, 2000) } : {}),
    ...(remediation ? { remediation: cleanStr(remediation, 2000) } : {}),
    ...(mediaRefs?.length ? { mediaRefs: retainMediaRefs(mediaRefs) } : {}),
    status: verified ? 'verified' : 'unverified',
    reproduced: Boolean(reproduced),
    ...(fpMethod ? { method: String(fpMethod).toUpperCase() } : {}),
    ...(param ? { param: String(param).slice(0, 64) } : {}),
    createdAt: new Date().toISOString(),
    ...(fp ? { fingerprint: fp } : {}),
    ...(evidenceBound ? {
      evidenceRefs: retainEvidenceRefs([
        ...(evidenceRefs ?? []),
        ...(blindCheck?.treatment?.evidenceRef ? [blindCheck.treatment.evidenceRef] : []),
        ...(blindCheck?.control?.evidenceRef ? [blindCheck.control.evidenceRef] : []),
      ], blindCheck),
      retest: retest ?? null,
      ...(blindCheck ? {
        blindCheck,
        blindAttempts: (blindCheck.reasons ?? []).includes('attempts-exhausted')
          ? []
          : [blindAttemptSummary(blindCheck)].filter(Boolean),
      } : {}),
    } : {}),
    ...(evidenceBound && !gate.ok ? { gateMissing: gate.missing } : {}),
  };
  admitRecord(records, 'finding');
  records.push(record);
  await writeRecords(userId, chatId, records);
  return {
    result: annotateFinding(record),
    // Learning memory: evidence-verified only (see recordEvidenceLesson).
    lesson: record,
    boundIds: (record.evidenceRefs ?? []).map((r) => r.id),
  };
}

/** Records an observation that is explicitly NOT a verified bug. */
export async function recordObservation(userId, chatId, { text, target = null, bugClass = null } = {}) {
  return withFindingsLock(userId, chatId, async () => {
    const records = await readRecords(userId, chatId);
    const record = {
      id: id('obs'),
      kind: 'observation',
      title: cleanStr(text, 500),
      bugClass: bugClass ? String(bugClass).slice(0, 80) : null,
      severity: 'info',
      target: cleanTarget(target),
      evidence: cleanStr(text, 4000),
      reproduction: '',
      status: 'unverified',
      createdAt: new Date().toISOString(),
    };
    admitRecord(records, 'observation');
    records.push(record);
    await writeRecords(userId, chatId, records);
    return annotateFinding(record);
  });
}

/** Findings with verificationClass derived on read (stored records are
 * never mutated and never carry the class as authoritative data). */
export async function listFindings(userId, chatId) {
  return (await readRecords(userId, chatId)).map(annotateFinding);
}

/** Attach a captured media ref to its finding (record_reproduction).
 * The manifest is verified by the caller; here the ref is allowlisted,
 * deduped and capped under the findings lock. */
export async function attachFindingMedia(userId, chatId, findingId, mediaRefInput) {
  const ref = sanitizeMediaRef(mediaRefInput);
  if (!ref) throw errors.validation('A valid media reference is required');
  const updated = await withFindingsLock(userId, chatId, async () => {
    const records = await readRecords(userId, chatId);
    const record = records.find((r) => r.kind === 'finding' && r.id === findingId);
    if (!record) throw errors.notFound('Finding');
    record.mediaRefs = retainMediaRefs([...(record.mediaRefs ?? []), ref]);
    record.updatedAt = new Date().toISOString();
    delete record.verificationClass;
    await writeRecords(userId, chatId, records);
    return annotateFinding(record);
  });
  if (verificationClass(updated) === 'evidence-verified' && ref.outcome === 'reproduced') {
    await markMediaBound(userId, chatId, ref.id).catch(() => {});
  }
  return updated;
}

export function verifiedFindings(records) {
  // Verified tiers only: blind-passed evidence-verified + legacy-verified.
  // An evidence-candidate (incl. a pre-blind record still carrying
  // status 'verified') is not a verified finding.
  return (records ?? []).filter((r) => ['evidence-verified', 'legacy-verified'].includes(verificationClass(r)));
}

export function unverifiedRecords(records) {
  return (records ?? []).filter((r) => !['evidence-verified', 'legacy-verified'].includes(verificationClass(r)));
}


/**
 * Report text safety: model-supplied title/evidence/steps/target can
 * never spoof report structure (fake "## Confirmed findings" headings,
 * banners, links/images, HTML) and never carry secrets or PII into the
 * report. Code-generated headings/banners are the only structure.
 */
export function redactReportText(value) {
  let out = redactSecrets(String(value ?? ''));
  out = out
    // key=value / key: value credential shapes the generic redactor misses
    .replace(/((?:password|passwd|secret|token|api[_-]?key|authorization|cookie|session|otp|private[_-]?key)["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi, '$1[redacted]')
    // PII: emails (keep domain for triage), cards, SSN/Aadhaar/PAN, phones
    .replace(/\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, '$1***@$2')
    .replace(/\b(?:\d[ -]?){13,19}\b/g, '[redacted-number]')
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[redacted-id]')
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, '[redacted-id]')
    .replace(/(?<!\d)(?:\+?\d{1,3}[- ]?)?(?:\(\d{3}\)[- ]?|\d{3}[- ])\d{3}[- ]\d{4}(?!\d)/g, '[redacted-phone]');
  return out;
}

/**
 * Escape markdown structure without mangling code identifiers.
 * An underscore flanked by alphanumerics on both sides (http_probe,
 * ev_1, api_key_name) cannot open or close emphasis in CommonMark/GFM,
 * so it is left alone; every other underscore (_emphasis_, __bold__,
 * a trailing _) is escaped, as are headings/links/images/HTML and the
 * other inline structure characters.
 */
function escapeMdUnderscores(text) {
  return text.replace(/(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, '\\_');
}

export function escapeMdInline(value) {
  return escapeMdUnderscores(redactReportText(value)
    .replace(/\s+/g, ' ')
    .replace(/([\\`*{}\[\]()#+!|>~<])/g, '\\$1'))
    .trim();
}

function escapeMdBlock(value) {
  return redactReportText(value)
    .split('\n')
    .map((line) => escapeMdUnderscores(line
      .replace(/([\\`*{}\[\]()!|>~<])/g, '\\$1'))
      .replace(/^(\s*)([#+\-])/, '$1\\$2')
      .replace(/^(\s*)(\d+)\./, '$1$2\\.'))
    .join('\n')
    .trim();
}

/**
 * Tool names are code identifiers: render a validated identifier in a
 * code span (`http_probe`) so it reads verbatim in any renderer.
 * Anything that is not a plain identifier falls back to full inline
 * escaping/redaction, so a spoofed "tool name" cannot inject markdown.
 */
function formatToolName(value) {
  const name = String(value ?? '');
  return /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name) ? `\`${name}\`` : escapeMdInline(name);
}

/**
 * Pick the media info a report may show for one finding from the hunt's
 * manifests: the elite-eligible recording when one exists, else the
 * latest attempt (labelled), else null. Hash verification results ride
 * on the manifest (_verified/_files from listHuntMedia).
 */
export function mediaInfoForFinding(finding, manifests = []) {
  const mine = (manifests ?? []).filter((m) => m
    && (m.findingId === finding?.id
      || (m.fingerprint && finding?.fingerprint && m.fingerprint === finding.fingerprint)));
  if (!mine.length) return null;
  const elite = eliteMediaForFinding(finding, mine);
  const chosen = elite ?? [...mine].sort(
    (a, b) => String(b.startedAt).localeCompare(String(a.startedAt)),
  )[0];
  return {
    manifest: chosen,
    presentation: mediaPresentation(chosen, finding),
    attempts: mine.length,
    failedAttempts: mine.filter((m) => m.outcome !== 'reproduced').length,
  };
}

function mediaRelPath(manifest, file) {
  // Reports live in reports/; media in evidence/<chatId>/media/<id>/.
  // Only our own artefact names are ever linked (anti-spoof).
  if (!/^[A-Za-z0-9._-]+$/.test(file ?? '')) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(manifest?.chatId ?? '') || !/^med_[A-Za-z0-9_-]+$/.test(manifest?.id ?? '')) return null;
  return `../evidence/${manifest.chatId}/media/${manifest.id}/${file}`;
}

const CAPTURE_METHOD_LABEL = Object.assign(Object.create(null), {
  'playwright-recordVideo': 'continuous screen recording (webm)',
  'frame-sequence-ffmpeg': 'frame-sequence recording encoded from key-step frames (webm, not continuous video)',
  'frame-sequence': 'key-step frame sequence (no video file)',
});

/** Elite media block for one finding section (code-generated only). */
function findingMediaBlock(r, cls, mediaInfo) {
  if (!mediaInfo?.manifest) {
    return cls === 'evidence-verified'
      ? '\n**Elite report media:** not captured yet — run record_reproduction for this finding to attach the screen recording and key-step screenshots. The finding is evidence-verified; the media is missing, not fabricated.'
      : '\n**Report media:** not captured / not verified — media only counts as proof for an evidence-verified finding with a successful recorded reproduction.';
  }
  const { manifest, presentation } = mediaInfo;
  if (presentation !== 'elite') {
    const why = presentation === 'failed-attempt'
      ? 'the recorded reproduction did not reach the proof state (failed attempt, not proof)'
      : presentation === 'partial'
        ? 'the recording session ended early (partial media, not proof)'
        : presentation === 'not-verified'
          ? 'the reproduction was recorded but this finding is not evidence-verified, so the media is not proof'
          : 'the media does not bind to this finding\'s current proof (not proof)';
    return `\n**Report media:** captured but labelled ${escapeMdInline(presentation)} — ${why}. Manifest: ${escapeMdInline(manifest.id)} (${escapeMdInline(manifest.outcome)}, ${escapeMdInline(CAPTURE_METHOD_LABEL[manifest.recording?.captureMethod] ?? 'frame sequence')}).`;
  }
  const fileState = new Map((manifest._files ?? []).map((f) => [f.file, f]));
  const degraded = manifest._verified === false;
  const lines = [
    '',
    '**Elite report media (bound to this finding):**',
    '',
    `Recording: ${escapeMdInline(CAPTURE_METHOD_LABEL[manifest.recording?.captureMethod] ?? 'frame sequence')}`
      + (manifest.recording?.file && mediaRelPath(manifest, manifest.recording.file)
        && fileState.get(manifest.recording.file)?.ok !== false
        ? ` — [watch/download the reproduction recording](${mediaRelPath(manifest, manifest.recording.file)}) (${Math.round((manifest.recording.bytes ?? 0) / 1024)} KB, sha256 ${escapeMdInline(String(manifest.recording.sha256 ?? '').slice(0, 12))}…)`
        : manifest.recording?.file
          ? ' — recording file is missing or corrupt on disk (hash check failed); screenshots below are what remains'
          : ' — no video file; key-step screenshots below are the visual proof'),
    `Manifest: ${escapeMdInline(manifest.id)} · bound evidence ${escapeMdInline(manifest.boundEvidenceId ?? '?')} · actor ${escapeMdInline(manifest.actor ?? '?')} · captured ${escapeMdInline(manifest.startedAt ?? '?')} · manifest sha256 ${escapeMdInline(String(manifest.manifestHash ?? '').slice(0, 12))}…${degraded ? ' · ⚠️ media hash verification FAILED for some artefacts (see appendix); treat degraded files as missing' : ''}`,
    '',
    '**Recorded reproduction steps:**',
    '',
  ];
  const steps = Array.isArray(manifest.steps) ? manifest.steps : [];
  steps.forEach((step, i) => {
    const shot = step.screenshot && mediaRelPath(manifest, step.screenshot)
      && fileState.get(step.screenshot)?.ok !== false
      ? `\n\n![${escapeMdInline(step.label ?? `step ${i + 1}`)}](${mediaRelPath(manifest, step.screenshot)})`
      : step.screenshot
        ? ' (screenshot missing/corrupt on disk)'
        : '';
    lines.push(`${i + 1}. ${escapeMdInline(step.label ?? step.action ?? 'step')}${step.urlPattern ? ` — ${escapeMdInline(step.urlPattern)}` : ''}${shot}`);
  });
  if (manifest.recording?.note) lines.push('', `Recording note: ${escapeMdInline(manifest.recording.note)}`);
  return lines.join('\n');
}

/**
 * Code-generated media appendix: every recording in the hunt with its
 * outcome/presentation/hashes. Model prose can never spoof this (the
 * write_report tool strips a model-supplied copy before appending).
 */
export function mediaAppendixMarkdown(findings = [], manifests = []) {
  const lines = ['## Report media appendix (code-generated)', ''];
  if (!manifests?.length) {
    const verified = (findings ?? []).filter((r) => verificationClass(r) === 'evidence-verified').length;
    lines.push(verified
      ? `No reproduction media captured for this hunt (${verified} evidence-verified finding(s) without elite report media — run record_reproduction). Nothing was fabricated.`
      : 'No reproduction media captured for this hunt. Media only counts as proof for evidence-verified findings.');
    return lines.join('\n');
  }
  lines.push('| Media | Finding | Outcome | Presentation | Capture | Screenshots | Size | Manifest sha256 | Hashes |');
  lines.push('| --- | --- | --- | --- | --- | ---: | ---: | --- | --- |');
  for (const m of manifests) {
    const finding = (findings ?? []).find((r) => r.id === m.findingId
      || (m.fingerprint && r.fingerprint === m.fingerprint));
    const presentation = finding ? mediaPresentation(m, finding) : 'unbound';
    const hashes = m._verified == null ? 'not checked' : m._verified ? 'ok' : 'FAILED (missing/corrupt)';
    lines.push(`| ${escapeMdInline(m.id)} | ${escapeMdInline(finding?.title ?? m.findingId ?? '?')} | ${escapeMdInline(m.outcome)} | ${escapeMdInline(presentation)} | ${escapeMdInline(m.recording?.captureMethod ?? 'frame-sequence')} | ${(m.screenshots ?? []).length} | ${Math.round((m.totalBytes ?? 0) / 1024)} KB | ${escapeMdInline(String(m.manifestHash ?? '').slice(0, 12))}… | ${hashes} |`);
  }
  lines.push('', 'Elite presentation requires: reproduction expectation matched in code + finding evidence-verified (blind pair passed) + manifest bound to the finding fingerprint and bound evidence artefact. Failed/partial/not-verified media is never proof.');
  return lines.join('\n');
}

/** One record as a report section, with its verification status up front. */
export function findingReportSection(r, mediaInfo = null) {
  const cls = verificationClass(r);
  const banner = cls === 'evidence-verified'
    ? '✅ EVIDENCE-VERIFIED — captured proof + reproduced retest + blind treatment/control pair passed'
    : cls === 'evidence-candidate'
      ? '🟠 EVIDENCE-CANDIDATE — captured proof + reproduced retest, blind check not passed (NOT a confirmed bug)'
      : cls === 'legacy-verified'
        ? '🟡 LEGACY-VERIFIED — self-attested reproduction, no captured proof (not evidence-verified, not a confirmed bug)'
        : '⚠️ UNVERIFIED — observation only, NOT a confirmed bug';
  const severity = ['critical', 'high', 'medium', 'low', 'info'].includes(String(r.severity ?? '').toLowerCase())
    ? String(r.severity).toLowerCase() : 'low';
  const lines = [
    `### ${escapeMdInline(r.title ?? 'Untitled finding')} (${severity})`,
    `> ${banner}${r.target ? ` · target: ${escapeMdInline(redactUrl(r.target))}` : ''}${r.bugClass ? ` · ${escapeMdInline(r.bugClass)}` : ''}`,
    r.evidence ? `\n**Evidence:**\n\n${escapeMdBlock(r.evidence)}` : '',
    r.reproduction ? `\n**Reproduction:**\n\n${escapeMdBlock(r.reproduction)}` : '',
    cls === 'evidence-verified'
      ? `\n**Impact:**\n\n${r.impact ? escapeMdBlock(r.impact) : '_To be completed by the reviewer before submission._'}\n\n**Remediation:**\n\n${r.remediation ? escapeMdBlock(r.remediation) : '_To be completed by the reviewer before submission._'}`
      : '',
    Array.isArray(r.evidenceRefs) && r.evidenceRefs.length
      ? `\n**Captured evidence:** ${r.evidenceRefs.map((ref) => `${escapeMdInline(ref.method ?? 'HTTP')} ${escapeMdInline(redactUrl(ref.url ?? ref.path ?? ref.id ?? ''))} -> ${escapeMdInline(ref.status ?? '?')} (${escapeMdInline(ref.path ?? ref.id ?? '')}, sha256 ${escapeMdInline(String(ref.hash ?? '').slice(0, 12))}…)`).join('; ')}`
      : '',
    r.retest
      ? `\n**Retest:** ${escapeMdInline(r.retest.outcome)} at ${escapeMdInline(r.retest.at)} (scope-checked: ${r.retest.scopeChecked === true ? 'yes' : 'no'}, status ${escapeMdInline(r.retest.status ?? '?')})`
      : '',
    r.blindCheck
      ? `\n**Blind check:** ${escapeMdInline(r.blindCheck.outcome)} (${escapeMdInline(r.blindCheck.mode)}, control ${escapeMdInline(r.blindCheck.controlKind ?? '?')}, actor ${escapeMdInline(r.blindCheck.claimActor ?? '?')}${r.blindCheck.reasons?.length ? `, reasons: ${r.blindCheck.reasons.map(escapeMdInline).join(', ')}` : ''})`
      : cls === 'evidence-candidate'
        ? '\n**Blind check:** not run — supply blind {actor, control, marker} to verify_finding to confirm this candidate.'
        : '',
    Array.isArray(r.gateMissing) && r.gateMissing.length
      ? `\n**Missing for evidence-verified:** ${r.gateMissing.map(escapeMdInline).join(', ')}`
      : '',
    findingMediaBlock(r, cls, mediaInfo),
  ];
  return lines.filter((l) => l !== '').join('\n');
}

/**
 * Full hunt report markdown, split by verification class: only
 * blind-passed evidence-verified under Confirmed findings,
 * evidence-candidate and legacy-verified in their own labelled sections
 * (never under plain Confirmed), suspected as unverified observations,
 * then what was tested and what it cost.
 */
export function buildHuntReport({ title = 'Hunt report', target = null, scope = [], toolsUsed = [], findings = [], spend = null, phase = 0, authzGraph = null, planAppendix = null, mediaManifests = null } = {}) {
  // Canonical unique records: findings deduped by fingerprint (strongest
  // class wins) + observations, so section counts match countFindings'
  // verificationClasses and a re-recorded bug never inflates the report.
  const uniqueRecords = [...dedupeFindings(findings ?? []), ...(findings ?? []).filter((r) => r?.kind === 'observation')];
  const evidenceVerified = uniqueRecords.filter((r) => verificationClass(r) === 'evidence-verified');
  const evidenceCandidate = uniqueRecords.filter((r) => verificationClass(r) === 'evidence-candidate');
  const legacyVerified = uniqueRecords.filter((r) => verificationClass(r) === 'legacy-verified');
  const suspected = uniqueRecords.filter((r) => verificationClass(r) === 'suspected');
  const lines = [
    `# ${escapeMdInline(title)}`,
    '',
    target ? `**Target:** ${escapeMdInline(redactUrl(target))}` : '',
    scope.length ? `**Scope tested:** ${scope.map((x) => escapeMdInline(redactUrl(x))).join(', ')}` : '',
    toolsUsed.length ? `**Tools used:** ${[...new Set(toolsUsed)].map(formatToolName).join(', ')}` : '',
    spend ? `**Spend:** ${escapeMdInline(spend)}` : '',
    `**Verification classes:** evidence-verified ${evidenceVerified.length} · evidence-candidate (blind check not passed) ${evidenceCandidate.length} · legacy-verified (self-attested, no captured proof) ${legacyVerified.length} · suspected/unverified ${suspected.length}.`,
    '',
    '## Confirmed findings (evidence-verified)',
    '',
    evidenceVerified.length
      ? evidenceVerified.map((r) => findingReportSection(r, mediaInfoForFinding(r, mediaManifests ?? []))).join('\n\n')
      : (evidenceCandidate.length || legacyVerified.length)
        ? 'No evidence-verified bugs found. The findings below have not passed a blind treatment/control check, so none of them is a confirmed bug yet.'
        : 'No confirmed bugs found. No evidence-verified bugs found.',
    ...(evidenceCandidate.length ? [
      '',
      '## Evidence-candidate findings (captured proof + reproduced retest, blind check not passed)',
      '',
      'These reproduced with captured evidence, but no blind treatment/control pair has passed for them, so they are NOT confirmed bugs. Run verify_finding with blind {actor, control, marker} to confirm or refute each one.\n\n' + evidenceCandidate.map((r) => findingReportSection(r, mediaInfoForFinding(r, mediaManifests ?? []))).join('\n\n'),
    ] : []),
    ...(legacyVerified.length ? [
      '',
      '## Legacy-verified findings (self-attested reproduction, no captured proof)',
      '',
      'These were recorded as reproduced with steps, but no captured evidence artefact and blind check backs them, so they are NOT evidence-verified and must not be presented as confirmed bugs. Capture proof (http_fetch / browser_open / differential_test evidenceRefs) and pass a blind treatment/control check to upgrade each one.\n\n' + legacyVerified.map((r) => findingReportSection(r, mediaInfoForFinding(r, mediaManifests ?? []))).join('\n\n'),
    ] : []),
    '',
    '## Unverified observations (NOT bugs)',
    '',
    suspected.length
      ? 'These were seen but could NOT be reproduced, so they are recorded here as observations only — do not report them as vulnerabilities without reproducing them first.\n\n' + suspected.map((r) => findingReportSection(r, mediaInfoForFinding(r, mediaManifests ?? []))).join('\n\n')
      : 'None.',
    '',
    '## What was tested',
    '',
    toolsUsed.length ? `Tools run this hunt: ${[...new Set(toolsUsed)].map(formatToolName).join(', ')}.` : 'No tools ran this hunt.',
    `Hunt phases: ${phase + 1}.`,
    '',
    ...(authzGraph ? ['', authzReportAppendix(authzGraph)] : []),
    ...(authzGraph && !String(planAppendix ?? '').includes('Business-logic appendix')
      ? ['', logicReportAppendix(authzGraph)] : []),
    ...(mediaManifests != null ? ['', mediaAppendixMarkdown(uniqueRecords, mediaManifests)] : []),
    ...(planAppendix ? ['', String(planAppendix)] : []),
    '',
    '_Report written by B0SS. Findings are drafts until the user approves submitting them._',
  ];
  return lines.filter((l) => l !== '').join('\n');
}

/**
 * Writes the hunt report to reports/ (md + pdf) and shares it to the
 * Library — the same shape as the write_report tool, so the user gets one
 * file whether the agent wrote it or the hunt ended on its own.
 */
export async function writeHuntReport(userId, chatId, { title, ...rest } = {}) {
  const records = await listFindings(userId, chatId);
  const { loadGraph } = await import('./huntGraph.js');
  const authzGraph = rest.authzGraph ?? await loadGraph(userId, chatId).catch(() => null);
  // Cycle 12 supervisor appendix from recorded plan state + role spend.
  let planAppendix = rest.planAppendix ?? null;
  if (!planAppendix && authzGraph?.plan) {
    const [{ reportAppendix }, { spendByRoleForChat }] = await Promise.all([
      import('./huntObservability.js'),
      import('./metering.js'),
    ]);
    const spendByRole = await spendByRoleForChat(userId, chatId).catch(() => null);
    planAppendix = reportAppendix({
      plan: authzGraph.plan, browseFirst: authzGraph.browseFirst ?? null,
      logic: authzGraph.logic ?? null, spendByRole,
      outcome: rest.outcome ?? authzGraph.plan.supervisor?.outcome ?? null,
    });
  }
  // Elite report media (Cycle 20): manifests hash-verified at report
  // time so missing/corrupt artefacts degrade honestly in the report.
  const mediaManifests = rest.mediaManifests
    ?? await listHuntMedia(userId, chatId, { verifyHashes: true }).catch(() => []);
  const markdown = buildHuntReport({ title, findings: records, ...rest, authzGraph, planAppendix, mediaManifests });
  // The slug must be unique per hunt: two hunts with the same title (hunt 1
  // and hunt 2 in the infinity round were both "Hunt report —
  // api.hackwithai.xyz") otherwise share one workspace path, so the second
  // report overwrites the first's files and the Library keeps attributing
  // them to the first hunt's chat.
  const slugBase = String(title ?? 'hunt-report').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'hunt-report';
  const huntSuffix = String(chatId ?? '').replace(/[^a-zA-Z0-9]+/g, '').slice(-8).toLowerCase();
  const slug = huntSuffix ? `${slugBase}-${huntSuffix}` : slugBase;
  const rel = `reports/${slug}.md`;
  await writeFile(userId, rel, markdown);
  const { markdownToPdf } = await import('./tools.js');
  const pdfRel = `reports/${slug}.pdf`;
  await writeFile(userId, pdfRel, markdownToPdf(markdown, title));
  const { shareWorkspaceFile } = await import('./files.js');
  const file = await shareWorkspaceFile(userId, pdfRel, { name: `${title}.pdf`, mimeType: 'application/pdf', chatId });
  const md = await shareWorkspaceFile(userId, rel, { name: `${title}.md`, mimeType: 'text/markdown', chatId }).catch(() => null);
  // Cycle 21: canonical English artefact registration — a regenerated
  // report marks older translations stale instead of presenting them
  // as current. Best-effort: language state never blocks the report.
  await import('./reportLanguage.js')
    .then(({ registerReportArtefact }) => registerReportArtefact(userId, rel, { chatId, name: `${title}.md` }))
    .catch(() => null);
  return { ok: true, markdownPath: rel, pdfPath: pdfRel, file, ...(md && { markdownFile: md }) };
}

/**
 * What an end-of-hunt report is about, from the hunt's resolved scope.
 *
 * The hunt's verified public program wins: the report is about the program
 * actually hunted (Shopify), not the first asset in the account's list.
 * resolveScope() orders assets as Armory programs, then the user's OWNED
 * assets, then the hunt's verified program — so the old `assets[0]` pick
 * titled a Shopify hunt "api.hackwithai.xyz" (an owned asset) and listed
 * every asset in the account as "scope tested".
 * With no verified hunt program, fall back to the first in-scope asset.
 * `scope` is resolveScope()'s return ({ assets, huntProgram }); a bare
 * asset array still works (treated as "no hunt program").
 */
export function reportTargetFor(scope) {
  const assets = Array.isArray(scope) ? scope : (scope?.assets ?? []);
  const huntProgram = Array.isArray(scope) ? null : (scope?.huntProgram ?? null);
  if (huntProgram?.name) {
    const programAssets = assets.filter((a) => a?.huntProgram).map((a) => a.identifier);
    const scopeList = programAssets.length ? programAssets : assets.map((a) => a?.identifier ?? a).filter(Boolean);
    return {
      title: `Hunt report — ${String(huntProgram.name).slice(0, 60)}`,
      target: String(huntProgram.name),
      scope: scopeList,
    };
  }
  const first = assets?.[0]?.identifier ?? assets?.[0];
  return {
    title: first ? `Hunt report — ${String(first).slice(0, 60)}` : 'Hunt report',
    target: first ? String(first) : null,
    scope: assets.map((a) => a?.identifier ?? a).filter(Boolean),
  };
}

/** A report title for a hunt, from its resolved scope (see reportTargetFor). */
export function reportTitleFor(scope) {
  return reportTargetFor(scope).title;
}
