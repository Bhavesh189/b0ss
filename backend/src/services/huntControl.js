/**
 * Hunt controls + supervisor status reads (Cycle 12).
 *
 * Pause / resume / stop and per-hunt options (budget cap, worker cap)
 * for the hunt's OWNER only: every entry point resolves the chat under
 * the caller's userId first, so another user's hunt is a 404, never a
 * control surface. State lives in the plan's supervisor record (graph
 * lock) plus a flag on the turn job, so a running hunt observes a
 * pause at its next loop/tick boundary and checkpoints instead of
 * dying; in-flight workers finish and are manager-reviewed, no new
 * assignments issue while paused. Resume is a conditional
 * paused -> queued update, so a double-tap (or pause/resume race)
 * resumes exactly once. Stop reuses cancelHunt (cards detach, jobs
 * cancel) and records the honest `stopped` outcome.
 */
import { Job } from '../db/models/ops.js';
import { getChatRecord } from './chats.js';
import { loadGraph, withHuntGraph } from './huntGraph.js';
import { ensureSupervisor } from './huntSupervisor.js';
import { supervisorStatus } from './huntObservability.js';
import { normalizeHuntOptions } from './huntEntry.js';
import { spendByRoleForChat, assertWithinBudget } from './metering.js';
import { chatBusy, listJobs } from './jobs.js';
import { appendHuntLog } from './huntLog.js';
import { publishUserEvent } from './userEvents.js';

async function latestTurnJob(userId, chatId) {
  return Job.findOne({ userId, chatId, kind: 'turn' }).sort({ createdAt: -1 }).lean().catch(() => null);
}

/** Full supervisor/plan status for one of the caller's hunts. */
export async function getSupervisorStatus(userId, chatId) {
  await getChatRecord(userId, chatId); // 404 for someone else's hunt
  const [graph, spendByRole, busy, jobs, latest] = await Promise.all([
    loadGraph(userId, chatId).catch(() => null),
    spendByRoleForChat(userId, chatId).catch(() => null),
    chatBusy(userId, chatId).catch(() => false),
    listJobs(userId, { chatId }).catch(() => ({ items: [] })),
    latestTurnJob(userId, chatId),
  ]);
  const plan = graph?.plan ?? {};
  const sup = ensureSupervisor(plan);
  const options = {
    budgetCapTokens: sup.options?.budgetCapTokens ?? latest?.payload?.huntOptions?.budgetCapTokens ?? null,
    workerCap: sup.options?.workerCap ?? latest?.payload?.huntOptions?.workerCap ?? null,
  };
  return {
    chatId,
    nonStop: Boolean(latest?.payload?.nonStop),
    entrySource: latest?.payload?.entrySource ?? null,
    ...supervisorStatus({
      plan,
      options,
      spendByRole,
      running: busy,
      jobs: jobs.items ?? jobs ?? [],
      outcome: sup.outcome ?? (latest?.payload?.pausedByUser ? null : null),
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
 * Pause the hunt. A running/waiting/queued turn observes the flag at
 * its next boundary and checkpoints as paused-by-user; an idle hunt
 * just records the control state (nothing fake-pauses).
 */
export async function pauseHunt(userId, chatId) {
  await getChatRecord(userId, chatId);
  const at = new Date().toISOString();
  const updated = await Job.updateOne(
    { userId, chatId, kind: 'turn', status: { $in: ['queued', 'running', 'waiting'] } },
    { $set: { 'payload.pausedByUser': { at } } },
  ).catch(() => ({ modifiedCount: 0 }));
  const state = await setControl(userId, chatId, { state: 'paused-by-user', at, by: 'user' });
  await appendHuntLog(userId, chatId, {
    kind: 'hunt-control', action: 'pause', activeTurn: updated.modifiedCount > 0,
  }).catch(() => {});
  await publishUserEvent(userId, 'chat_status', { chatId, running: updated.modifiedCount > 0 }).catch(() => {});
  return { ok: true, action: 'pause', activeTurn: updated.modifiedCount > 0, ...state, status: await getSupervisorStatus(userId, chatId) };
}

/** Resume a user-paused hunt exactly once (conditional update). */
export async function resumeHunt(userId, chatId) {
  await getChatRecord(userId, chatId);
  const at = new Date().toISOString();
  // Clear the flag first so the resumed turn does not re-pause itself.
  await Job.updateMany(
    { userId, chatId, kind: 'turn', 'payload.pausedByUser': { $exists: true } },
    { $unset: { 'payload.pausedByUser': '' } },
  ).catch(() => null);
  // A budget-paused hunt only resumes when the balance is really back;
  // a user-paused hunt has balance (or the metering gate re-pauses it).
  let budgetOk = true;
  try { await assertWithinBudget(userId); } catch { budgetOk = false; }
  const pausedJob = await Job.findOne({ userId, chatId, kind: 'turn', status: 'paused' }).lean().catch(() => null);
  const userPaused = Boolean(pausedJob?.payload?.checkpoint?.supervisor?.controlState === 'paused-by-user')
    || !pausedJob?.payload?.pausedForBalance;
  const resumed = budgetOk || userPaused ? await Job.updateOne(
    { userId, chatId, kind: 'turn', status: 'paused' },
    {
      $set: {
        status: 'queued', pauseRequested: false, cancelRequested: false,
        runAfter: new Date(), leaseOwner: null, leaseUntil: null,
      },
    },
  ).catch(() => ({ modifiedCount: 0 })) : { modifiedCount: 0 };
  const state = await setControl(userId, chatId, { state: null, at, by: 'user' });
  await appendHuntLog(userId, chatId, {
    kind: 'hunt-control', action: 'resume', resumed: resumed.modifiedCount > 0,
  }).catch(() => {});
  if (resumed.modifiedCount > 0) {
    const { kickInlineWorker } = await import('./agent.js');
    kickInlineWorker();
    await publishUserEvent(userId, 'chat_status', { chatId, running: true }).catch(() => {});
  }
  return { ok: true, action: 'resume', resumed: resumed.modifiedCount > 0, ...state, status: await getSupervisorStatus(userId, chatId) };
}

/** Stop the hunt (cancel jobs + honest stopped outcome). */
export async function stopHunt(userId, chatId) {
  await getChatRecord(userId, chatId);
  const at = new Date().toISOString();
  const { cancelHunt } = await import('./agent.js');
  await cancelHunt(userId, chatId);
  const state = await setControl(userId, chatId, { state: 'stopped', at, by: 'user' }, { outcome: 'stopped' });
  await appendHuntLog(userId, chatId, { kind: 'hunt-control', action: 'stop' }).catch(() => {});
  return { ok: true, action: 'stop', ...state, status: await getSupervisorStatus(userId, chatId) };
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
