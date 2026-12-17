/**
 * Hunt controls + supervisor status reads (Cycle 12).
 *
 * Pause / resume / stop and per-hunt options (budget cap, worker cap)
 * for the hunt's OWNER only: every entry point resolves the chat under
 * the caller's userId first, so another user's hunt is a 404, never a
 * control surface. State lives in the plan's supervisor record (graph
 * lock) plus a flag on the turn job, so a running hunt observes a
 * pause at its next loop/tick boundary and checkpoints instead of
 * dying; in-flight workers drain deterministically before new
 * spend and are manager-reviewed, no new assignments while paused. Resume is a conditional
 * paused -> queued update, so a double-tap (or pause/resume race)
 * resumes exactly once. Stop reuses cancelHunt (cards detach, jobs
 * cancel) and records the honest `stopped` outcome.
 */
import { Job } from '../db/models/ops.js';
import { getChatRecord } from './chats.js';
import { loadGraph, withHuntGraph, frontierStatus } from './huntGraph.js';
import { ensureSupervisor } from './huntSupervisor.js';
import { supervisorStatus } from './huntObservability.js';
import { normalizeHuntOptions } from './huntEntry.js';
import { spendByRoleForChat, assertWithinBudget } from './metering.js';
import { chatBusy, listJobs } from './jobs.js';
import { appendHuntLog } from './huntLog.js';
import { publishUserEvent } from './userEvents.js';
import { governorStatusForHosts } from './tools.js';
import { availableActionsFor } from './huntActions.js';
import { authzSummary } from './authzMatrix.js';
import { listFindings, countFindings } from './verification.js';
import { mediaStorageStatus } from './huntMedia.js';
import { findChatReport } from './reportLanguage.js';

async function latestTurnJob(userId, chatId) {
  return Job.findOne({ userId, chatId, kind: 'turn' }).sort({ createdAt: -1 }).lean().catch(() => null);
}

/** Full supervisor/plan status for one of the caller's hunts. */
export async function getSupervisorStatus(userId, chatId) {
  await getChatRecord(userId, chatId); // 404 for someone else's hunt
  const [graph, spendByRole, busyState, jobs, latest] = await Promise.all([
    loadGraph(userId, chatId).catch(() => null),
    spendByRoleForChat(userId, chatId).catch(() => null),
    chatBusy(userId, chatId).then((v) => ({ busy: v, unknown: false }), () => ({ busy: false, unknown: true })),
    listJobs(userId, { chatId }).catch(() => ({ items: [] })),
    latestTurnJob(userId, chatId),
  ]);
  const plan = graph?.plan ?? {};
  const sup = ensureSupervisor(plan);
  const options = {
    budgetCapTokens: sup.options?.budgetCapTokens ?? latest?.payload?.huntOptions?.budgetCapTokens ?? null,
    workerCap: sup.options?.workerCap ?? latest?.payload?.huntOptions?.workerCap ?? null,
  };
  // Cycle 24: governor state for THIS hunt's hosts only (graph assets
  // + recorded deferral hosts). The shared governor is aggregate per
  // host; the owner sees wait/backoff for their own hunt's hosts,
  // never another user's activity or identity.
  const huntHosts = [...new Set([
    ...Object.values(graph?.assets ?? {}).map((a) => String(a.key ?? '').replace(/^(host|endpoint):/, '').split('/')[0]),
    ...(sup.governor?.hosts ?? []),
  ].filter(Boolean))].slice(0, 40);
  let governor = null;
  try { governor = governorStatusForHosts(huntHosts, { owner: userId }); } catch { governor = sup.governorStatus ?? null; }
  // Cycle 25: code-derived availableActions + recovery state. Fail-soft:
  // a corrupt graph (loadGraph caught above) must still surface recovery.
  const actionsState = await availableActionsFor(userId, chatId, {
    graph, running: busyState.busy, runningUnknown: busyState.unknown, outcome: sup.outcome ?? null,
  }).catch(() => ({ availableActions: [], recovery: { quarantined: 0, items: [] } }));
  // Cycle 26 hunt-depth surfacing: frontier/authz from the loaded
  // graph, findings classes + media from their stores, report path
  // read-only. Every section fail-softs to null (honest unknown in
  // the UI) — a corrupt store must not break the whole status, and
  // recovery above still surfaces it. Latest frozen phase wins so
  // the denominator matches the completion predicate's epoch.
  const phases = Object.keys(graph?.phases ?? {}).map(Number).filter(Number.isFinite);
  const depth = {
    frontier: graph ? (() => { try { return frontierStatus(graph, { phase: phases.length ? Math.max(...phases) : null, nextLimit: 8 }); } catch { return null; } })() : null,
    authz: graph ? (() => { try { const { actors, ...counts } = authzSummary(graph); return counts; } catch { return null; } })() : null,
    findings: await listFindings(userId, chatId).then(countFindings).catch(() => null),
    media: await mediaStorageStatus(userId, chatId).catch(() => null),
    reportPath: await findChatReport(userId, chatId).catch(() => null),
  };
  return {
    availableActions: actionsState.availableActions,
    recovery: actionsState.recovery,
    chatId,
    nonStop: Boolean(latest?.payload?.nonStop),
    entrySource: latest?.payload?.entrySource ?? null,
    ...supervisorStatus({
      plan, browseFirst: graph?.browseFirst ?? null,
      logic: graph?.logic ?? null,
      options,
      spendByRole,
      running: busyState.busy,
      runningUnknown: busyState.unknown,
      jobs: jobs.items ?? jobs ?? [],
      outcome: sup.outcome ?? (latest?.payload?.pausedByUser ? null : null),
      governor,
      contextCost: sup.contextCost ?? null,
      depth,
    }),
  };
}

async function setControl(userId, chatId, control, { options = null, outcome = undefined } = {}) {
  return withHuntGraph(userId, chatId, (graph) => {
    const sup = ensureSupervisor(graph.plan);
    if (control) sup.control = { ...sup.control, ...control };
    if (options) sup.options = { ...sup.options, ...options };
    if (outcome !== undefined) sup.outcome = outcome;
    return { control: sup.control, options: sup.options, outcome: sup.outcome };
  });
}

/**
 * Pause the hunt (Cycle 16 deterministic drain). Stop wins: a stopped
 * hunt cannot be paused back to life. The LATEST active turn is
 * flagged (never an arbitrary match), and every in-flight sub-agent
 * is flagged so workers drain before new LLM/tool spend instead of
 * burning their slice after the pause. An idle hunt just records the
 * control state (nothing fake-pauses).
 */
export async function pauseHunt(userId, chatId) {
  await getChatRecord(userId, chatId);
  const at = new Date().toISOString();
  const state = await withHuntGraph(userId, chatId, (graph) => {
    const sup = ensureSupervisor(graph.plan);
    if (sup.control?.state === 'stopped') {
      return { stopped: true, control: sup.control, options: sup.options, outcome: sup.outcome };
    }
    sup.control = { state: 'paused-by-user', at, by: 'user' };
    return { stopped: false, control: sup.control, options: sup.options, outcome: sup.outcome };
  });
  if (state.stopped) {
    return { ok: true, action: 'pause', paused: false, reason: 'stopped', activeTurn: false, workersFlagged: 0, ...state, status: await getSupervisorStatus(userId, chatId) };
  }
  const active = await Job.findOne(
    { userId, chatId, kind: 'turn', status: { $in: ['queued', 'running', 'waiting'] } },
  ).sort({ createdAt: -1, _id: -1 }).lean().catch(() => null);
  let activeTurn = false;
  if (active) {
    const updated = await Job.updateOne(
      { _id: active._id, status: { $in: ['queued', 'running', 'waiting'] }, cancelRequested: { $ne: true } },
      { $set: { 'payload.pausedByUser': { at } } },
    ).catch(() => ({ modifiedCount: 0 }));
    activeTurn = updated.modifiedCount > 0;
  }
  const workers = await Job.updateMany(
    { userId, chatId, kind: 'subagent', status: { $in: ['queued', 'running', 'waiting'] } },
    { $set: { 'payload.pausedByUser': { at } } },
  ).catch(() => ({ modifiedCount: 0 }));
  await appendHuntLog(userId, chatId, {
    kind: 'hunt-control', action: 'pause', activeTurn, workersFlagged: workers.modifiedCount ?? 0,
  }).catch(() => {});
  await publishUserEvent(userId, 'chat_status', { chatId, running: activeTurn }).catch(() => {});
  return { ok: true, action: 'pause', paused: true, activeTurn, workersFlagged: workers.modifiedCount ?? 0, ...state, status: await getSupervisorStatus(userId, chatId) };
}

/**
 * Resume exactly once (Cycle 16). Deterministic latest paused turn;
 * stop wins; gate pauses are owned by the gate decision, never by
 * generic resume; balance AND per-hunt budget cap are enforced before
 * anything is cleared, so resume cannot loop pause->resume->pause on
 * an exhausted cap. Double resume: the second call finds no paused
 * job and changes nothing.
 */
export async function resumeHunt(userId, chatId) {
  await getChatRecord(userId, chatId);
  const at = new Date().toISOString();
  const graph = await loadGraph(userId, chatId).catch(() => null);
  const sup = graph?.plan ? ensureSupervisor(graph.plan) : null;
  if (sup?.control?.state === 'stopped') {
    return { ok: true, action: 'resume', resumed: false, reason: 'stopped', control: sup.control, options: sup.options, outcome: sup.outcome, status: await getSupervisorStatus(userId, chatId) };
  }
  const pausedJob = await Job.findOne({ userId, chatId, kind: 'turn', status: 'paused' })
    .sort({ createdAt: -1, _id: -1 }).lean().catch(() => null);
  if (!pausedJob) {
    // Idle hunt paused by control only: resume clears the control
    // state (nothing to requeue), double resume is a no-op.
    const state = sup?.control?.state === 'paused-by-user'
      ? await setControl(userId, chatId, { state: null, at, by: 'user' })
      : { control: sup?.control ?? { state: null }, options: sup?.options ?? {}, outcome: sup?.outcome ?? null };
    return { ok: true, action: 'resume', resumed: false, reason: 'not-paused', ...state, status: await getSupervisorStatus(userId, chatId) };
  }
  const checkpoint = pausedJob.payload?.checkpoint ?? {};
  const gateOutcome = checkpoint.supervisor?.outcome === 'paused-gate'
    || checkpoint.outcome === 'paused-gate'
    || sup?.outcome === 'paused-gate';
  // A stale paused-gate outcome must not wedge a hunt whose gate was
  // already decided: either the decision is stored awaiting inbox
  // consumption (answered while user/balance-paused), or it was
  // consumed and the turn then checkpointed as paused-by-user with
  // no card still pending for this job. A genuinely undecided gate
  // (pending card for this job, no stored decision, no user pause
  // superseding it) still blocks generic resume — the card owns it.
  let gatePaused = gateOutcome && !pausedJob.payload?.approvalDecision;
  if (gatePaused) {
    const userPaused = Boolean(pausedJob.payload?.pausedByUser)
      || checkpoint.supervisor?.controlState === 'paused-by-user'
      || sup?.control?.state === 'paused-by-user';
    if (userPaused) {
      const { userData } = await import('../storage/userData.js');
      const pendingForJob = await userData(userId).approvals
        .find((a) => a.status === 'pending' && a.jobId === String(pausedJob._id))
        .catch(() => []);
      if (!pendingForJob.length) gatePaused = false;
    }
  }
  if (gatePaused) {
    return { ok: true, action: 'resume', resumed: false, reason: 'gate', control: sup?.control ?? null, options: sup?.options ?? {}, outcome: sup?.outcome ?? null, status: await getSupervisorStatus(userId, chatId) };
  }
  let budgetOk = true;
  try { await assertWithinBudget(userId); } catch { budgetOk = false; }
  if (!budgetOk) {
    return { ok: true, action: 'resume', resumed: false, reason: 'balance', control: sup?.control ?? null, options: sup?.options ?? {}, outcome: sup?.outcome ?? null, status: await getSupervisorStatus(userId, chatId) };
  }
  const cap = sup?.options?.budgetCapTokens ?? pausedJob.payload?.huntOptions?.budgetCapTokens ?? null;
  if (cap != null) {
    const spend = await spendByRoleForChat(userId, chatId).catch(() => null);
    const spent = spend?.total?.tokens ?? 0;
    // One minimum worker slice must fit, else the tick re-pauses at
    // once (resume loop). Raise the cap / top up, then resume.
    if (spent + 12000 > cap) {
      return { ok: true, action: 'resume', resumed: false, reason: 'budget-cap', spentTokens: spent, budgetCapTokens: cap, control: sup?.control ?? null, options: sup?.options ?? {}, outcome: sup?.outcome ?? null, status: await getSupervisorStatus(userId, chatId) };
    }
  }
  const resumed = await Job.updateOne(
    { _id: pausedJob._id, status: 'paused', cancelRequested: { $ne: true } },
    {
      $set: {
        status: 'queued', pauseRequested: false, cancelRequested: false,
        runAfter: new Date(), leaseOwner: null, leaseUntil: null,
      },
      $unset: { 'payload.pausedByUser': '' },
    },
  ).catch(() => ({ modifiedCount: 0 }));
  if (resumed.modifiedCount === 0) {
    return { ok: true, action: 'resume', resumed: false, reason: 'race', control: sup?.control ?? null, options: sup?.options ?? {}, outcome: sup?.outcome ?? null, status: await getSupervisorStatus(userId, chatId) };
  }
  // Clear worker drain flags so fresh generations are not born paused.
  await Job.updateMany(
    { userId, chatId, kind: 'subagent', status: { $in: ['queued', 'running', 'waiting'] } },
    { $unset: { 'payload.pausedByUser': '' } },
  ).catch(() => null);
  const state = await withHuntGraph(userId, chatId, (g) => {
    const s2 = ensureSupervisor(g.plan);
    // Stop landing during resume still wins.
    if (s2.control?.state !== 'stopped') s2.control = { state: null, at, by: 'user' };
    return { control: s2.control, options: s2.options, outcome: s2.outcome };
  });
  await appendHuntLog(userId, chatId, {
    kind: 'hunt-control', action: 'resume', resumed: true,
  }).catch(() => {});
  const { kickInlineWorker } = await import('./agent.js');
  kickInlineWorker();
  await publishUserEvent(userId, 'chat_status', { chatId, running: true }).catch(() => {});
  return { ok: true, action: 'resume', resumed: true, ...state, status: await getSupervisorStatus(userId, chatId) };
}

/** Stop the hunt: stopped control recorded first (stop wins races). */
export async function stopHunt(userId, chatId) {
  await getChatRecord(userId, chatId);
  const at = new Date().toISOString();
  const markStopped = () => setControl(userId, chatId, { state: 'stopped', at, by: 'user' }, { outcome: 'stopped' });
  await markStopped();
  const { cancelHunt } = await import('./agent.js');
  await cancelHunt(userId, chatId);
  const state = await markStopped();
  await appendHuntLog(userId, chatId, { kind: 'hunt-control', action: 'stop' }).catch(() => {});
  return { ok: true, action: 'stop', stopped: true, ...state, status: await getSupervisorStatus(userId, chatId) };
}

/**
 * Update per-hunt options (budget cap / worker cap) within hard caps.
 * Applies to the running hunt from its next supervisor tick (the tick
 * reads options from the graph) and to the latest turn job payload.
 */
export async function updateHuntOptions(userId, chatId, input = {}) {
  await getChatRecord(userId, chatId);
  const options = normalizeHuntOptions(input);
  // Explicit null clears a cap.
  const patch = { ...options };
  if (input?.budgetCapTokens === null) patch.budgetCapTokens = null;
  if (input?.workerCap === null) patch.workerCap = null;
  const state = await setControl(userId, chatId, null, { options: patch });
  const latest = await latestTurnJob(userId, chatId);
  if (latest) {
    await Job.updateOne(
      { _id: latest._id },
      { $set: { 'payload.huntOptions': state.options } },
    ).catch(() => null);
  }
  await appendHuntLog(userId, chatId, {
    kind: 'hunt-options',
    budgetCapTokens: state.options.budgetCapTokens ?? null,
    workerCap: state.options.workerCap ?? null,
  }).catch(() => {});
  return { ok: true, options: state.options, status: await getSupervisorStatus(userId, chatId) };
}
