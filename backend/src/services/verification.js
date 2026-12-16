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
import { id } from '../lib/crypto.js';
import { readFile, writeFile } from '../storage/workspace.js';
import { userData } from '../storage/userData.js';
import { annotateFinding, assessVerifiedGate, countFindings, dedupeFindings, findingFingerprint, isBlindPassed, isEvidenceBoundVerified, isEvidenceCandidate, redactUrl, verificationClass } from './evidence.js';
import { redactSecrets } from '../lib/redact.js';
import { blindAttemptSummary, BLIND_ATTEMPT_SUMMARIES_CAP } from './blindCheck.js';
import { authzReportAppendix } from './authzMatrix.js';

// Canonical counting lives in evidence.js; re-exported so report/summary code
// has one import site for "how many findings, of what strength".
export { annotateFinding, countFindings, isBlindPassed, isEvidenceBoundVerified, isEvidenceCandidate, verificationClass };

export const EVIDENCE_DIR = 'evidence';

/** Workspace path of one hunt's evidence file. */
export function findingsPath(chatId) {
  return `${EVIDENCE_DIR}/${String(chatId)}/findings.json`;
}

async function readRecords(userId, chatId) {
  try {
    const { content } = await readFile(userId, findingsPath(chatId));
    const parsed = JSON.parse(content);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeRecords(userId, chatId, records) {
  await writeFile(userId, findingsPath(chatId), JSON.stringify(records, null, 2));
  return records;
}

function cleanStr(v, max = 2000) {
  return String(v ?? '').slice(0, max);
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
export async function recordFinding(userId, chatId, {
  title, bugClass = null, severity = 'low', target = null, evidence = '', reproduction = '', reproduced = false,
  evidenceRefs = null, retest = null, blindCheck = null, fingerprint = null, requireEvidenceGate = false,
  method = null, param = null,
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
      if (target) existing.target = cleanStr(target, 200);
      if (evidence) existing.evidence = cleanStr(evidence, 4000);
      if (reproduction) existing.reproduction = cleanStr(reproduction, 4000);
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
      // Only the transition into blind-passed teaches the lesson.
      if (!wasBlindPassed) await recordEvidenceLesson(userId, chatId, existing);
      return { ...annotateFinding(existing), deduped: true };
    }
  }

  const record = {
    id: id('fnd'),
    kind: 'finding',
    title: cleanStr(title, 200),
    bugClass: bugClass ? String(bugClass).slice(0, 80) : null,
    severity: String(severity).toLowerCase(),
    target: target ? cleanStr(target, 200) : null,
    evidence: cleanStr(evidence, 4000),
    reproduction: cleanStr(reproduction, 4000),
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
  records.push(record);
  await writeRecords(userId, chatId, records);
  // Learning memory: evidence-verified only (see recordEvidenceLesson).
  await recordEvidenceLesson(userId, chatId, record);
  return annotateFinding(record);
}

/** Records an observation that is explicitly NOT a verified bug. */
export async function recordObservation(userId, chatId, { text, target = null, bugClass = null } = {}) {
  const records = await readRecords(userId, chatId);
  const record = {
    id: id('obs'),
    kind: 'observation',
    title: cleanStr(text, 500),
    bugClass: bugClass ? String(bugClass).slice(0, 80) : null,
    severity: 'info',
    target: target ? cleanStr(target, 200) : null,
    evidence: cleanStr(text, 4000),
    reproduction: '',
    status: 'unverified',
    createdAt: new Date().toISOString(),
  };
  records.push(record);
  await writeRecords(userId, chatId, records);
  return annotateFinding(record);
}

/** Findings with verificationClass derived on read (stored records are
 * never mutated and never carry the class as authoritative data). */
export async function listFindings(userId, chatId) {
  return (await readRecords(userId, chatId)).map(annotateFinding);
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

/** One record as a report section, with its verification status up front. */
export function findingReportSection(r) {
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
export function buildHuntReport({ title = 'Hunt report', target = null, scope = [], toolsUsed = [], findings = [], spend = null, phase = 0, authzGraph = null, planAppendix = null } = {}) {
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
      ? evidenceVerified.map(findingReportSection).join('\n\n')
      : (evidenceCandidate.length || legacyVerified.length)
        ? 'No evidence-verified bugs found. The findings below have not passed a blind treatment/control check, so none of them is a confirmed bug yet.'
        : 'No confirmed bugs found. No evidence-verified bugs found.',
    ...(evidenceCandidate.length ? [
      '',
      '## Evidence-candidate findings (captured proof + reproduced retest, blind check not passed)',
      '',
      'These reproduced with captured evidence, but no blind treatment/control pair has passed for them, so they are NOT confirmed bugs. Run verify_finding with blind {actor, control, marker} to confirm or refute each one.\n\n' + evidenceCandidate.map(findingReportSection).join('\n\n'),
    ] : []),
    ...(legacyVerified.length ? [
      '',
      '## Legacy-verified findings (self-attested reproduction, no captured proof)',
      '',
      'These were recorded as reproduced with steps, but no captured evidence artefact and blind check backs them, so they are NOT evidence-verified and must not be presented as confirmed bugs. Capture proof (http_fetch / browser_open / differential_test evidenceRefs) and pass a blind treatment/control check to upgrade each one.\n\n' + legacyVerified.map(findingReportSection).join('\n\n'),
    ] : []),
    '',
    '## Unverified observations (NOT bugs)',
    '',
    suspected.length
      ? 'These were seen but could NOT be reproduced, so they are recorded here as observations only — do not report them as vulnerabilities without reproducing them first.\n\n' + suspected.map(findingReportSection).join('\n\n')
      : 'None.',
    '',
    '## What was tested',
    '',
    toolsUsed.length ? `Tools run this hunt: ${[...new Set(toolsUsed)].map(formatToolName).join(', ')}.` : 'No tools ran this hunt.',
    `Hunt phases: ${phase + 1}.`,
    '',
    ...(authzGraph ? ['', authzReportAppendix(authzGraph)] : []),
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
      plan: authzGraph.plan, spendByRole,
      outcome: rest.outcome ?? authzGraph.plan.supervisor?.outcome ?? null,
    });
  }
  const markdown = buildHuntReport({ title, findings: records, ...rest, authzGraph, planAppendix });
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
