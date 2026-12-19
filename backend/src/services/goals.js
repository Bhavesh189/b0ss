/**
 * Goals — work B0SS (or one of its sub-agents) decided to come back to.
 *
 * Example: during a hunt the agent spots an interesting subdomain but it is
 * out of time, so it calls create_goal("Test staging.example.com auth flow",
 * runAt: tomorrow 10:00). The goal shows on the Goals page with who made it,
 * and when it is due the scheduler starts a hunt for it by itself.
 *
 * Storage: the per-user `goals` collection (storage/userData.js). A goal that
 * has a run time owns one Schedule row (kind 'goal') that fires it once.
 *
 * Status:  open -> in_progress -> done
 *          any open state <-> paused (by the user or the agent)
 * Goal-triggered hunts go through the same gate as every background run:
 * admins are exempt, everyone else needs a balance (scheduler.fire checks).
 */
import { errors } from '../lib/errors.js';
import { id } from '../lib/crypto.js';
import { newestFirst, isoOrNull, cursorDateKey } from '../lib/pagination.js';
import { userData } from '../storage/userData.js';

export const GOAL_STATUSES = ['open', 'in_progress', 'paused', 'done'];
const MAX_OPEN_GOALS = 50;

// Goals saved before this round used other status names.
const LEGACY_STATUS = Object.assign(Object.create(null), { 'on-track': 'open', 'needs-attention': 'open' });

const strCap = (v, cap) => (typeof v === 'string' ? v.slice(0, cap) : '');
// A stored scheduleId only steers cancel/pause when it is a real id string;
// junk (object/array/huge) must never reach the scheduler query.
const safeScheduleId = (v) => (typeof v === 'string' && v.length > 0 && v.length <= 100 ? v : null);

function toCreatedBy(cb) {
  const kind = ['user', 'agent', 'subagent'].includes(cb?.kind) ? cb.kind : 'user';
  const fallback = kind === 'agent' ? 'B0SS' : kind === 'subagent' ? 'Sub-agent' : 'You';
  const out = { kind, label: strCap(cb?.label, 80) || fallback };
  if (typeof cb?.jobId === 'string') out.jobId = cb.jobId;
  return out;
}

export function toGoal(g) {
  // Junk fields in a valid-id row read safe (caps match create/update
  // limits, junk dates null, progress clamped); string statuses keep the
  // legacy/passthrough contract, junk status reads 'open'.
  const createdAt = isoOrNull(g.createdAt);
  return {
    id: g.id,
    title: strCap(g.title, 200),
    reason: strCap(g.reason, 1000),
    target: strCap(g.target, 300),
    nextStep: strCap(g.nextStep, 500),
    status: typeof g.status === 'string' ? (LEGACY_STATUS[g.status] ?? g.status) : 'open',
    progress: Number.isFinite(g.progress) ? Math.min(100, Math.max(0, g.progress)) : 0,
    dueDate: isoOrNull(g.dueDate),
    runAt: isoOrNull(g.runAt),
    chatId: typeof g.chatId === 'string' ? g.chatId : null,
    outcome: strCap(g.outcome, 2000),
    createdBy: toCreatedBy(g.createdBy),
    lastRunAt: isoOrNull(g.lastRunAt),
    runCount: Number.isFinite(g.runCount) ? Math.max(0, Math.floor(g.runCount)) : 0,
    createdAt,
    updatedAt: isoOrNull(g.updatedAt) ?? createdAt,
    completedAt: isoOrNull(g.completedAt),
  };
}

/** Who is creating the goal, from the tool context: the main agent or a sub-agent. */
export function creatorFromJob(job) {
  if (!job) return { kind: 'user', label: 'You' };
  if (job.kind === 'subagent') return { kind: 'subagent', label: String(job.title || 'Sub-agent').slice(0, 80), jobId: String(job._id) };
  return { kind: 'agent', label: 'B0SS', jobId: String(job._id) };
}

// Same horizon the scheduler enforces on the run row (366 days). It must
// be checked here, before any write: createGoal inserts the goal before
// attachRun asks the scheduler, and updateGoal cancels the old schedule
// first — a late refusal left a stored goal behind on create (retries
// piled up duplicates) and a dead scheduleId on update.
const MAX_RUN_AHEAD_MS = 366 * 24 * 3600 * 1000;

export function parseRunAt({ runAt, inMinutes }, now = new Date()) {
  if (inMinutes !== undefined && inMinutes !== null && inMinutes !== '') {
    const mins = Number(inMinutes);
    if (!Number.isFinite(mins) || mins < 1) throw errors.validation('inMinutes must be at least 1', { field: 'inMinutes' });
    const when = new Date(now.getTime() + mins * 60_000);
    if (when.getTime() - now.getTime() > MAX_RUN_AHEAD_MS) {
      throw errors.validation('Goals can be scheduled at most a year ahead', { field: 'inMinutes' });
    }
    return when;
  }
  if (!runAt) return null;
  const when = new Date(runAt);
  if (Number.isNaN(when.getTime())) throw errors.validation('runAt must be an ISO date-time', { field: 'runAt' });
  if (when.getTime() < now.getTime() + 30_000) throw errors.validation('runAt must be in the future', { field: 'runAt' });
  if (when.getTime() - now.getTime() > MAX_RUN_AHEAD_MS) {
    throw errors.validation('Goals can be scheduled at most a year ahead', { field: 'runAt' });
  }
  return when;
}

export async function listGoals(userId, { status } = {}) {
  let items = (await userData(userId).goals.all()).map(toGoal);
  if (status) items = items.filter((g) => g.status === status);
  // Junk createdAt sorts last (epoch sentinel), never pins on top.
  items.sort((a, b) => newestFirst(cursorDateKey(a.createdAt, a.id), cursorDateKey(b.createdAt, b.id)));
  return { items };
}

export async function getGoal(userId, goalId) {
  const g = await userData(userId).goals.get(goalId);
  if (!g) throw errors.notFound('Goal');
  return g;
}

async function attachRun(userId, goal, when) {
  const { createGoalRun, cancelSchedule } = await import('./scheduler.js');
  const prevScheduleId = safeScheduleId(goal.scheduleId);
  if (prevScheduleId) await cancelSchedule(userId, prevScheduleId).catch(() => {});
  if (!when) return { scheduleId: null, runAt: null };
  const s = await createGoalRun(userId, { goalId: goal.id, title: goal.title, at: when, chatId: goal.chatId ?? null });
  return { scheduleId: s.id, runAt: s.nextRunAt };
}

/**
 * Creates a goal. `createdBy` is set by the caller (route = user, tool = agent
 * or sub-agent), never taken from the request body.
 */
export async function createGoal(userId, input, { createdBy = { kind: 'user', label: 'You' } } = {}) {
  const { title, reason = '', target = '', nextStep = '', dueDate = null, chatId = null } = input;
  if (!title || !String(title).trim()) throw errors.validation('title is required', { field: 'title' });
  const open = (await userData(userId).goals.all()).filter((g) => (LEGACY_STATUS[g.status] ?? g.status) !== 'done');
  if (open.length >= MAX_OPEN_GOALS) throw errors.validation(`Up to ${MAX_OPEN_GOALS} open goals at once. Finish or delete one first.`, { field: 'title' });
  const when = parseRunAt(input);
  const now = new Date().toISOString();
  const goal = {
    id: id('goal'),
    title: String(title).trim().slice(0, 200),
    reason: String(reason).slice(0, 1000),
    target: String(target).slice(0, 300),
    nextStep: String(nextStep).slice(0, 500),
    dueDate,
    chatId,
    status: 'open',
    progress: 0,
    createdBy,
    scheduleId: null,
    runAt: null,
    runCount: 0,
    createdAt: now,
    updatedAt: now,
  };
  await userData(userId).goals.insert(goal);
  if (when) {
    const run = await attachRun(userId, goal, when);
    return toGoal(await userData(userId).goals.patch(goal.id, run));
  }
  return toGoal(goal);
}

/** Field changes plus pause/resume. Pausing also pauses the goal's scheduled run. */
export async function updateGoal(userId, goalId, changes) {
  const goal = await getGoal(userId, goalId);
  // Validate the new run time before any schedule is paused/cancelled
  // below, so a refused reschedule leaves the old run untouched.
  const hasRunChange = changes.runAt !== undefined || changes.inMinutes !== undefined;
  const when = hasRunChange ? parseRunAt(changes) : undefined;
  const patch = { updatedAt: new Date().toISOString() };
  for (const k of ['title', 'reason', 'target', 'nextStep', 'dueDate', 'progress', 'outcome']) {
    if (changes[k] !== undefined) patch[k] = changes[k];
  }
  const { updateSchedule } = await import('./scheduler.js');
  let status = changes.status !== undefined ? (LEGACY_STATUS[changes.status] ?? changes.status) : undefined;
  if (status !== undefined) {
    if (!GOAL_STATUSES.includes(status)) throw errors.validation('Unknown goal status', { field: 'status' });
    patch.status = status;
    if (status === 'done') patch.completedAt = patch.updatedAt;
    const scheduleId = safeScheduleId(goal.scheduleId);
    if (scheduleId) {
      if (status === 'paused') await updateSchedule(userId, scheduleId, { status: 'paused' }).catch(() => {});
      else if (status === 'done') {
        const { cancelSchedule } = await import('./scheduler.js');
        await cancelSchedule(userId, scheduleId).catch(() => {});
        patch.runAt = null;
        patch.scheduleId = null;
      } else if (goal.status === 'paused') await updateSchedule(userId, scheduleId, { status: 'active' }).catch(() => {});
    }
  }
  if (hasRunChange) {
    Object.assign(patch, await attachRun(userId, { ...goal, title: patch.title ?? goal.title }, when));
    if (when && (patch.status ?? goal.status) === 'done') patch.status = 'open';
  }
  return toGoal(await userData(userId).goals.patch(goalId, patch));
}

export async function completeGoal(userId, goalId, { outcome = '' } = {}) {
  return updateGoal(userId, goalId, { status: 'done', progress: 100, outcome: String(outcome).slice(0, 2000) });
}

export async function deleteGoal(userId, goalId) {
  const goal = await getGoal(userId, goalId);
  const scheduleId = safeScheduleId(goal.scheduleId);
  if (scheduleId) {
    const { cancelSchedule } = await import('./scheduler.js');
    await cancelSchedule(userId, scheduleId).catch(() => {});
  }
  await userData(userId).goals.remove(goalId);
}

/** Called by the scheduler after it started the goal's hunt. */
export async function markGoalRunning(userId, goalId, { chatId }) {
  const goal = await userData(userId).goals.get(goalId);
  if (!goal) return null;
  const now = new Date().toISOString();
  return userData(userId).goals.patch(goalId, { status: 'in_progress', chatId, lastRunAt: now, runAt: null, scheduleId: null, runCount: (Number.isFinite(goal.runCount) ? Math.max(0, Math.floor(goal.runCount)) : 0) + 1, updatedAt: now });
}

/** The prompt the goal's hunt starts with. */
export function goalPrompt(goal) {
  // Read through toGoal so a junk/over-long stored row can never put
  // "[object Object]" or unbounded text into the hunt prompt.
  const g = toGoal(goal && typeof goal === 'object' ? goal : {});
  const title = g.title || 'Untitled goal';
  const goalId = typeof g.id === 'string' && g.id ? g.id.slice(0, 100) : 'unknown';
  const parts = [`Goal due: "${title}" (goal id ${goalId}).`];
  if (g.target) parts.push(`Target: ${g.target}.`);
  if (g.reason) parts.push(`Why: ${g.reason}`);
  if (g.nextStep) parts.push(`Next step: ${g.nextStep}`);
  parts.push('Work on it now, inside the program scope. Use update_goal for progress, complete_goal when it is finished, or update_goal with a new runAt if it needs another session.');
  return parts.join('\n');
}
