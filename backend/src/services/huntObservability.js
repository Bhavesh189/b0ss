/**
 * Hunt observability (Cycle 12): one code-owned view of a hunt's plan /
 * supervisor state for the API, War Room plan panel, chat status and the
 * report appendix.
 *
 * Anti-spoofing rule: every label here is derived from enums and counts
 * in system-recorded state (plan ledger, reviews, stall events, pool
 * registry, usage events, completion predicate). Model text — intent
 * titles aside, which are shown only sanitised to the hunt's owner —
 * never becomes a status, a verdict or a completion claim. A model
 * saying "hunt complete / all workers done" changes nothing here; only
 * the strict predicate and the recorded ledger do.
 *
 * Spend-by-role counts every usage event exactly once (planner /
 * manager / workers / verify / other); the role totals always sum to
 * the hunt total, so role spend can never double-count worker spend
 * that also rolled up to the parent.
 */
import { ensurePlan, planSummary, ACTIVE_STATUSES } from './huntPlan.js';
import { ensureSupervisor, supervisorSummary, RECOVERY_LADDER, BUDGET_SHARES } from './huntSupervisor.js';
import { poolSummary, POOL_CAPS } from './huntPool.js';
import { replanSummary } from './huntReplan.js';
import { sanitizeLogValue } from './huntLog.js';
import { redactSecrets } from '../lib/redact.js';
import { browseSummary } from './huntBrowse.js';
import { logicReportAppendix, logicSummary } from './huntLogic.js';

export const SPEND_ROLES = Object.freeze(['planner', 'manager', 'workers', 'verify', 'other']);

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const cleanText = (v, max = 200) => redactSecrets(String(v ?? ''))
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u001f\u007f]+/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);
const mdCell = (v, max = 160) => cleanText(v, max).replace(/\|/g, '\\|').replace(/`/g, "'");

/** Public intent shape: owner-visible, sanitised, no briefs/results prose. */
export function publicIntent(intent) {
  if (!intent) return null;
  return {
    id: String(intent.id ?? ''),
    kind: cleanText(intent.kind, 40),
    title: cleanText(intent.title, 160),
    status: cleanText(intent.status, 30),
    epoch: num(intent.epoch),
    family: intent.family ? cleanText(intent.family, 60) : null,
    actor: intent.actor ? cleanText(intent.actor, 30) : null,
    playbookId: intent.playbookId ? cleanText(intent.playbookId, 80) : null,
    attempts: num(intent.attempts),
    maxAttempts: num(intent.maxAttempts) || 3,
    rejectCount: num(intent.rejectCount),
    priorityScore: num(intent.priorityScore),
    assignee: intent.assignee ? cleanText(intent.assignee, 80) : null,
    createdBy: cleanText(intent.createdBy, 60) || null,
    // Reason is a code-recorded lifecycle reason (manager/supervisor),
    // sanitised + capped; result summaries/hypotheses never ride along.
    statusReason: intent.statusReason ? cleanText(intent.statusReason, 240) : null,
    resultOutcome: intent.result?.outcome ? cleanText(intent.result.outcome, 40) : null,
    createdAt: intent.createdAt ?? null,
    updatedAt: intent.updatedAt ?? null,
  };
}

/** Intent lifecycle tallies for status + appendix. Pure. */
export function intentStats(plan) {
  const p = ensurePlan(plan);
  const intents = Object.values(p.intents);
  const attempted = intents.filter((i) => num(i.attempts) > 0
    || (Array.isArray(i.history) && i.history.some((h) => h?.to === 'running')));
  const reviews = Array.isArray(p.reviews) ? p.reviews : [];
  const acceptedReviews = reviews.filter((r) => r.decision === 'accepted' || r.verdict === 'accept');
  const rejectedReviews = reviews.filter((r) => r.decision === 'rejected'
    || ['reject-requeue', 'escalate', 'drop'].includes(r.verdict));
  const dropped = intents.filter((i) => i.status === 'dropped');
  const done = intents.filter((i) => i.status === 'done');
  const requeued = intents.filter((i) => num(i.rejectCount) > 0
    || (Array.isArray(i.history) && i.history.some((h) => h?.to === 'requeued')));
  const dropReasons = {};
  for (const i of dropped) {
    const reason = cleanText(i.statusReason, 160) || 'no reason recorded';
    dropReasons[reason] = (dropReasons[reason] ?? 0) + 1;
  }
  const rejectCodes = {};
  for (const r of rejectedReviews) {
    for (const code of Array.isArray(r.codes) ? r.codes : []) {
      const c = cleanText(code, 60);
      if (c) rejectCodes[c] = (rejectCodes[c] ?? 0) + 1;
    }
  }
  return {
    total: intents.length,
    active: intents.filter((i) => ACTIVE_STATUSES.includes(i.status)).length,
    attempted: attempted.length,
    accepted: done.length,
    acceptedReviews: acceptedReviews.length,
    rejected: rejectedReviews.length,
    requeued: requeued.length,
    dropped: dropped.length,
    done: done.length,
    dropReasons,
    rejectCodes,
    droppedIntents: dropped.slice(-20).map(publicIntent),
    rejectedReviews: rejectedReviews.slice(-20).map((r) => ({
      intentId: String(r.intentId ?? ''), at: r.at ?? null,
      verdict: cleanText(r.verdict ?? r.decision, 40) || null,
      codes: (Array.isArray(r.codes) ? r.codes : []).map((c) => cleanText(c, 60)).filter(Boolean).slice(0, 8),
      reason: r.reason ? cleanText(r.reason, 240) : null,
    })),
  };
}

/** Manager verdict tallies + recent verdicts (codes only, no prose). */
export function verdictStats(plan) {
  const p = ensurePlan(plan);
  const reviews = Array.isArray(p.reviews) ? p.reviews : [];
  const byVerdict = {};
  const byCode = {};
  for (const r of reviews) {
    const verdict = cleanText(r.verdict ?? r.decision, 40) || 'unknown';
    byVerdict[verdict] = (byVerdict[verdict] ?? 0) + 1;
    for (const code of Array.isArray(r.codes) ? r.codes : []) {
      const c = cleanText(code, 60);
      if (c) byCode[c] = (byCode[c] ?? 0) + 1;
    }
  }
  return {
    total: reviews.length,
    byVerdict,
    byCode,
    recent: reviews.slice(-12).reverse().map((r) => ({
      intentId: String(r.intentId ?? ''), at: r.at ?? null,
      verdict: cleanText(r.verdict ?? r.decision, 40) || null,
      codes: (Array.isArray(r.codes) ? r.codes : []).map((c) => cleanText(c, 60)).filter(Boolean).slice(0, 8),
    })),
  };
}

/** Stall ladder position + recent stall/recovery events (no detail prose). */
export function stallLadderStatus(plan) {
  const p = ensurePlan(plan);
  const s = ensureSupervisor(p);
  const stalls = Array.isArray(p.stall) ? p.stall : [];
  return {
    step: num(s.ladder.step),
    stallsSinceProgress: num(s.ladder.stallsSinceProgress),
    totalStalls: stalls.length,
    ladder: RECOVERY_LADDER.map((action, i) => ({
      action, step: i, current: i === num(s.ladder.step),
    })),
    recent: stalls.slice(-12).reverse().map((e) => ({
      at: e.at ?? null,
      kind: cleanText(e.kind, 40),
      recovery: cleanText(e.recovery, 60) || null,
      ladderStep: num(e.ladderStep),
      intentId: e.intentId ? String(e.intentId) : null,
      epoch: num(e.epoch),
    })),
  };
}

const CHECKLIST = [
  ['browse-first', 'Browse-first accounted (pages/flows or recorded waiver)', ['browse-first-unaccounted']],
  ['coverage', 'Coverage checklist complete', ['vacuous-scope', 'coverage-incomplete']],
  ['frontier', 'Frozen frontier epochs accounted', ['frozen-epochs-missing', 'frozen-epochs-unaccounted']],
  ['authz', 'Authorization matrix resolved', ['authz-open']],
  ['business-logic', 'Business-logic abuse cases accounted', ['business-logic-unaccounted']],
  ['leads', 'Extracted + board leads closed', ['extracted-leads-open', 'board-leads-open']],
  ['hypotheses', 'Hypotheses closed', ['hypotheses-open']],
  ['intents', 'No active planner intents', ['active-intents']],
  ['candidates', 'Evidence candidates blind-resolved or carried', ['candidates-unresolved']],
  ['widen-replan', 'Widen/replan produced no new work', ['widen-replan-not-run', 'widen-replan-new-work']],
  ['report', 'Hunt report written', ['report-not-written']],
];

/**
 * Completion-predicate checklist with code-owned labels. Unknown (no
 * predicate recorded yet) is shown as unknown, never as passed.
 */
export function completionChecklist(predicate = null) {
  if (!predicate || !Array.isArray(predicate.blockers)) {
    return {
      complete: false, known: false,
      items: CHECKLIST.map(([code, label]) => ({ code, label, ok: null, count: null, blockers: [] })),
      blockers: [],
    };
  }
  const byCode = new Map(predicate.blockers.map((b) => [b.code, b]));
  return {
    complete: predicate.complete === true,
    known: true,
    items: CHECKLIST.map(([code, label, codes]) => {
      const hits = codes.map((c) => byCode.get(c)).filter(Boolean);
      return {
        code, label,
        ok: hits.length === 0,
        count: hits.reduce((sum, b) => sum + num(b.count), 0),
        blockers: hits.map((b) => b.code),
      };
    }),
    blockers: predicate.blockers.map((b) => ({ code: cleanText(b.code, 60), count: num(b.count) })),
    checks: predicate.checks ? sanitizeLogValue(predicate.checks) : null,
  };
}

/**
 * Spend by role from usage rows [{ role, tokens, costUsd, calls }].
 * Every row lands in exactly one role; totals are the sum of roles.
 */
export function spendByRoleSummary(rows = []) {
  const roles = {};
  for (const role of SPEND_ROLES) roles[role] = { tokens: 0, costUsd: 0, calls: 0 };
  for (const row of Array.isArray(rows) ? rows : []) {
    const role = SPEND_ROLES.includes(row?.role) ? row.role : 'other';
    roles[role].tokens += Math.max(0, Math.round(num(row?.tokens)));
    roles[role].costUsd += Math.max(0, num(row?.costUsd));
    roles[role].calls += Math.max(0, Math.round(num(row?.calls)));
  }
  const total = SPEND_ROLES.reduce((acc, role) => ({
    tokens: acc.tokens + roles[role].tokens,
    costUsd: acc.costUsd + roles[role].costUsd,
    calls: acc.calls + roles[role].calls,
  }), { tokens: 0, costUsd: 0, calls: 0 });
  for (const role of SPEND_ROLES) {
    roles[role].costUsd = Math.round(roles[role].costUsd * 10000) / 10000;
    roles[role].sharePct = total.tokens > 0
      ? Math.round((roles[role].tokens / total.tokens) * 1000) / 10 : 0;
  }
  total.costUsd = Math.round(total.costUsd * 10000) / 10000;
  return { roles, total };
}

/** Budget pacing view: envelope reservations + per-hunt cap + role spend. */
export function budgetPacingStatus({ envelope = null, options = {}, spendByRole = null } = {}) {
  const finite = (v) => (v == null || v === Infinity || v === 'unlimited' ? null : Math.max(0, Math.round(num(v))));
  const reservations = {};
  for (const role of Object.keys(BUDGET_SHARES)) {
    reservations[role] = {
      sharePct: BUDGET_SHARES[role],
      remainingTokens: envelope ? finite(envelope.reservations?.[role]) : null,
      spentTokens: spendByRole?.roles?.[role === 'workers' ? 'workers' : role]?.tokens ?? 0,
    };
  }
  const cap = options?.budgetCapTokens ? Math.round(num(options.budgetCapTokens)) : null;
  const spent = spendByRole?.total?.tokens ?? 0;
  return {
    shares: { ...BUDGET_SHARES },
    envelopeTokens: envelope ? finite(envelope.envelope ?? envelope.remainingTokens) : null,
    remainingTokens: envelope ? finite(envelope.remainingTokens) : null,
    unlimited: envelope ? finite(envelope.remainingTokens) === null : null,
    low: envelope?.low === true,
    reservations,
    cap: cap ? {
      budgetCapTokens: cap,
      spentTokens: spent,
      remainingTokens: Math.max(0, cap - spent),
      exhausted: spent >= cap,
    } : null,
  };
}

/**
 * Governor status projection (Cycle 24): aggregate per-host state for
 * THIS hunt's hosts only. Input is the shared governor's owner-safe
 * status(); this projection re-sanitises (host strings capped, counts
 * numeric, no owner fields ever) so a caller cannot leak other
 * tenants through the status API even by passing raw state.
 */
export function governorStatusView(governor = null) {
  if (!governor || !Array.isArray(governor.hosts)) {
    return { known: false, hosts: [], totals: null, config: null };
  }
  const hosts = governor.hosts.slice(0, 40).map((h) => ({
    host: cleanText(h.host, 160),
    tokens: num(h.tokens),
    capacity: num(h.capacity),
    refillPerSec: num(h.refillPerSec),
    strikes: Math.max(0, Math.round(num(h.strikes))),
    epoch: Math.max(0, Math.round(num(h.epoch))),
    braked: h.braked === true,
    backoffUntil: typeof h.backoffUntil === 'string' ? h.backoffUntil.slice(0, 40) : null,
    backoffRemainingMs: Math.max(0, Math.round(num(h.backoffRemainingMs))),
    stats: {
      acquired: Math.max(0, Math.round(num(h.stats?.acquired))),
      deniedRate: Math.max(0, Math.round(num(h.stats?.deniedRate))),
      deniedBackoff: Math.max(0, Math.round(num(h.stats?.deniedBackoff))),
      deferrals: Math.max(0, Math.round(num(h.stats?.deferrals))),
      responses429: Math.max(0, Math.round(num(h.stats?.responses429))),
      responses403: Math.max(0, Math.round(num(h.stats?.responses403))),
      responses503: Math.max(0, Math.round(num(h.stats?.responses503))),
      queueWaitMs: Math.max(0, Math.round(num(h.stats?.queueWaitMs))),
      queueWaitMaxMs: Math.max(0, Math.round(num(h.stats?.queueWaitMaxMs))),
    },
  }));
  const totals = {
    hosts: hosts.length,
    braked: hosts.filter((h) => h.braked).length,
    deferrals: hosts.reduce((sum, h) => sum + h.stats.deferrals, 0),
    deniedRate: hosts.reduce((sum, h) => sum + h.stats.deniedRate, 0),
    deniedBackoff: hosts.reduce((sum, h) => sum + h.stats.deniedBackoff, 0),
    responses429: hosts.reduce((sum, h) => sum + h.stats.responses429, 0),
    responses503: hosts.reduce((sum, h) => sum + h.stats.responses503, 0),
    queueWaitMs: hosts.reduce((sum, h) => sum + h.stats.queueWaitMs, 0),
  };
  return {
    known: true, hosts, totals,
    config: governor.config ? sanitizeLogValue(governor.config) : null,
  };
}

/**
 * Context-cost projection (Cycle 24): last prompt section accounting
 * (code-counted ESTIMATES) beside provider actuals when recorded.
 * Numbers only — no prompt text ever rides the status API.
 */
export function contextCostView(contextCost = null) {
  if (!contextCost || typeof contextCost !== 'object') {
    return { known: false, label: 'estimate', sections: null };
  }
  const sections = {};
  for (const [name, section] of Object.entries(contextCost.sections ?? {}).slice(0, 12)) {
    sections[cleanText(name, 40)] = {
      chars: Math.max(0, Math.round(num(section?.chars))),
      estTokens: Math.max(0, Math.round(num(section?.estTokens))),
      count: Math.max(0, Math.round(num(section?.count))),
    };
  }
  return {
    known: true,
    label: 'estimate',
    estimator: cleanText(contextCost.estimator ?? 'chars/4', 20),
    sections,
    totalChars: Math.max(0, Math.round(num(contextCost.totalChars))),
    estTokens: Math.max(0, Math.round(num(contextCost.estTokens))),
    providerPromptTokens: contextCost.providerPromptTokens ?? null,
    providerCompletionTokens: contextCost.providerCompletionTokens ?? null,
    drift: contextCost.drift ?? null,
    promptCompletionRatio: contextCost.promptCompletionRatio ?? null,
    role: cleanText(contextCost.role ?? '', 20) || null,
    at: typeof contextCost.at === 'string' ? contextCost.at.slice(0, 40) : null,
    calls: Math.max(0, Math.round(num(contextCost.calls))),
  };
}

/**
 * Hunt-depth projection (Cycle 26): frontier coverage, authz matrix,
 * findings by verification class, report media and the hunt's report
 * path — the depth state the War Room panel surfaces beside the plan.
 * Pure sanitising projection over summaries the caller computed from
 * recorded state: counts numeric, strings redacted/capped, lists
 * bounded (frontier next <=8, authz next <=3). Unknown inputs stay
 * null (honest empty state), never fabricated zeros-as-fact: a null
 * section means "not recorded / unreadable", which the UI labels so.
 * Leak/suspected authz cells and candidate/legacy findings keep their
 * unverified labels — nothing here upgrades a claim.
 */
export function depthStatusView({ frontier = null, authz = null, findings = null, media = null, reportPath = null } = {}) {
  const count = (v) => Math.max(0, Math.round(num(v)));
  return {
    frontier: frontier ? {
      phase: frontier.phase ?? null,
      frozen: frontier.frozen === true,
      total: count(frontier.total),
      tested: count(frontier.tested),
      blocked: count(frontier.blocked),
      skipped: count(frontier.skipped),
      closedWithReason: count(frontier.closedWithReason),
      closedWithoutReason: count(frontier.closedWithoutReason),
      accounted: count(frontier.accounted),
      unresolved: count(frontier.unresolved),
      complete: frontier.complete === true,
      truncatedAssets: count(frontier.truncatedAssets),
      next: (Array.isArray(frontier.next) ? frontier.next : []).slice(0, 8).map((c) => ({
        assetKey: cleanText(c.assetKey ?? c.key, 160),
        riskFamily: cleanText(c.riskFamily, 60),
        actor: cleanText(c.actor, 30),
        status: cleanText(c.status, 30),
      })),
    } : null,
    authz: authz ? {
      resources: count(authz.resources),
      cells: count(authz.cells),
      unknown: count(authz.unknown),
      allowed: count(authz.allowed),
      denied: count(authz.denied),
      leak: count(authz.leak),
      suspected: count(authz.suspected),
      stale: count(authz.stale),
      closed: count(authz.closed),
      next: (Array.isArray(authz.next) ? authz.next : []).slice(0, 3).map((n) => ({
        method: cleanText(n.method, 12),
        host: cleanText(n.host, 160),
        pathTemplate: cleanText(n.pathTemplate, 200),
        actor: cleanText(n.actor, 30),
        state: cleanText(n.state, 30),
        stale: n.stale === true,
      })),
    } : null,
    findings: findings ? {
      total: count(findings.total),
      observations: count(findings.observations),
      uniqueFindings: count(findings.uniqueFindings),
      verificationClasses: {
        evidenceVerified: count(findings.verificationClasses?.evidenceVerified),
        evidenceCandidate: count(findings.verificationClasses?.evidenceCandidate),
        legacyVerified: count(findings.verificationClasses?.legacyVerified),
        suspected: count(findings.verificationClasses?.suspected),
      },
    } : null,
    media: media ? {
      recordings: count(media.recordings),
      bytes: count(media.bytes),
      bound: count(media.bound),
      failed: count(media.failed),
      maxRecordings: count(media.maxRecordings),
      maxBytes: count(media.maxBytes),
    } : null,
    // Owner's own newest report for this hunt (language status itself
    // is read via the report-language endpoint; registering/polling it
    // from the 8s status refresh would mutate state on a read).
    reportPath: reportPath ? cleanText(reportPath, 300) : null,
  };
}

/**
 * The full supervisor/plan status for one hunt (API + War Room panel).
 * Pure over recorded state; the caller supplies predicate/envelope/
 * spend/jobs from the stores. No model text is consulted.
 */
export function supervisorStatus({
  plan, predicate = null, envelope = null, options = {}, browseFirst = null, logic = null,
  spendByRole = null, jobs = [], running = false, runningUnknown = false, outcome = null,
  control = null, now = Date.now(), governor = null, contextCost = null, depth = null,
} = {}) {
  const p = ensurePlan(plan ?? {});
  const sup = ensureSupervisor(p);
  const summary = planSummary(p);
  const intents = Object.values(p.intents);
  const queue = intents
    .filter((i) => i.status === 'queued')
    .sort((a, b) => num(b.priorityScore) - num(a.priorityScore)
      || String(a.createdAt).localeCompare(String(b.createdAt)))
    .slice(0, 30)
    .map(publicIntent);
  const active = intents
    .filter((i) => ['assigned', 'running', 'review'].includes(i.status))
    .slice(0, 30)
    .map(publicIntent);
  const pool = poolSummary(p, { now });
  const spend = spendByRole?.roles ? spendByRole : spendByRoleSummary(spendByRole ?? []);
  const resolvedOutcome = outcome ?? sup.outcome ?? null;
  const status = {
    version: 1,
    epoch: num(sup.epoch ?? p.epoch),
    tick: num(sup.tick),
    outcome: resolvedOutcome,
    running: running === true,
    // True when the job store could not be read: running is unknown,
    // not idle — the UI must not claim the hunt stopped (Cycle P).
    runningUnknown: runningUnknown === true && running !== true,
    control: control ?? sup.control ?? null,
    options: {
      budgetCapTokens: options?.budgetCapTokens ?? sup.options?.budgetCapTokens ?? null,
      workerCap: options?.workerCap ?? sup.options?.workerCap ?? null,
      workerCapHard: POOL_CAPS.maxWorkers,
    },
    plan: summary,
    queue,
    queueCount: intents.filter((i) => i.status === 'queued').length,
    active,
    intents: intentStats(p),
    verdicts: verdictStats(p),
    workers: {
      ...pool,
      // Worker rows carry spawnReason prose; strip it for the API.
      workers: pool.workers.map(({ spawnReason, ...w }) => w),
    },
    stallLadder: stallLadderStatus(p),
    budget: budgetPacingStatus({ envelope: envelope ?? sup.lastEnvelope ?? null, options: { ...sup.options, ...options }, spendByRole: spend }),
    spendByRole: spend,
    browseFirst: browseSummary(browseFirst),
    businessLogic: logicSummary(logic ? { logic } : null),
    completion: completionChecklist(predicate ?? sup.lastPredicate ?? null),
    replan: replanSummary(p),
    progress: sup.progress ?? null,
    pausedIntentId: sup.budget?.pausedIntentId ?? null,
    gateIntentIds: [...(sup.gateIntentIds ?? [])],
    awaitingAbsorb: sup.awaitingAbsorb === true,
    lastAction: sup.lastAction ?? null,
    lastTickAt: sup.lastTick ?? null,
    jobs: (Array.isArray(jobs) ? jobs : []).slice(0, 20).map((j) => ({
      id: String(j.id ?? j._id ?? ''),
      kind: cleanText(j.kind, 30) || null,
      status: cleanText(j.status, 30) || null,
      intentId: j.intentId ?? j.payload?.intentId ?? null,
    })),
    supervisor: supervisorSummary(p),
    governor: governorStatusView(governor ?? sup.governorStatus ?? null),
    contextCost: contextCostView(contextCost ?? sup.contextCost ?? null),
    depth: depthStatusView(depth ?? {}),
  };
  status.chat = chatStatusFromSupervisor(status);
  return status;
}

/**
 * Chat/avatar status derived ONLY from supervisor state (enums/counts).
 * Model text is never an input, so a model claiming "done/working"
 * cannot spoof the status line.
 */
export function chatStatusFromSupervisor(status = {}) {
  const outcome = status.outcome ?? null;
  const controlState = status.control?.state ?? null;
  const workersActive = num(status.workers?.active);
  const queueCount = num(status.queueCount);
  const base = {
    outcome,
    workersActive,
    queueCount,
    epoch: num(status.epoch),
    tick: num(status.tick),
    completionKnown: status.completion?.known === true,
    completionComplete: status.completion?.complete === true,
    blockers: (status.completion?.blockers ?? []).map((b) => b.code),
  };
  const make = (state, label, action) => ({ state, label, action, supervisor: base });
  if (controlState === 'paused-by-user') return make('thinking', 'Hunt paused by you — resume when ready', 'supervisor');
  if (outcome === 'completed' || base.completionComplete) return make('thinking', 'Hunt complete — completion predicate passed', 'supervisor');
  if (outcome === 'paused-budget' || status.budget?.low || status.budget?.cap?.exhausted) {
    return make('thinking', 'Hunt paused — budget envelope low', 'supervisor');
  }
  if (outcome === 'paused-gate') return make('thinking', 'Hunt paused — waiting on a gate', 'supervisor');
  if (outcome === 'scope-exhausted') return make('thinking', 'Hunt ended — scope exhausted', 'supervisor');
  if (outcome === 'stopped') return make('thinking', 'Hunt stopped', 'supervisor');
  if (status.browseFirst?.required && !status.browseFirst?.accounted && status.running) {
    return make('scanning', `Browse-first: exploring ${status.browseFirst.unaccountedHosts?.length ?? 0} host(s) like a real user before attacking`, 'supervisor');
  }
  if (workersActive > 0) {
    return make('scanning', `Supervisor: ${workersActive} worker${workersActive === 1 ? '' : 's'} running · ${queueCount} queued`, 'supervisor');
  }
  if (status.awaitingAbsorb) return make('thinking', 'Manager reviewing worker results', 'supervisor');
  if (queueCount > 0) return make('thinking', `Supervisor planning · ${queueCount} intent${queueCount === 1 ? '' : 's'} queued`, 'supervisor');
  if (status.running) return make('thinking', 'Supervisor planning the next intents', 'supervisor');
  return make('thinking', 'Supervisor idle', 'supervisor');
}

/**
 * Lifecycle log entries for one supervisor tick (Cycle 12 kinds).
 * Counts/ids/codes only — titles/reasons stay out of the log lines.
 */
export function tickLogEvents({
  epoch = 0, tick = 0, phase = 0, generated = [], assigned = [],
  reconcileActions = [], poolActions = [], stall = null, recovery = null,
  budgetPause = null, epochChanged = false, outcome = null,
} = {}) {
  const events = [];
  const base = { epoch: num(epoch), tick: num(tick), phase: num(phase) };
  if (epochChanged) events.push({ kind: 'plan-epoch', ...base, outcome: outcome ?? null });
  // One batched line per tick: a widen epoch can create dozens of intents
  // at once, and per-intent lines would flood the log/read window.
  const created = Array.isArray(generated) ? generated : [];
  if (created.length) {
    events.push({
      kind: 'intent-created', ...base, count: created.length,
      intents: created.slice(0, 60).map((intent) => ({
        intentId: String(intent.id ?? ''),
        intentKind: cleanText(intent.kind, 40) || null,
        createdBy: cleanText(intent.createdBy, 60) || null,
      })),
    });
  }
  // Assigned/spawned also batch per tick (<= hard pool cap per tick, but
  // dozens over a hunt): one line each kind, ids preserved inside.
  const assignments = Array.isArray(assigned) ? assigned : [];
  if (assignments.length) {
    events.push({
      kind: 'intent-assigned', ...base, count: assignments.length,
      assignments: assignments.slice(0, 12).map((a) => ({
        intentId: String(a.intent?.id ?? a.intentId ?? ''),
        intentKind: cleanText(a.intent?.kind ?? a.kind, 40) || null,
        workerJobId: a.jobId ? String(a.jobId) : null,
        family: cleanText(a.descriptor?.family ?? a.family, 60) || null,
        generation: num(a.descriptor?.generation ?? a.generation) || null,
      })),
    });
    events.push({
      kind: 'worker-spawned', ...base, count: assignments.length,
      workers: assignments.slice(0, 12).map((a) => ({
        intentId: String(a.intent?.id ?? a.intentId ?? ''),
        workerJobId: a.jobId ? String(a.jobId) : null,
        family: cleanText(a.descriptor?.family ?? a.family, 60) || null,
        lane: cleanText(a.descriptor?.lane ?? a.lane, 30) || null,
        generation: num(a.descriptor?.generation ?? a.generation) || null,
        tokenSlice: num(a.descriptor?.tokenSlice ?? a.tokenSlice) || null,
      })),
    });
  }
  for (const action of Array.isArray(reconcileActions) ? reconcileActions : []) {
    const name = String(action?.action ?? '');
    if (/requeue/.test(name)) {
      events.push({ kind: 'intent-requeued', ...base, intentId: String(action.intentId ?? ''), action: cleanText(name, 60) });
    } else if (/drop|exhausted|carried/.test(name)) {
      events.push({ kind: 'intent-dropped', ...base, intentId: String(action.intentId ?? ''), action: cleanText(name, 60) });
    }
  }
  for (const action of Array.isArray(poolActions) ? poolActions : []) {
    if (action?.action === 'retired') {
      events.push({
        kind: 'worker-retired', ...base,
        intentId: String(action.intentId ?? ''), workerId: String(action.workerId ?? ''),
        retireReason: cleanText(action.reason, 60) || null,
      });
    }
  }
  if (stall) {
    events.push({
      kind: 'stall-recovery', ...base,
      stallKind: cleanText(stall.kind ?? stall, 40),
      recovery: cleanText(recovery ?? stall.recovery, 60) || null,
      ladderStep: num(stall.ladderStep),
      intentId: stall.intentId ? String(stall.intentId) : null,
    });
  }
  if (budgetPause) {
    events.push({
      kind: 'budget-pause', ...base,
      pausedIntentId: budgetPause.pausedIntentId ? String(budgetPause.pausedIntentId) : null,
      reasonCode: cleanText(budgetPause.reasonCode ?? 'envelope-low', 60),
    });
  }
  return events;
}

/**
 * Report appendix: intents attempted/accepted/rejected/dropped with
 * reasons, spend by role, and the final completion predicate. All
 * values come from recorded state; prose is sanitised + capped and
 * markdown-escaped so target/model text cannot break out of the table.
 */
export function reportAppendix({ plan, predicate = null, spendByRole = null, outcome = null, browseFirst = null, logic = null, governor = null, contextCost = null } = {}) {
  const p = ensurePlan(plan ?? {});
  const stats = intentStats(p);
  const spend = spendByRole?.roles ? spendByRole : spendByRoleSummary(spendByRole ?? []);
  const checklist = completionChecklist(predicate ?? ensureSupervisor(p).lastPredicate ?? null);
  const lines = [
    '## Supervisor appendix (planner / manager / workers)',
    '',
    `Outcome: **${mdCell(outcome ?? ensureSupervisor(p).outcome ?? 'not recorded', 60)}** · epoch ${num(p.epoch)} · intents ${stats.total} total · ${stats.attempted} attempted · ${stats.accepted} accepted/done · ${stats.rejected} rejected review(s) · ${stats.requeued} requeued · ${stats.dropped} dropped · ${stats.active} still active.`,
    '',
    '### Spend by role',
    '',
    '| Role | Tokens | Share | Calls | Cost (USD) |',
    '| --- | ---: | ---: | ---: | ---: |',
    ...SPEND_ROLES.map((role) => {
      const r = spend.roles[role];
      return `| ${role} | ${r.tokens} | ${r.sharePct}% | ${r.calls} | ${r.costUsd.toFixed(4)} |`;
    }),
    `| **total** | **${spend.total.tokens}** | **100%** | **${spend.total.calls}** | **${spend.total.costUsd.toFixed(4)}** |`,
    '',
    '### Completion predicate (final)',
    '',
    checklist.known
      ? checklist.items.map((item) => `- ${item.ok ? '✅' : '⛔'} ${item.label}${item.ok ? '' : ` — blocked by ${item.blockers.join(', ')}${item.count ? ` (${item.count})` : ''}`}`).join('\n')
      : '- Predicate not recorded for this hunt (no supervisor tick completed).',
    `Predicate complete: **${checklist.complete ? 'yes' : 'no'}**.`,
  ];
  // Browse-first appendix (Cycle 19): code-generated from recorded
  // pages/flows/blocked/waiver — model prose cannot spoof it.
  const browse = browseSummary(browseFirst);
  if (browse.required || browse.legacy) {
    lines.push('', '### Browse-first (real-user exploration before attacking)', '');
    if (browse.legacy) {
      lines.push('- Grandfathered legacy hunt (started before browse-first existed); no browse accounting recorded.');
    } else {
      lines.push(`- Status: **${mdCell(browse.status, 40)}** · ${browse.accountedHosts}/${browse.totalHosts} host(s) accounted · ${browse.toolPages} tool-derived page pattern(s) · ${browse.toolFlows} tool-backed flow(s) · ${browse.blockedCount} blocked record(s) · ${browse.waivedHosts} waived host(s).`);
      for (const h of browse.hosts) {
        lines.push(`- ${mdCell(h.asset, 160)} — ${mdCell(h.status, 40)} · pages ${h.toolPages} tool / ${h.claimedPages} claimed · flows ${h.flowKinds.length ? h.flowKinds.map((k) => mdCell(k, 40)).join(', ') : 'none recorded'}${h.blocked.length ? ` · blocked: ${h.blocked.map((b) => mdCell(b.reason, 40)).join(', ')}` : ''}${h.waiver ? ` · waived (${mdCell(h.waiver.basis, 40)}): ${mdCell(h.waiver.reason, 240)}` : ''}`);
      }
    }
  }
  const logicAppendix = logicReportAppendix(logic ? { logic } : null);
  if (logicAppendix) lines.push('', logicAppendix);
  // Governor appendix (Cycle 24): code-generated from aggregate
  // per-host state for this hunt's hosts + recorded deferrals. No
  // other tenant's activity, no model prose.
  const gov = governorStatusView(governor ?? ensureSupervisor(p).governorStatus ?? null);
  const govRecord = ensureSupervisor(p).governor ?? null;
  if (gov.known || govRecord) {
    lines.push('', '### Noise governor (per-host rate brake)', '');
    if (gov.known) {
      lines.push(`- Hosts tracked for this hunt: ${gov.totals.hosts} · braked now: ${gov.totals.braked} · deferrals: ${gov.totals.deferrals} · rate denials: ${gov.totals.deniedRate} · backoff denials: ${gov.totals.deniedBackoff} · 429s: ${gov.totals.responses429} · 503s: ${gov.totals.responses503} · queue wait total: ${gov.totals.queueWaitMs}ms.`);
      for (const h of gov.hosts.filter((x) => x.strikes > 0 || x.stats.deferrals > 0 || x.braked).slice(0, 12)) {
        lines.push(`- ${mdCell(h.host, 160)} — tokens ${h.tokens}/${h.capacity} · strikes ${h.strikes} · epoch ${h.epoch}${h.braked ? ` · backoff until ${mdCell(h.backoffUntil, 40)}` : ''} · deferrals ${h.stats.deferrals} · 429 ${h.stats.responses429} · 503 ${h.stats.responses503}.`);
      }
    }
    if (govRecord) {
      lines.push(`- Supervisor deferrals recorded this hunt: ${Math.max(0, Math.round(num(govRecord.deferrals)))} intent deferral(s) across ${Math.max(0, Math.round(num(govRecord.ticks)))} tick(s) with a braked host (deferred work resumes via runAfter; other hosts proceed).`);
    }
  }
  // Context-cost appendix (Cycle 24): estimates labelled, provider
  // actuals beside them — never conflated.
  const ctxCost = contextCostView(contextCost ?? ensureSupervisor(p).contextCost ?? null);
  if (ctxCost.known) {
    lines.push('', '### Context cost (prompt sections, last measured call)', '');
    lines.push(`- Estimate (${mdCell(ctxCost.estimator, 20)}): ${ctxCost.estTokens} prompt tokens across ${ctxCost.totalChars} chars${ctxCost.providerPromptTokens != null ? ` · provider actual: ${ctxCost.providerPromptTokens} prompt / ${ctxCost.providerCompletionTokens ?? 0} completion tokens (drift x${ctxCost.drift ?? '?'}, prompt:completion ${ctxCost.promptCompletionRatio ?? '?'}x)` : ' · provider actual not recorded for that call'}.`);
    const sectionLine = Object.entries(ctxCost.sections ?? {})
      .filter(([, v]) => v.chars > 0)
      .sort((a, b) => b[1].estTokens - a[1].estTokens)
      .map(([k, v]) => `${mdCell(k, 40)} ~${v.estTokens}`)
      .join(' · ');
    if (sectionLine) lines.push(`- Sections (est. tokens): ${sectionLine}.`);
  }
  if (stats.droppedIntents.length) {
    lines.push('', '### Dropped intents (with reasons)', '');
    for (const intent of stats.droppedIntents) {
      lines.push(`- ${mdCell(intent.kind, 40)} \`${mdCell(intent.id, 80)}\` — ${mdCell(intent.statusReason ?? 'no reason recorded', 240)}`);
    }
  }
  if (stats.rejectedReviews.length) {
    lines.push('', '### Rejected reviews (with reasons)', '');
    for (const review of stats.rejectedReviews) {
      lines.push(`- \`${mdCell(review.intentId, 80)}\` — ${mdCell(review.verdict ?? 'rejected', 40)}${review.codes.length ? ` (${review.codes.map((c) => mdCell(c, 60)).join(', ')})` : ''}${review.reason ? `: ${mdCell(review.reason, 240)}` : ''}`);
    }
  }
  const verdicts = verdictStats(p);
  if (verdicts.total) {
    lines.push('', `Manager verdicts: ${Object.entries(verdicts.byVerdict).map(([v, n]) => `${mdCell(v, 40)} ${n}`).join(' · ')}.`);
  }
  return lines.join('\n');
}
