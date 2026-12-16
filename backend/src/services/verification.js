/**
 * Finding verification — the line between "looks like a bug" and "is a bug".
 *
 * Every candidate finding is recorded in the hunt's evidence file
 * (evidence/<chatId>/findings.json) with a status, and read back with a
 * derived verificationClass (evidence.js — recomputed on read, never
 * persisted as authoritative data):
 *   evidence-verified — captured proof + a scope-checked retest that
 *                       reproduced. The only class presented as confirmed.
 *   legacy-verified   — reproduced flag + steps, no captured artefacts.
 *                       Self-attested only; labelled as such everywhere.
 *   suspected         — unverified findings and observations. NEVER a bug.
 *
 * The hunt report (buildHuntReport / writeHuntReport) prints each class in
 * its own labelled section. A hunt with no evidence-verified findings still
 * ends with a report that says so — what was tested, what was not found,
 * what is left.
 *
 * Only evidence-verified findings feed the learning memory (see memory.js):
 * a technique is recorded as "worked" per target type only when captured
 * proof backs it, so later hunts try proven techniques first. A legacy
 * self-attestation teaches nothing.
 */
import { id } from '../lib/crypto.js';
import { readFile, writeFile } from '../storage/workspace.js';
import { userData } from '../storage/userData.js';
import { annotateFinding, assessVerifiedGate, countFindings, dedupeFindings, findingFingerprint, isEvidenceBoundVerified, verificationClass } from './evidence.js';

// Canonical counting lives in evidence.js; re-exported so report/summary code
// has one import site for "how many findings, of what strength".
export { annotateFinding, countFindings, isEvidenceBoundVerified, verificationClass };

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

/**
 * Learning memory: only an evidence-verified finding teaches a "worked"
 * lesson. Legacy-verified is self-attestation without captured proof, so it
 * must never train later hunts. Callers invoke this only on the transition
 * into evidence-verified, so re-recording the same bug teaches once.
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
 * Evidence-bound path (architecture upgrade): when the caller supplies
 * evidenceRefs and/or a retest record (or requireEvidenceGate), the
 * program-checked gate in evidence.js decides instead — steps + captured
 * evidence + a scope-checked retest that reproduced. A claim that fails the
 * gate is stored unverified with `gateMissing` naming what is absent, never
 * silently upgraded. Findings on this path are deduplicated by fingerprint
 * (bug class + canonical target): re-recording the same bug merges evidence
 * into the existing record and can upgrade it, instead of double-counting.
 */
export async function recordFinding(userId, chatId, {
  title, bugClass = null, severity = 'low', target = null, evidence = '', reproduction = '', reproduced = false,
  evidenceRefs = null, retest = null, fingerprint = null, requireEvidenceGate = false,
} = {}) {
  const records = await readRecords(userId, chatId);
  const evidenceBound = requireEvidenceGate || (Array.isArray(evidenceRefs) && evidenceRefs.length > 0) || Boolean(retest);
  const gate = evidenceBound
    ? assessVerifiedGate({ reproduction, evidenceRefs: evidenceRefs ?? [], retest })
    : null;
  const verified = evidenceBound
    ? gate.ok
    : Boolean(reproduced) && cleanStr(reproduction, 500).trim().length > 0;
  const fp = fingerprint ?? (evidenceBound ? findingFingerprint({ bugClass, target, title }) : null);

  if (fp) {
    const existing = records.find((r) => r.kind === 'finding' && (r.fingerprint ?? findingFingerprint(r)) === fp);
    if (existing) {
      const wasEvidenceVerified = isEvidenceBoundVerified(existing);
      const mergedRefs = [...(existing.evidenceRefs ?? [])];
      for (const ref of evidenceRefs ?? []) {
        if (ref?.id && !mergedRefs.some((r) => r.id === ref.id)) mergedRefs.push(ref);
      }
      existing.evidenceRefs = mergedRefs;
      if (retest) existing.retest = retest;
      existing.fingerprint = fp;
      const mergedGate = assessVerifiedGate({
        reproduction: existing.reproduction || reproduction,
        evidenceRefs: mergedRefs,
        retest: existing.retest ?? null,
      });
      if (mergedGate.ok) {
        existing.status = 'verified';
        delete existing.gateMissing;
      } else if (existing.status !== 'verified') {
        existing.gateMissing = mergedGate.missing;
      }
      existing.updatedAt = new Date().toISOString();
      // verificationClass is derived on read, never stored as authoritative.
      delete existing.verificationClass;
      await writeRecords(userId, chatId, records);
      // A merge that upgrades legacy/suspected -> evidence-verified teaches
      // its lesson now; already-evidence-verified records do not re-teach.
      if (!wasEvidenceVerified) await recordEvidenceLesson(userId, chatId, existing);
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
    createdAt: new Date().toISOString(),
    ...(fp ? { fingerprint: fp } : {}),
    ...(evidenceBound ? { evidenceRefs: evidenceRefs ?? [], retest: retest ?? null } : {}),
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
  return (records ?? []).filter((r) => r.kind === 'finding' && r.status === 'verified');
}

export function unverifiedRecords(records) {
  return (records ?? []).filter((r) => r.status !== 'verified');
}

/** One record as a report section, with its verification status up front. */
export function findingReportSection(r) {
  const cls = verificationClass(r);
  const banner = cls === 'evidence-verified'
    ? '✅ EVIDENCE-VERIFIED — captured proof + scope-checked retest reproduced'
    : cls === 'legacy-verified'
      ? '🟡 LEGACY-VERIFIED — self-attested reproduction, no captured proof (not evidence-verified, not a confirmed bug)'
      : '⚠️ UNVERIFIED — observation only, NOT a confirmed bug';
  const lines = [
    `### ${r.title} (${r.severity})`,
    `> ${banner}${r.target ? ` · target: ${r.target}` : ''}${r.bugClass ? ` · ${r.bugClass}` : ''}`,
    r.evidence ? `\n**Evidence:**\n\n${r.evidence}` : '',
    r.reproduction ? `\n**Reproduction:**\n\n${r.reproduction}` : '',
    Array.isArray(r.evidenceRefs) && r.evidenceRefs.length
      ? `\n**Captured evidence:** ${r.evidenceRefs.map((ref) => `${ref.method ?? 'HTTP'} ${ref.url ?? ref.path ?? ref.id} -> ${ref.status ?? '?'} (${ref.path ?? ref.id}, sha256 ${String(ref.hash ?? '').slice(0, 12)}…)`).join('; ')}`
      : '',
    r.retest
      ? `\n**Retest:** ${r.retest.outcome} at ${r.retest.at} (scope-checked: ${r.retest.scopeChecked === true ? 'yes' : 'no'}, status ${r.retest.status ?? '?'})`
      : '',
    Array.isArray(r.gateMissing) && r.gateMissing.length
      ? `\n**Missing for evidence-verified:** ${r.gateMissing.join(', ')}`
      : '',
  ];
  return lines.filter((l) => l !== '').join('\n');
}

/**
 * Full hunt report markdown, split by verification class: evidence-verified
 * under Confirmed findings, legacy-verified in its own self-attested section
 * (never under plain Confirmed), suspected as unverified observations, then
 * what was tested and what it cost.
 */
export function buildHuntReport({ title = 'Hunt report', target = null, scope = [], toolsUsed = [], findings = [], spend = null, phase = 0 } = {}) {
  // Canonical unique records: findings deduped by fingerprint (strongest
  // class wins) + observations, so section counts match countFindings'
  // verificationClasses and a re-recorded bug never inflates the report.
  const uniqueRecords = [...dedupeFindings(findings ?? []), ...(findings ?? []).filter((r) => r?.kind === 'observation')];
  const evidenceVerified = uniqueRecords.filter((r) => verificationClass(r) === 'evidence-verified');
  const legacyVerified = uniqueRecords.filter((r) => verificationClass(r) === 'legacy-verified');
  const suspected = uniqueRecords.filter((r) => verificationClass(r) === 'suspected');
  const lines = [
    `# ${title}`,
    '',
    target ? `**Target:** ${target}` : '',
    scope.length ? `**Scope tested:** ${scope.map((s) => String(s)).join(', ')}` : '',
    toolsUsed.length ? `**Tools used:** ${[...new Set(toolsUsed)].join(', ')}` : '',
    spend ? `**Spend:** ${spend}` : '',
    `**Verification classes:** evidence-verified ${evidenceVerified.length} · legacy-verified (self-attested, no captured proof) ${legacyVerified.length} · suspected/unverified ${suspected.length}.`,
    '',
    '## Confirmed findings (evidence-verified)',
    '',
    evidenceVerified.length
      ? evidenceVerified.map(findingReportSection).join('\n\n')
      : legacyVerified.length
        ? 'No evidence-verified bugs found. The legacy-verified findings below are self-attested reproduction only, without captured proof.'
        : 'No confirmed bugs found. No evidence-verified bugs found.',
    ...(legacyVerified.length ? [
      '',
      '## Legacy-verified findings (self-attested reproduction, no captured proof)',
      '',
      'These were recorded as reproduced with steps, but no captured evidence artefact and scope-checked retest backs them, so they are NOT evidence-verified and must not be presented as confirmed bugs. Capture proof (http_fetch / browser_open / differential_test evidenceRefs) and retest the bound request to upgrade each one.\n\n' + legacyVerified.map(findingReportSection).join('\n\n'),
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
    toolsUsed.length ? `Tools run this hunt: ${[...new Set(toolsUsed)].join(', ')}.` : 'No tools ran this hunt.',
    `Hunt phases: ${phase + 1}.`,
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
  const markdown = buildHuntReport({ title, findings: records, ...rest });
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
