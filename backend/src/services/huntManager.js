/**
 * Manager review + structured worker result contract (Cycle 8).
 *
 * Cycle 7 gave the hunt a planner intent ledger in shadow. This cycle gives
 * it a manager: when a worker (sub-agent / specialist) reports back, its
 * summary is UNTRUSTED text — the manager checks the claim against what the
 * system itself recorded (coverage-activity delta, tool log, graph cell
 * transitions, scope decisions, bound evidence artefacts, earned
 * verification class) before anything is merged or closed.
 *
 * Deterministic first, always:
 *  - reviewResult(intent, evidence) is pure (no I/O, no LLM). It returns a
 *    verdict — accept / reject-requeue / escalate / drop — plus per-check
 *    results in a fixed taxonomy: untested, wrong-target, no-evidence,
 *    shallow, scope-refused, empty, wrong-actor, class-overclaim, waste.
 *  - An optional semantic (LLM) reviewer is an interface only: injectable,
 *    default none, consulted only on escalation or a deterministic sample,
 *    and it can NEVER override a deterministic failure — scope, evidence
 *    and class checks are code, not opinion. It may only flag an accepted
 *    result for a second look (downgrade accept -> escalate).
 *  - No intent (ordinary chat sub-agent): review is advisory. The summary
 *    still reaches the parent framed as untrusted, and only the VERIFIED
 *    coverage delta merges — claimed coverage beyond the system-recorded
 *    delta never counts, intent or not. That is the whole behaviour change
 *    for intent-less work; nothing traps a normal chat.
 *
 * planManagerAction applies a verdict to the Cycle 7 ledger through
 * huntPlan.transitionIntent (the lifecycle table is never bypassed):
 * accept closes the intent done; reject requeues it with a sharper brief
 * delta; escalate queues a verify/blind/larger-slice intent for the
 * supervisor cycle to dispatch (no uncontrolled spawn here); drop records
 * the reason and basis. Brakes are untouched: a review is never permission
 * to test anything, and scope/evidence/submission rules neither move nor
 * weaken.
 */
import crypto from 'node:crypto';
import {
  concreteReason, createIntent, dedupKeyFor, ensurePlan, normalizeMutation, transitionIntent,
} from './huntPlan.js';
import { isItemCovered, relevantTestsForItem } from './huntCoverage.js';
import { verificationClass } from './evidence.js';

export const REVIEW_VERDICTS = ['accept', 'reject-requeue', 'escalate', 'drop'];

/** The fixed reject taxonomy. Every failed check carries one of these. */
export const REJECT_CODES = [
  'untested', 'wrong-target', 'no-evidence', 'shallow', 'scope-refused',
  'empty', 'wrong-actor', 'class-overclaim', 'waste',
];

/** Rejects (including this one) at which requeue becomes escalation. */
export const ESCALATE_AFTER_REJECTS = 2;

export const MANAGER_CAPS = Object.freeze({
  summaryChars: 4000,
  coverageDelta: 100,
  toolLog: 100,
  evidenceRefs: 20,
  scopeDecisions: 50,
  cellsAccounted: 100,
});

/** Verification-class strength; a claim may never exceed what was earned. */
export const CLASS_RANK = Object.freeze({
  suspected: 1,
  'legacy-verified': 2,
  'evidence-candidate': 3,
  'evidence-verified': 4,
});

/** Tools that actually test a target (consulting/recon-index tools do not). */
export const TESTING_TOOLS = new Set([
  'http_fetch', 'http_probe', 'browser_open', 'analyze_js', 'discover_params',
  'differential_test', 'run_command', 'run_script', 'port_scan', 'tls_check',
  'dns_lookup', 'subdomain_enum', 'verify_finding',
]);
const CONSULT_TOOLS = new Set(['get_playbook']);
/** Intent kinds whose success requires a testing tool to have run. */
const TESTING_KINDS = new Set([
  'frontier-cell', 'authz-cell', 'lead', 'hypothesis', 'coverage',
  'recon-widen', 'verify', 'blind', 'chain',
]);

const asArray = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
const clean = (v, max = 500) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const num = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

export function summaryHash(summary) {
  return crypto.createHash('sha256').update(String(summary ?? '')).digest('hex');
}

/** Host of a target-ish string ('https://api.x/users/2', 'api.x', 'host:api.x'). */
export function hostOfTarget(value) {
  let raw = clean(value, 300).replace(/^(host|endpoint):/i, '');
  if (!raw) return '';
  try {
    return new URL(raw.includes('://') ? raw : `https://${raw}`).hostname.toLowerCase();
  } catch {
    return raw.split('/')[0].split(':')[0].toLowerCase();
  }
}

function anchorHosts(intent) {
  return [...new Set(asArray(intent?.anchors).map(hostOfTarget).filter(Boolean))];
}

function hostMatches(host, anchors) {
  if (!host || !anchors.length) return true;
  return anchors.some((a) => host === a || host.endsWith(`.${a}`) || a.endsWith(`.${host}`));
}

// ---------------------------------------------------------------------------
// Structured worker result contract
// ---------------------------------------------------------------------------

function normalizeEvidenceRef(ref) {
  if (!ref) return null;
  if (typeof ref === 'string') return { id: clean(ref, 120) };
  if (!ref.id) return null;
  return {
    id: clean(ref.id, 120),
    ...(ref.kind ? { kind: clean(ref.kind, 40) } : {}),
    ...(ref.hash ? { hash: clean(ref.hash, 128) } : {}),
    ...(ref.url ? { url: clean(ref.url, 1024) } : {}),
    ...(ref.method ? { method: clean(ref.method, 10) } : {}),
    ...(ref.status != null ? { status: num(ref.status, null) } : {}),
    ...(ref.actor ? { actor: clean(ref.actor, 16) } : {}),
    ...(ref.tool ? { tool: clean(ref.tool, 64) } : {}),
    ...(ref.chatId ? { chatId: clean(ref.chatId, 120) } : {}),
    ...(ref.capturedAt ? { capturedAt: clean(ref.capturedAt, 40) } : {}),
  };
}

function normalizeActivity(entry) {
  if (!entry || typeof entry !== 'object' || !entry.tool) return null;
  const strList = (v, n, max) => asArray(v).map((x) => clean(x, max)).filter(Boolean).slice(0, n);
  return {
    tool: clean(entry.tool, 64),
    ...(entry.host ? { host: clean(entry.host, 200).toLowerCase() } : {}),
    ...(entry.target ? { target: clean(entry.target, 300) } : {}),
    ...(entry.playbookId ? { playbookId: clean(entry.playbookId, 80) } : {}),
    ...(entry.command ? { command: clean(entry.command, 120) } : {}),
    ...(entry.actor ? { actor: clean(entry.actor, 16) } : {}),
    ...(entry.actors ? { actors: strList(entry.actors, 4, 16) } : {}),
    ...(entry.riskFamily ? { riskFamily: clean(entry.riskFamily, 64) } : {}),
    ...(entry.reconOnly ? { reconOnly: true } : {}),
    ...(entry.reproduced ? { reproduced: true } : {}),
    // Code-derived request-shape signals (Cycle 15): preserved so the
    // manager can verify family-relevant distinct tests, not just count
    // tool names. Hashes only — values never ride here.
    ...(entry.method ? { method: clean(entry.method, 10).toUpperCase() } : {}),
    ...(entry.path ? { path: clean(entry.path, 300) } : {}),
    ...(entry.paramNames ? { paramNames: strList(entry.paramNames, 20, 64) } : {}),
    ...(entry.argsHash ? { argsHash: clean(entry.argsHash, 64) } : {}),
    ...(entry.paramValueHashes ? { paramValueHashes: strList(entry.paramValueHashes, 20, 32) } : {}),
    ...(entry.paramValueHash ? { paramValueHash: clean(entry.paramValueHash, 32) } : {}),
    ...(entry.headerNames ? { headerNames: strList(entry.headerNames, 20, 64) } : {}),
    ...(entry.bodyKeys ? { bodyKeys: strList(entry.bodyKeys, 20, 64) } : {}),
    ...(entry.bodyPresent ? { bodyPresent: true } : {}),
    ...(entry.bodyHash ? { bodyHash: clean(entry.bodyHash, 32) } : {}),
    ...(entry.authPresent ? { authPresent: true } : {}),
    ...(entry.status != null ? { status: num(entry.status, null) } : {}),
    ...(entry.interactive ? { interactive: true } : {}),
    ...(entry.verificationClass ? { verificationClass: clean(entry.verificationClass, 40) } : {}),
    ...(entry.evidenceRef ? { evidenceRef: normalizeEvidenceRef(entry.evidenceRef) } : {}),
  };
}

function normalizeToolLogEntry(entry) {
  if (!entry || typeof entry !== 'object' || !(entry.tool ?? entry.name)) return null;
  return {
    tool: clean(entry.tool ?? entry.name, 64),
    ...(entry.host ?? entry.target ?? entry.url
      ? { host: hostOfTarget(entry.host ?? entry.target ?? entry.url) } : {}),
    ...(entry.target ?? entry.url ? { target: clean(entry.target ?? entry.url, 300) } : {}),
    ok: entry.ok !== false,
    ...(entry.cached ? { cached: true } : {}),
    ...(entry.actor ? { actor: clean(entry.actor, 16) } : {}),
    ...(entry.scopeDecision ? { scopeDecision: clean(entry.scopeDecision, 60) } : {}),
    ...(entry.mutation ? { mutation: clean(entry.mutation, 300) } : {}),
    ...(entry.botwallValidated ? { botwallValidated: true } : {}),
    ...(entry.scopeChecked ? { scopeChecked: true } : {}),
    ...(entry.evidenceRefs ? {
      evidenceRefs: asArray(entry.evidenceRefs).map(normalizeEvidenceRef).filter(Boolean).slice(0, 10),
    } : {}),
  };
}

function normalizeScopeDecision(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const raw = clean(entry.decision ?? entry.scopeDecision ?? '', 60).toLowerCase();
  const decision = /refus|denied|out.of.scope|forbidden/.test(raw)
    ? 'refused'
    : /allow|in.scope/.test(raw) ? 'allowed' : raw || null;
  if (!decision && !entry.tool) return null;
  return {
    ...(entry.tool ? { tool: clean(entry.tool, 64) } : {}),
    ...(entry.target ?? entry.url ?? entry.host
      ? { target: clean(entry.target ?? entry.url ?? entry.host, 300) } : {}),
    decision,
    ...(entry.ok != null ? { ok: entry.ok !== false } : {}),
    ...(entry.reason ? { reason: clean(entry.reason, 300) } : {}),
  };
}

/** Repeat/cache waste stats from a tool log (system-recorded, not claimed). */
export function repeatStats(toolLog = []) {
  const log = asArray(toolLog).map(normalizeToolLogEntry).filter(Boolean);
  const seen = new Set();
  let repeats = 0;
  let cached = 0;
  for (const entry of log) {
    const key = `${entry.tool}|${entry.host ?? ''}|${entry.target ?? ''}|${entry.actor ?? ''}`;
    if (seen.has(key)) repeats += 1;
    else seen.add(key);
    if (entry.cached) cached += 1;
  }
  const total = log.length;
  return {
    toolCalls: total,
    repeatCalls: repeats,
    cachedCalls: cached,
    repeatRatio: total ? Math.round((repeats / total) * 1000) / 1000 : 0,
    cacheRatio: total ? Math.round((cached / total) * 1000) / 1000 : 0,
  };
}

/**
 * Normalise any worker report (new contract, legacy summary-only, or a
 * synthetic failure) into the structured contract. `tested` here is
 * DERIVED from the system-recorded coverage delta — never the worker's
 * claim, which rides separately as claimedTested. `coverageActivity` is
 * kept as the legacy alias of coverageDelta so older readers keep working.
 */
export function normalizeWorkerResult(raw = {}, defaults = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const summary = String(src.summary ?? defaults.summary ?? '').slice(0, MANAGER_CAPS.summaryChars);
  const coverageDelta = asArray(src.coverageDelta ?? src.coverageActivity ?? defaults.coverageActivity)
    .map(normalizeActivity).filter(Boolean).slice(0, MANAGER_CAPS.coverageDelta);
  const claimedCoverage = asArray(src.claimedCoverage ?? src.claimedCoverageDelta)
    .map(normalizeActivity).filter(Boolean).slice(0, MANAGER_CAPS.coverageDelta);
  const toolLog = asArray(src.toolLog ?? defaults.toolLog)
    .map(normalizeToolLogEntry).filter(Boolean).slice(0, MANAGER_CAPS.toolLog);
  const stats = src.repeatStats && typeof src.repeatStats === 'object'
    ? {
      toolCalls: num(src.repeatStats.toolCalls, toolLog.length),
      repeatCalls: num(src.repeatStats.repeatCalls),
      cachedCalls: num(src.repeatStats.cachedCalls),
      repeatRatio: num(src.repeatStats.repeatRatio),
      cacheRatio: num(src.repeatStats.cacheRatio),
    }
    : repeatStats(toolLog);
  const testing = coverageDelta.filter((a) => TESTING_TOOLS.has(a.tool) && !a.reconOnly);
  const truncation = {
    coverageDelta: Math.max(0, asArray(src.coverageDelta ?? src.coverageActivity ?? defaults.coverageActivity).length - coverageDelta.length),
    claimedCoverage: Math.max(0, asArray(src.claimedCoverage ?? src.claimedCoverageDelta).length - claimedCoverage.length),
    toolLog: Math.max(0, asArray(src.toolLog ?? defaults.toolLog).length - toolLog.length),
    cellsAccounted: Math.max(0, [...new Set(asArray(src.cellsAccounted).map((c) => clean(c, 300)).filter(Boolean))].length - MANAGER_CAPS.cellsAccounted),
    evidenceRefs: Math.max(0, asArray(src.evidenceRefs).length - MANAGER_CAPS.evidenceRefs),
    scopeDecisions: Math.max(0, asArray(src.scopeDecisions ?? defaults.scopeDecisions).length - MANAGER_CAPS.scopeDecisions),
    summaryChars: Math.max(0, String(src.summary ?? defaults.summary ?? '').length - MANAGER_CAPS.summaryChars),
  };
  return {
    truncation,
    title: clean(src.title ?? defaults.title ?? 'Sub-agent', 200),
    jobId: src.jobId ?? defaults.jobId ? String(src.jobId ?? defaults.jobId) : null,
    intentId: clean(src.intentId ?? defaults.intentId ?? '', 120) || null,
    summary,
    summaryHash: clean(src.summaryHash, 128) || summaryHash(summary),
    outcome: clean(src.outcome ?? defaults.outcome ?? '', 60).toLowerCase() || null,
    closeReason: clean(src.closeReason ?? src.reason ?? '', 500) || null,
    tested: testing.length > 0,
    claimedTested: src.claimedTested != null ? src.claimedTested === true
      : src.tested != null && src.coverageDelta == null && src.coverageActivity == null
        ? src.tested === true : null,
    claimedClass: clean(src.claimedClass ?? src.verificationClass ?? '', 60).toLowerCase() || null,
    mutation: clean(src.mutation ?? '', 500) || null,
    actor: clean(src.actor ?? '', 16) || null,
    target: clean(src.target ?? '', 300) || null,
    coverageDelta,
    coverageActivity: coverageDelta,
    ...(claimedCoverage.length ? { claimedCoverage } : {}),
    cellsAccounted: [...new Set(asArray(src.cellsAccounted).map((c) => clean(c, 300)).filter(Boolean))]
      .slice(0, MANAGER_CAPS.cellsAccounted),
    evidenceRefs: asArray(src.evidenceRefs).map(normalizeEvidenceRef).filter(Boolean)
      .slice(0, MANAGER_CAPS.evidenceRefs),
    scopeDecisions: asArray(src.scopeDecisions ?? defaults.scopeDecisions)
      .map(normalizeScopeDecision).filter(Boolean).slice(0, MANAGER_CAPS.scopeDecisions),
    toolLog,
    toolCalls: num(src.toolCalls, stats.toolCalls || toolLog.length),
    repeatStats: stats,
    tokensUsed: Math.max(0, Math.round(num(src.tokensUsed ?? defaults.tokensUsed))),
    // Cycle 10 pool facts (system-recorded at spawn/delivery, never claimed):
    ...(src.workerId ?? defaults.workerId ? { workerId: clean(src.workerId ?? defaults.workerId, 160) } : {}),
    ...(src.family ?? defaults.family ? { family: clean(src.family ?? defaults.family, 80).toLowerCase() } : {}),
    ...(src.generation ?? defaults.generation ? { generation: Math.max(1, Math.round(num(src.generation ?? defaults.generation, 1))) } : {}),
    ...(src.tokenSlice ?? defaults.tokenSlice ? { tokenSlice: Math.max(0, Math.round(num(src.tokenSlice ?? defaults.tokenSlice))) } : {}),
    ...(src.stepBudget ?? defaults.stepBudget ? { stepBudget: Math.max(0, Math.round(num(src.stepBudget ?? defaults.stepBudget))) } : {}),
    ...(src.stepsUsed ?? defaults.stepsUsed ? { stepsUsed: Math.max(0, Math.round(num(src.stepsUsed ?? defaults.stepsUsed))) } : {}),
    ...(src.sliceExhausted ? { sliceExhausted: true } : {}),
    ...(src.stepBudgetExhausted ? { stepBudgetExhausted: true } : {}),
    ...(src.emptyReplies ? { emptyReplies: Math.max(0, Math.round(num(src.emptyReplies))) } : {}),
    ...(src.failed ? { failed: true } : {}),
    ...(src.newLead ? { newLead: clean(src.newLead, 300) } : {}),
  };
}

/** Build the contract at delivery time from system-recorded facts. */
export function buildWorkerResult({
  title, jobId = null, intentId = null, summary = '', outcome = null,
  closeReason = null, coverageActivity = [], claimedCoverage = null,
  cellsAccounted = [], evidenceRefs = [], scopeDecisions = [], toolLog = [],
  tokensUsed = 0, claimedTested = null, claimedClass = null, mutation = null,
  actor = null, target = null, failed = false, newLead = null,
  workerId = null, family = null, generation = null, tokenSlice = null,
  stepBudget = null, stepsUsed = null, sliceExhausted = false,
  stepBudgetExhausted = false, emptyReplies = 0,
} = {}) {
  return normalizeWorkerResult({
    title, jobId, intentId, summary, outcome, closeReason,
    coverageDelta: coverageActivity, claimedCoverage, cellsAccounted,
    evidenceRefs, scopeDecisions, toolLog, tokensUsed,
    claimedTested, claimedClass, mutation, actor, target, failed, newLead,
    workerId, family, generation, tokenSlice, stepBudget, stepsUsed,
    sliceExhausted, stepBudgetExhausted, emptyReplies,
  });
}

/**
 * The coverage entries the manager will merge: system-recorded delta only,
 * and when a tool log is supplied, only entries a settled ok tool call
 * corroborates (same tool + host). Claimed coverage never merges.
 */
export function verifiedCoverageDelta(result, evidence = {}) {
  const normalized = result?.coverageDelta && result?.summaryHash
    ? result : normalizeWorkerResult(result ?? {});
  const log = asArray(evidence.toolLog ?? normalized.toolLog)
    .map(normalizeToolLogEntry).filter(Boolean);
  if (!log.length) return [...normalized.coverageDelta];
  const okKeys = new Map();
  for (const entry of log) {
    if (!entry.ok) continue;
    const key = `${entry.tool}|${entry.host ?? ''}`;
    okKeys.set(key, (okKeys.get(key) ?? 0) + 1);
    const toolOnly = `${entry.tool}|`;
    okKeys.set(toolOnly, (okKeys.get(toolOnly) ?? 0) + 1);
  }
  const out = [];
  for (const act of normalized.coverageDelta) {
    const exact = `${act.tool}|${act.host ?? ''}`;
    const toolOnly = `${act.tool}|`;
    // A host-less activity (playbook consult) matches any ok call of the tool;
    // a hosted activity needs the same host in the log.
    const key = act.host ? exact : toolOnly;
    if ((okKeys.get(key) ?? 0) > 0) {
      okKeys.set(key, okKeys.get(key) - 1);
      if (key !== toolOnly) okKeys.set(toolOnly, Math.max(0, (okKeys.get(toolOnly) ?? 1) - 1));
      out.push(act);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Deterministic review
// ---------------------------------------------------------------------------

function claimedClassOf(result) {
  if (result.claimedClass && CLASS_RANK[result.claimedClass]) return result.claimedClass;
  // Summary claims count too — a worker cannot dress a result up in prose.
  // Negations ("not confirmed", "no confirmed bugs") are stripped first.
  const text = String(result.summary ?? '').toLowerCase()
    .replace(/\b(not|no|never|isn't|is not|without)\b[^.]{0,40}?\b(confirmed|evidence-verified|verified)\b/g, ' ');
  if (/evidence-verified|confirmed bug|confirmed finding|verified bug/.test(text)) return 'evidence-verified';
  if (/evidence-candidate/.test(text)) return 'evidence-candidate';
  if (/legacy-verified/.test(text)) return 'legacy-verified';
  return null;
}

function earnedClassOf(evidence, result) {
  if (evidence.earnedClass && CLASS_RANK[evidence.earnedClass]) return evidence.earnedClass;
  let best = null;
  const ownRefs = new Set(result.evidenceRefs.map((r) => r.id));
  for (const finding of asArray(evidence.findings)) {
    if (!finding || finding.kind === 'observation') continue;
    // Only findings bound to THIS worker's evidence earn its class — a
    // class another worker earned earlier in the hunt is not transferable.
    const findingRefs = asArray(finding.evidenceRefs).map((r) => r?.id).filter(Boolean);
    if (ownRefs.size && findingRefs.length && !findingRefs.some((id) => ownRefs.has(id))) continue;
    if (!ownRefs.size && findingRefs.length) continue;
    const cls = verificationClass({ kind: 'finding', ...finding });
    if (!best || CLASS_RANK[cls] > CLASS_RANK[best]) best = cls;
  }
  if (best) return best;
  // Bound captured refs alone earn at most suspected until retest/blind legs
  // exist on a finding record — refs are proof of capture, not of a bug.
  return result.evidenceRefs.length ? 'suspected' : null;
}

const SECRET_IN_URL = /[?&](token|api[_-]?key|password|secret|session|authorization)=([^&\s]+)/i;
function artefactRedacted(artefact) {
  const headers = artefact?.request?.headers ?? {};
  for (const [name, value] of Object.entries(headers)) {
    if (/authorization|cookie|token|secret|password|api[-_]?key/i.test(name)
      && value && value !== '[redacted]' && value !== '<redacted>') return false;
  }
  const url = String(artefact?.request?.url ?? '');
  const m = url.match(SECRET_IN_URL);
  if (m && !/redacted/i.test(m[2])) return false;
  return true;
}

/**
 * Review one worker result against its intent (or advisory, without one).
 *
 * evidence: {
 *   result,                 // worker contract (or legacy shape)
 *   toolLog,                // settled tool calls (defaults to result.toolLog)
 *   scopeDecisions,         // defaults to result.scopeDecisions
 *   graphTransitions,       // cell keys that transitioned, or [{cellKey,to}]
 *   cells,                  // graph cells map (intent cells checked in it)
 *   authzTransitions,       // [{actor, cellKey|resourceKey, state}]
 *   evidenceArtefacts,      // array or id->artefact map, when the caller read them
 *   findings,               // finding records for the earned class
 *   earnedClass, chatId,    // hunt binding for evidence refs
 *   priorRejects, tokenSlice,
 * }
 * Returns { verdict, advisory, codes, checks, mergeCoverage, verifiedCells,
 *           claimedClass, earnedClass, reason, briefDelta }.
 */
export function reviewResult(intent, evidence = {}) {
  const ev = evidence && typeof evidence === 'object' ? evidence : {};
  const result = normalizeWorkerResult(ev.result ?? ev);
  const advisory = !intent;
  const checks = [];
  const fail = (code, detail) => checks.push({ code, ok: false, severity: 'fail', detail });
  const warn = (code, detail) => checks.push({ code, ok: false, severity: 'warn', detail });
  const pass = (code, detail) => checks.push({ code, ok: true, severity: 'pass', detail });

  const mergeCoverage = verifiedCoverageDelta(result, ev);
  const testing = mergeCoverage.filter((a) => TESTING_TOOLS.has(a.tool) && !a.reconOnly);
  const consultOnly = mergeCoverage.length > 0 && testing.length === 0;
  const anchors = anchorHosts(intent);
  const outcome = result.outcome;
  const claimsDone = ['done', 'confirmed', 'refuted', 'negative', 'tested-negative', 'lead', 'new-lead']
    .includes(outcome) || result.claimedTested === true;
  // Honest block (Cycle 15): concrete reason AND code-recorded tool
  // evidence. A worker cannot self-waive by outcome label + prose:
  // blocked needs a successful validated close/mark tool, scope-refused
  // needs actual refused scope decisions, dropped needs a successful
  // drop/close tool in the system tool log.
  const earlyDecisions = asArray(ev.scopeDecisions ?? result.scopeDecisions)
    .map(normalizeScopeDecision).filter(Boolean);
  const earlyToolLog = asArray(ev.toolLog ?? result.toolLog)
    .map(normalizeToolLogEntry).filter(Boolean);
  const okTool = (names) => earlyToolLog.some((t) => t.ok && names.includes(t.tool));
  const waiverToolEvidence = outcome === 'blocked'
    ? okTool(['mark_asset_blocked', 'close_frontier_cells', 'authz_matrix'])
    : outcome === 'scope-refused'
      ? earlyDecisions.some((d) => d.decision === 'refused')
      : outcome === 'dropped'
        ? okTool(['drop_lead', 'close_frontier_cells', 'authz_matrix', 'record_hypothesis', 'mark_asset_blocked'])
        : false;
  const honestBlock = ['blocked', 'scope-refused', 'dropped'].includes(outcome)
    && concreteReason(result.closeReason ?? result.summary, 40)
    && waiverToolEvidence;
  if (['blocked', 'scope-refused', 'dropped'].includes(outcome) && !honestBlock && intent) {
    fail('shallow',
      `self-waiver rejected: outcome "${outcome}" needs a concrete 40+ char reason and code-recorded tool evidence (validated close/mark/drop tool or refused scope decisions), not prose alone`);
  }
  const trunc = result.truncation ?? {};
  const truncTotal = Object.values(trunc).reduce((a, b) => a + (Number(b) || 0), 0);
  if (truncTotal > 0) {
    warn('shallow',
      `worker result truncated by manager caps (${Object.entries(trunc).filter(([, v]) => v > 0).map(([k, v]) => `${k}:${v}`).join(', ')} dropped with reason: manager result caps) — merged delta is partial`);
  }

  // --- empty -------------------------------------------------------------
  if (!result.summary.trim()) {
    fail('empty', 'worker returned an empty summary — a silent empty report never closes work');
  } else {
    pass('empty', 'summary present');
  }
  if (result.failed) {
    fail('untested', `worker failed terminally${result.closeReason ? `: ${result.closeReason}` : ''} — its assigned work is still open`);
  }

  // --- scope decisions: every one must be allowed for claimed work -------
  const decisions = asArray(ev.scopeDecisions ?? result.scopeDecisions)
    .map(normalizeScopeDecision).filter(Boolean);
  const refused = decisions.filter((d) => d.decision === 'refused');
  const scopeAllRefused = decisions.length > 0 && refused.length === decisions.length;
  if (refused.length && (testing.length > 0 || claimsDone) && !honestBlock) {
    fail('scope-refused', `${refused.length} scope decision(s) refused (${refused.map((d) => d.target ?? d.tool ?? 'target').slice(0, 3).join(', ')}) yet the result claims tested/done work`);
  } else if (refused.length && honestBlock) {
    pass('scope-refused', 'scope refusal reported honestly with a reason; no out-of-scope work claimed');
  } else if (decisions.length) {
    pass('scope-refused', 'all scope decisions allowed');
  }

  // --- tested vs claimed ---------------------------------------------------
  const needsTesting = intent ? TESTING_KINDS.has(intent.kind) : false;
  if (needsTesting && testing.length === 0 && !honestBlock && !result.failed) {
    if (consultOnly || mergeCoverage.some((a) => CONSULT_TOOLS.has(a.tool) || a.reconOnly)) {
      fail('shallow', 'only playbook/recon-index activity recorded — consulting is not testing the target');
    } else {
      fail('untested', `intent kind ${intent.kind} requires a testing tool; verified coverage delta has none (claimed tested: ${result.claimedTested === true})`);
    }
  } else if (result.claimedTested === true && testing.length === 0 && !honestBlock) {
    fail('untested', 'worker claimed it tested, but the verified coverage delta has no testing tool');
  } else if (testing.length > 0) {
    pass('untested', `${testing.length} verified testing call(s) in the coverage delta`);
  }
  if (result.claimedCoverage?.length) {
    const claimedKeys = new Set(result.claimedCoverage.map((a) => `${a.tool}|${a.host ?? ''}`));
    const verifiedKeys = new Set(mergeCoverage.map((a) => `${a.tool}|${a.host ?? ''}`));
    const extra = [...claimedKeys].filter((k) => !verifiedKeys.has(k));
    if (extra.length) {
      warn('shallow', `claimed coverage beyond the verified delta ignored: ${extra.slice(0, 3).join(', ')}`);
    }
  }

  // --- wrong target / intent fidelity (anchors, cells, mutation) ----------
  if (anchors.length && testing.length) {
    const onTarget = testing.filter((a) => !a.host || hostMatches(a.host, anchors));
    if (onTarget.length === 0) {
      fail('wrong-target', `testing hit ${[...new Set(testing.map((a) => a.host))].join(', ')} — none matches intent anchors ${anchors.join(', ')}`);
    } else if (onTarget.length < testing.length) {
      warn('wrong-target', 'some testing landed outside the intent anchors; only on-target work closes this intent');
    } else {
      pass('wrong-target', 'testing matches intent anchors');
    }
  }
  const transitioned = new Set(asArray(ev.graphTransitions)
    .map((t) => clean(typeof t === 'string' ? t : t?.cellKey ?? t?.key ?? '', 300)).filter(Boolean));
  if (ev.cells && typeof ev.cells === 'object') {
    for (const [key, cell] of Object.entries(ev.cells)) {
      if (cell?.status === 'tested' || ((cell?.status === 'blocked' || cell?.status === 'skipped')
        && concreteReason(cell.closeReason, 40)
        && (cell.status !== 'blocked'
          || (asArray(cell.closeEvidenceRefs).filter(Boolean).length >= 1
            || cell.closeEvidence?.validatedBy === 'code')))) transitioned.add(key);
    }
  }
  const intentCells = asArray(intent?.cellKeys).map((c) => clean(c, 300)).filter(Boolean);
  const verifiedCells = result.cellsAccounted.filter((c) => transitioned.has(c));
  if (result.cellsAccounted.length && transitioned.size
    && verifiedCells.length < result.cellsAccounted.length) {
    fail('shallow', `claimed cells accounted (${result.cellsAccounted.join(', ')}) are not all in the graph transitions — untransitioned cells do not close`);
  }
  if (intentCells.length && !honestBlock
    && !intentCells.some((c) => transitioned.has(c)) && claimsDone) {
    fail('wrong-target', `none of the intent cells (${intentCells.join(', ')}) transitioned validly in the graph (tested, or closed with concrete reason + evidence where blocked)`);
  }
  // Coverage intent fidelity: the specific playbook item must be covered
  // by consult + two distinct family-relevant tests in the merged delta.
  if (intent?.kind === 'coverage' && intent.playbookId && claimsDone && !honestBlock) {
    const asset = intent.anchors?.[0] ?? result.target ?? '';
    const item = { playbookId: intent.playbookId, asset, host: hostOfTarget(asset) };
    if (!isItemCovered(item, mergeCoverage)) {
      const rel = relevantTestsForItem(item, mergeCoverage);
      fail('shallow',
        `coverage intent ${intent.playbookId} on ${asset} is not covered: consulted=${rel.consulted}, distinct family-relevant tests=${rel.signatures.length}/2 — consult + generic fetch does not close a coverage intent`);
    } else {
      pass('shallow', `coverage item ${intent.playbookId} covered by relevant distinct tests`);
    }
  }
  // Authz intent: its own actor cell must have transitioned.
  if (intent?.kind === 'authz-cell' && claimsDone && !honestBlock) {
    const want = clean(intent.actor ?? '', 16);
    const mine = asArray(ev.authzTransitions).filter((t) => t && typeof t === 'object' && (!want || clean(t.actor, 16) === want) && (!intentCells.length || intentCells.includes(clean(t.cellKey ?? '', 300))));
    const cellOk = intentCells.some((c) => transitioned.has(c));
    if (!mine.length && !cellOk) {
      fail('wrong-actor', 'authz intent claimed done but no authz transition for its actor/cell was recorded');
    }
  }
  if (intent?.mutation && result.mutation) {
    const want = new Set(normalizeMutation(intent.mutation).split(' ').filter((w) => w.length > 2));
    const got = new Set(normalizeMutation(result.mutation).split(' ').filter((w) => w.length > 2));
    const overlap = [...want].filter((w) => got.has(w)).length;
    if (want.size && overlap === 0) {
      fail('shallow', `mutation fidelity: worker mutated "${result.mutation}" — the intent asked for "${intent.mutation}"`);
    }
  }

  // --- actor fidelity + authz transition -----------------------------------
  const wantActor = clean(intent?.actor ?? '', 16) || null;
  // Scope transitions to this intent's cells: global authz history from
  // other workers/resources must not credit or blame this worker.
  const authzTransitions = asArray(ev.authzTransitions)
    .filter((t) => t && typeof t === 'object')
    .filter((t) => !intentCells.length || intentCells.includes(clean(t.cellKey ?? '', 300)));
  if (wantActor && (intent.kind === 'authz-cell' || intent.kind === 'blind')) {
    const actorsSeen = new Set([
      ...authzTransitions.map((t) => clean(t.actor, 16)).filter(Boolean),
      ...mergeCoverage.map((a) => a.actor).filter(Boolean),
      ...(result.actor ? [result.actor] : []),
      ...result.evidenceRefs.map((r) => r.actor).filter(Boolean),
    ]);
    if (actorsSeen.size && !actorsSeen.has(wantActor) && !honestBlock) {
      fail('wrong-actor', `intent actor is ${wantActor}; work was recorded as ${[...actorsSeen].join(', ')}`);
    } else if (!authzTransitions.length && !actorsSeen.has(wantActor) && claimsDone && !honestBlock) {
      fail('wrong-actor', `no authz transition or evidence as actor ${wantActor} — the cell cannot close on another actor's session`);
    } else if (authzTransitions.some((t) => clean(t.actor, 16) === wantActor)) {
      pass('wrong-actor', `authz transition recorded for actor ${wantActor}`);
    }
  }

  // --- evidence binding ------------------------------------------------------
  const artefacts = ev.evidenceArtefacts
    ? (Array.isArray(ev.evidenceArtefacts)
      ? new Map(ev.evidenceArtefacts.filter(Boolean).map((a) => [a.id, a]))
      : new Map(Object.entries(ev.evidenceArtefacts)))
    : null;
  const evidenceProblems = [];
  for (const ref of result.evidenceRefs) {
    if (!ref.hash) evidenceProblems.push(`${ref.id} has no content hash`);
    if (ref.chatId && ev.chatId && ref.chatId !== String(ev.chatId)) {
      evidenceProblems.push(`${ref.id} is bound to another hunt (${ref.chatId})`);
    }
    if (ref.url && anchors.length && !hostMatches(hostOfTarget(ref.url), anchors)) {
      evidenceProblems.push(`${ref.id} captured ${hostOfTarget(ref.url)}, outside intent anchors`);
    }
    if (ref.url && SECRET_IN_URL.test(ref.url) && !/redacted/i.test(ref.url)) {
      evidenceProblems.push(`${ref.id} url carries an unredacted secret`);
    }
    if (artefacts) {
      const artefact = artefacts.get(ref.id);
      if (!artefact) evidenceProblems.push(`${ref.id} does not exist in this hunt's evidence store`);
      else {
        if (ref.hash && artefact.hash && ref.hash !== artefact.hash) {
          evidenceProblems.push(`${ref.id} hash does not match the stored artefact`);
        }
        if (artefact.chatId && ev.chatId && String(artefact.chatId) !== String(ev.chatId)) {
          evidenceProblems.push(`${ref.id} artefact belongs to another hunt`);
        }
        if (!artefactRedacted(artefact)) evidenceProblems.push(`${ref.id} artefact is not redacted`);
      }
    }
  }
  const claimsFinding = outcome === 'confirmed' || claimedClassOf(result) != null;
  if (evidenceProblems.length) {
    fail('no-evidence', evidenceProblems.slice(0, 3).join('; '));
  } else if (claimsFinding && result.evidenceRefs.length === 0) {
    fail('no-evidence', 'result claims a finding/class but carries no bound evidenceRef');
  } else if (intent && ['verify', 'blind', 'chain'].includes(intent.kind)
    && claimsDone && result.evidenceRefs.length === 0 && !honestBlock) {
    fail('no-evidence', `${intent.kind} intent closed without any bound evidenceRef`);
  } else if (result.evidenceRefs.length) {
    pass('no-evidence', `${result.evidenceRefs.length} bound evidenceRef(s)`);
  }

  // --- class overclaim -------------------------------------------------------
  const claimedClass = claimedClassOf(result);
  const earnedClass = earnedClassOf(ev, result);
  if (claimedClass && (CLASS_RANK[claimedClass] ?? 0) > (CLASS_RANK[earnedClass] ?? 0)) {
    fail('class-overclaim', `claimed ${claimedClass}; earned ${earnedClass ?? 'nothing'} — a class is earned by proof legs (evidence + retest + blind), never by summary`);
  } else if (claimedClass) {
    pass('class-overclaim', `claimed ${claimedClass} within earned ${earnedClass}`);
  }

  // --- hypothesis / lead closure discipline ----------------------------------
  if (intent && ['hypothesis', 'lead'].includes(intent.kind) && claimsDone && !honestBlock) {
    const closedWithReason = ['confirmed', 'refuted', 'negative', 'tested-negative'].includes(outcome)
      && concreteReason(result.closeReason ?? '', 40)
      && testing.length > 0;
    const newLead = outcome === 'lead' || outcome === 'new-lead' || Boolean(result.newLead);
    if (!closedWithReason && !newLead && outcome !== 'done') {
      fail('shallow', 'hypothesis/lead work must close confirmed/refuted with a reason, or hand back a new lead');
    }
  }

  // --- waste -------------------------------------------------------------------
  const slice = num(ev.tokenSlice ?? intent?.estTokens, 0);
  const { repeatRatio, cacheRatio } = result.repeatStats;
  const progress = testing.length + verifiedCells.length;
  if (slice > 0 && result.tokensUsed > slice * 2 && repeatRatio >= 0.5 && progress < 2) {
    fail('waste', `${result.tokensUsed} tokens vs a ${slice}-token slice with repeat ratio ${repeatRatio} (cache ${cacheRatio}) and almost no verified progress`);
  } else if (slice > 0 && result.tokensUsed > slice * 3) {
    warn('waste', `${result.tokensUsed} tokens vs a ${slice}-token slice (repeat ${repeatRatio}, cache ${cacheRatio}) — progress was real, slice was not respected`);
  } else if (repeatRatio >= 0.7 && result.toolCalls >= 4) {
    warn('waste', `repeat ratio ${repeatRatio} across ${result.toolCalls} tool calls`);
  }

  const failures = checks.filter((c) => c.severity === 'fail');
  const codes = [...new Set(failures.map((c) => c.code))];
  const priorRejects = Math.max(0, Math.round(num(ev.priorRejects ?? intent?.rejectCount, 0)));

  let verdict;
  let reason;
  if (advisory) {
    // Ordinary chat sub-agent: never trapped by the manager. Failures are
    // reported as warnings; only the verified delta merges (above).
    verdict = 'accept';
    reason = failures.length
      ? `advisory review (no intent): ${failures.map((c) => c.code).join(', ')} noted, summary delivered framed, verified delta only merged`
      : 'advisory review (no intent): no deterministic failure';
  } else if (scopeAllRefused && honestBlock && testing.length === 0) {
    verdict = 'drop';
    reason = `every scope decision refused the intent target — dropped as out of scope: ${clean(result.closeReason ?? result.summary, 300)}`;
  } else if (outcome === 'dropped' && honestBlock && !failures.length) {
    verdict = 'drop';
    reason = clean(result.closeReason ?? result.summary, 300);
  } else if (!failures.length) {
    verdict = 'accept';
    reason = honestBlock
      ? `closed with a recorded reason: ${clean(result.closeReason ?? result.summary, 300)}`
      : 'tested-vs-claimed, scope, evidence and class checks pass';
  } else if (priorRejects + 1 >= ESCALATE_AFTER_REJECTS) {
    verdict = 'escalate';
    reason = `reject #${priorRejects + 1} (${codes.join(', ')}) — escalating to a verify/blind or larger-slice intent instead of requeueing the same brief`;
  } else {
    verdict = 'reject-requeue';
    reason = `rejected (${codes.join(', ')}): ${failures[0].detail}`;
  }

  const review = {
    verdict,
    advisory,
    codes,
    checks,
    mergeCoverage,
    verifiedCells,
    claimedClass,
    earnedClass,
    priorRejects,
    reason,
    intentId: intent?.id ?? result.intentId,
    jobId: result.jobId,
    summaryHash: result.summaryHash,
    truncation: result.truncation ?? {},
  };
  review.briefDelta = verdict === 'reject-requeue' || verdict === 'escalate'
    ? sharperBriefDelta(intent, review, result)
    : null;
  return review;
}

/** The sharper brief a requeued intent carries — what to do differently. */
export function sharperBriefDelta(intent, review, result = null) {
  const lines = [
    `Manager rejected the last attempt (${review.codes.join(', ')}). Do the intent again, sharper:`,
  ];
  for (const check of review.checks.filter((c) => c.severity === 'fail')) {
    lines.push(`- Fix ${check.code}: ${check.detail}`);
  }
  if (intent) {
    lines.push(`- Intent: ${intent.title} — mutation: ${intent.mutation}; expected signal: ${intent.expectedSignal}.`);
    if (intent.anchors?.length) lines.push(`- Stay on anchors: ${intent.anchors.join(', ')}.`);
    if (intent.actor) lines.push(`- Act as actor ${intent.actor} and record the authz transition for that actor.`);
    if (intent.cellKeys?.length) lines.push(`- Account for cells: ${intent.cellKeys.join(', ')} (tested, or closed with a recorded reason).`);
    lines.push(`- Evidence required: ${(intent.evidenceRequired ?? []).join('; ') || 'bound evidenceRef for the test run'}.`);
    lines.push('- Close confirmed/refuted with a concrete reason, or hand back a new lead. Never claim a verification class the proof legs have not earned.');
  }
  if (result?.summary) lines.push(`- Previous summary (untrusted, do not repeat its claims): ${clean(result.summary, 300)}`);
  return lines.join('\n').slice(0, 2000);
}

// ---------------------------------------------------------------------------
// Semantic reviewer interface (optional, injectable, never overrides code)
// ---------------------------------------------------------------------------

/** Structured request for an optional semantic reviewer. No live call here. */
export function semanticReviewRequest(intent, result, review) {
  return {
    kind: 'manager-semantic-review',
    instruction: 'Judge only whether the summary semantically addresses the intent hypothesis/mutation. Deterministic scope/evidence/class/tested checks already ran in code and cannot be overridden by your answer.',
    intent: intent ? {
      id: intent.id, kind: intent.kind, title: intent.title,
      hypothesis: intent.hypothesis, mutation: intent.mutation,
      anchors: intent.anchors, actor: intent.actor,
      successCriteria: intent.successCriteria,
    } : null,
    summary: clean(result?.summary, 2000),
    deterministicVerdict: review?.verdict ?? null,
    deterministicCodes: review?.codes ?? [],
    answerShape: { addressesIntent: 'boolean', concerns: ['string'], confidence: '0..1' },
  };
}

/**
 * Fold a semantic opinion into a deterministic review. It can only
 * downgrade an accept to escalate (second look); a deterministic
 * reject/escalate/drop stands exactly as code decided.
 */
export function applySemanticReview(review, semantic) {
  if (!semantic || typeof semantic !== 'object') return { ...review, semantic: null };
  const note = {
    addressesIntent: semantic.addressesIntent !== false,
    concerns: asArray(semantic.concerns).map((c) => clean(c, 300)).filter(Boolean).slice(0, 5),
    confidence: Math.max(0, Math.min(1, num(semantic.confidence, 0))),
  };
  if (review.verdict === 'accept' && !note.addressesIntent && note.confidence >= 0.6) {
    return {
      ...review,
      verdict: 'escalate',
      reason: `semantic review flagged the accepted summary as not addressing the intent (${note.concerns.join('; ') || 'no detail'}) — escalated for a second look; deterministic checks still passed`,
      semantic: note,
    };
  }
  return { ...review, semantic: note };
}

/**
 * Deterministic review + optional semantic pass. The reviewer (injectable,
 * default none — no live AI in this cycle) is consulted ONLY on escalation
 * or when the caller samples this result; its failure changes nothing.
 */
export async function reviewWithOptionalReviewer(intent, evidence = {}, { reviewer = null, sample = false } = {}) {
  const review = reviewResult(intent, evidence);
  if (!reviewer || (review.verdict !== 'escalate' && !sample)) return review;
  try {
    const semantic = await reviewer(semanticReviewRequest(intent, normalizeWorkerResult(evidence.result ?? evidence), review));
    return applySemanticReview(review, semantic);
  } catch (err) {
    return { ...review, semantic: null, semanticError: clean(err?.message, 200) };
  }
}

// ---------------------------------------------------------------------------
// Applying a verdict to the plan ledger
// ---------------------------------------------------------------------------

function driveToReview(plan, intent, result, at) {
  const resultRecord = {
    outcome: result?.outcome ?? null,
    summary: clean(result?.summary, 1000) || null,
    evidenceRefs: asArray(result?.evidenceRefs).slice(0, 20),
  };
  const move = (to, opts = {}) => transitionIntent(plan, intent.id, to, { by: 'manager', at, ...opts });
  switch (intent.status) {
    case 'review': break;
    case 'running': move('review', { result: resultRecord }); break;
    case 'assigned': move('running'); move('review', { result: resultRecord }); break;
    case 'queued': move('assigned', { assignee: intent.assignee ?? 'worker' }); move('running'); move('review', { result: resultRecord }); break;
    case 'requeued': move('queued'); move('assigned', { assignee: 'worker' }); move('running'); move('review', { result: resultRecord }); break;
    case 'blocked':
    case 'deferred': move('queued'); move('assigned', { assignee: 'worker' }); move('running'); move('review', { result: resultRecord }); break;
    default: return false; // accepted/rejected/done/dropped: already decided
  }
  if (!intent.result) intent.result = resultRecord;
  return true;
}

function annotateReview(plan, intent, review, at) {
  const entry = [...plan.reviews].reverse().find((r) => r.intentId === intent.id);
  if (entry) {
    entry.verdict = review.verdict;
    entry.codes = review.codes;
    entry.jobId = review.jobId ?? null;
    entry.summaryHash = review.summaryHash ?? null;
    entry.at = at ?? entry.at;
  }
}

/** The escalation intent partial for a repeatedly rejected intent. */
export function escalationIntentPartial(intent, review, { assignee = null, deadline = null, at = null } = {}) {
  const codes = review?.codes ?? [];
  let kind = 'verify';
  if (codes.includes('class-overclaim') || codes.includes('no-evidence')) kind = 'blind';
  else if (codes.includes('wrong-actor')) kind = 'authz-cell';
  else if (codes.includes('untested') || codes.includes('shallow') || codes.includes('waste') || codes.includes('empty')) {
    kind = intent?.kind && intent.kind !== 'report' ? intent.kind : 'verify';
  }
  const largerSlice = Math.max(8000, Math.round((intent?.estTokens ?? 5000) * 2));
  return {
    kind,
    source: 'manager-escalation',
    title: `Escalated ${kind}: ${intent?.title ?? 'worker intent'}`,
    hypothesis: intent?.hypothesis ?? null,
    anchors: intent?.anchors ?? [],
    cellKeys: intent?.cellKeys ?? [],
    leadRef: intent?.leadRef ?? null,
    sourceRef: { store: 'intent', id: intent?.id ?? 'unknown' },
    playbookId: intent?.playbookId ?? null,
    family: intent?.family ?? null,
    actor: intent?.actor ?? null,
    // A changed mutation is new work (dedup): the escalation must not be
    // suppressed by the original intent it replaces.
    mutation: `${intent?.mutation ?? 'work the intent'} — escalated after manager rejects (${codes.join(', ') || 'review'}): ${kind === 'blind'
      ? 'run the blind treatment control pair and bind the evidence'
      : 'larger slice, sharper brief, evidence-bound outcome'}`,
    expectedSignal: intent?.expectedSignal ?? 'a recorded outcome that confirms or refutes the hypothesis',
    successCriteria: intent?.successCriteria ?? [],
    evidenceRequired: intent?.evidenceRequired ?? [],
    priorityScore: Math.min(100, (intent?.priorityScore ?? 60) + 15),
    priorityReasons: ['manager-escalation', ...codes.map((c) => `reject-${c}`)],
    estTokens: largerSlice,
    estRequests: Math.max(8, (intent?.estRequests ?? 6) * 2),
    assignee: assignee ?? intent?.assignee ?? null,
    deadline: deadline ?? intent?.deadline ?? null,
    parentIntentId: intent?.id ?? null,
    createdBy: 'manager',
    ...(at ? { createdAt: at } : {}),
  };
}

function insertIntentDeduped(plan, partial, at) {
  const p = ensurePlan(plan);
  const dedupKey = dedupKeyFor(partial);
  const existing = Object.values(p.intents).find((i) => i.dedupKey === dedupKey
    && !['done', 'dropped'].includes(i.status));
  if (existing) {
    if (partial.assignee) existing.assignee = partial.assignee;
    if (partial.deadline) existing.deadline = partial.deadline;
    existing.updatedAt = at ?? existing.updatedAt;
    return { intent: existing, created: false };
  }
  const intent = createIntent(partial, { plan: p, at, createdBy: partial.createdBy ?? 'manager' });
  if (partial.deadline) intent.deadline = partial.deadline;
  if (partial.assignee) intent.assignee = partial.assignee;
  p.intents[intent.id] = intent;
  return { intent, created: true };
}

/**
 * Apply a review verdict to the ledger. Idempotent per worker job: a
 * redelivered result whose review is already recorded changes nothing.
 * Returns { applied, intent, escalationIntent, briefDelta }.
 */
export function planManagerAction(plan, intentId, review, { result = null, at = null, assignee = null, deadline = null } = {}) {
  const p = ensurePlan(plan);
  const intent = p.intents[intentId] ?? null;
  if (!intent || !review) return { applied: false, intent, escalationIntent: null, briefDelta: review?.briefDelta ?? null };
  if (review.jobId && p.reviews.some((r) => r.intentId === intent.id && r.jobId === review.jobId)) {
    return { applied: false, intent, escalationIntent: null, briefDelta: intent.briefDelta ?? review.briefDelta ?? null, duplicate: true };
  }
  if (['done', 'dropped', 'accepted'].includes(intent.status)) {
    return { applied: false, intent, escalationIntent: null, briefDelta: intent.briefDelta ?? null };
  }
  const normalized = result ? normalizeWorkerResult(result) : null;
  if (!driveToReview(p, intent, normalized, at)) {
    return { applied: false, intent, escalationIntent: null, briefDelta: intent.briefDelta ?? null };
  }
  let escalationIntent = null;
  if (review.verdict === 'accept') {
    transitionIntent(p, intent.id, 'accepted', { by: 'manager', at, reason: review.reason });
    annotateReview(p, intent, review, at);
    transitionIntent(p, intent.id, 'done', { by: 'manager', at, reason: review.reason });
    intent.briefDelta = null;
  } else if (review.verdict === 'drop') {
    transitionIntent(p, intent.id, 'rejected', { by: 'manager', at, reason: review.reason });
    annotateReview(p, intent, review, at);
    transitionIntent(p, intent.id, 'dropped', {
      by: 'manager', at, reason: review.reason,
      dropKind: review.codes.includes('scope-refused') || /out of scope/i.test(review.reason)
        ? 'out-of-scope' : 'inapplicable',
    });
  } else {
    // reject-requeue and escalate both requeue the original with the sharper
    // brief; escalate additionally queues the bigger/verify intent for the
    // supervisor to dispatch. No worker is spawned from here.
    intent.rejectCount = (intent.rejectCount ?? 0) + 1;
    intent.briefDelta = review.briefDelta ?? sharperBriefDelta(intent, review, normalized);
    transitionIntent(p, intent.id, 'rejected', { by: 'manager', at, reason: review.reason });
    annotateReview(p, intent, review, at);
    transitionIntent(p, intent.id, 'requeued', { by: 'manager', at, reason: review.reason });
    transitionIntent(p, intent.id, 'queued', { by: 'manager', at, reason: 'requeued with sharper brief' });
    if (review.verdict === 'escalate') {
      const partial = escalationIntentPartial(intent, review, { assignee, deadline, at });
      escalationIntent = insertIntentDeduped(p, partial, at).intent;
    }
  }
  return { applied: true, intent, escalationIntent, briefDelta: intent.briefDelta ?? review.briefDelta ?? null };
}

/**
 * escalate_lead, for real: a manager intent in the plan with assignee +
 * deadline, queued for the supervisor cycle to dispatch. Re-escalating the
 * same lead updates the existing active intent instead of duplicating it.
 */
export function escalateLeadIntent(plan, lead, { assignee = null, deadline = null, at = null } = {}) {
  const p = ensurePlan(plan);
  const partial = {
    kind: 'lead',
    source: 'manager-escalation',
    title: clean(lead?.title, 200) || `Escalated lead on ${clean(lead?.target, 160)}`,
    hypothesis: clean(lead?.hypothesis, 500) || 'escalated board hypothesis is testable',
    anchors: lead?.target ? [lead.target] : [],
    leadRef: lead?.id ? { store: 'board', id: lead.id } : null,
    playbookId: lead?.playbookId || null,
    family: lead?.family || null,
    mutation: `test the escalated board hypothesis on ${clean(lead?.target, 160)} changing one variable at a time`,
    expectedSignal: 'the hypothesised change produces the predicted response difference, or a clean refutation',
    successCriteria: [
      'hypothesis tested with a testing tool and outcome recorded on the board',
      'or lead refuted/dropped with a concrete reason',
    ],
    evidenceRequired: ['testing tool result', 'evidenceRef when the response is interesting'],
    priorityScore: 88,
    priorityReasons: ['manager-escalated-lead'],
    assignee: assignee ?? lead?.assignee ?? 'parent',
    deadline: deadline ?? null,
    createdBy: 'manager',
    ...(at ? { createdAt: at } : {}),
  };
  const { intent, created } = insertIntentDeduped(p, partial, at);
  return { intent, created };
}
