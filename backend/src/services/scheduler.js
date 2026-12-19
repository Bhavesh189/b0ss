/**
 * Scheduler: recurring hunts (cron) and one-time agent reminders.
 *
 * Every SCHEDULER_POLL_MS (default 30 s) each worker runs `schedulerTick`:
 *   1. atomically claims one due schedule (status active, nextRunAt <= now)
 *      by taking a short lease, exactly like the job queue does;
 *   2. fires it: posts the prompt (cron) or "Reminder you set: …" (reminder)
 *      into its hunt and enqueues a normal agent `turn` job;
 *   3. advances nextRunAt (cron) or marks it done (reminder), sets lastRunAt,
 *      releases the lease and tells the user in-app.
 *
 * No double fire: the claim is atomic, and the enqueued job carries a unique
 * `dedupeKey` (<scheduleId>@<run time>), so if a worker dies between enqueue
 * and the nextRunAt update, the next worker's re-fire is a no-op.
 *
 * All functions take an optional `now` so tests can drive a fake clock.
 */
import crypto from 'node:crypto';
import { CronExpressionParser } from 'cron-parser';
import { config } from '../config/env.js';
import { errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { id } from '../lib/crypto.js';
import { Schedule } from '../db/models/ops.js';

const LEASE_MS = 60_000;
const MAX_REMINDER_AHEAD_MS = 366 * 24 * 3600 * 1000;
// A fire() that keeps throwing (corrupt row, persistent downstream error)
// backs off 5→10→20→40→60 minutes and dead-letters to paused on the 8th
// consecutive failure instead of retrying every 5 minutes forever. A
// successful fire or a manual resume resets the count.
const MAX_FIRE_FAILURES = 8;
const fireBackoffMs = (failures) => Math.min(60, 5 * 2 ** (failures - 1)) * 60_000;
// A busy hunt is not a failure — the run waits for it — but waiting must
// still be bounded: back off 1→2→4→8→16→30 minutes and pause + notify on
// the 48th consecutive busy wait (~22 h), instead of polling every minute
// forever behind a wedged hunt and then firing arbitrarily late.
const MAX_BUSY_RETRIES = 48;
const busyBackoffMs = (retries) => Math.min(30, 2 ** (retries - 1)) * 60_000;

// ---------------------------------------------------------------------------
// Cron helpers
// ---------------------------------------------------------------------------

function validTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Next run strictly after `after`, in the schedule's timezone. */
export function nextCronRun(cron, timezone, after = new Date()) {
  const it = CronExpressionParser.parse(cron, { tz: timezone, currentDate: after });
  return it.next().toDate();
}

/**
 * Validates a cron expression + timezone and enforces the minimum interval:
 * the gap between any two of the next 12 runs must be >= the minimum.
 */
export function assertValidCron(cron, timezone, now = new Date()) {
  if (typeof cron !== 'string' || !/^(\S+\s+){4}\S+$/.test(cron.trim())) {
    throw errors.validation('cron must be a 5-field cron expression, e.g. "0 9 * * 1"', { field: 'cron' });
  }
  if (!validTimezone(timezone)) throw errors.validation('Unknown timezone', { field: 'timezone' });
  let runs;
  try {
    const it = CronExpressionParser.parse(cron.trim(), { tz: timezone, currentDate: now });
    runs = Array.from({ length: 12 }, () => it.next().toDate().getTime());
  } catch {
    throw errors.validation('That cron expression is not valid', { field: 'cron' });
  }
  const minMs = config.SCHEDULE_MIN_INTERVAL_MINUTES * 60_000;
  for (let i = 1; i < runs.length; i += 1) {
    if (runs[i] - runs[i - 1] < minMs) {
      throw errors.validation(`Schedules can run at most every ${config.SCHEDULE_MIN_INTERVAL_MINUTES} minutes`, { field: 'cron' });
    }
  }
}

// ---------------------------------------------------------------------------
// Public shape
// ---------------------------------------------------------------------------

// Same caps/tokens the scheduled-hunts and scheduled-message rows
// enforce, applied at the source so no client (or agent tool) receives
// a raw stored schedule: ids land in the pause/delete/cancel routes, a
// junk kind/status must never pose as a real schedule state, and a
// junk stored date must read null instead of throwing in toISOString
// and 500ing the whole list. Title/prompt are the user's words —
// capped at the write limits, never trimmed.
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,80}$/;
const SCHEDULE_KINDS = new Set(['cron', 'reminder', 'goal', 'message']);
const SCHEDULE_STATUSES = new Set(['active', 'paused', 'done', 'cancelled']);

const safeId = (v) => (typeof v === 'string' && SAFE_SEGMENT.test(v) ? v : '');
const cappedText = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const dateOrNull = (v) => {
  const when = v instanceof Date ? v : typeof v === 'string' && v.length <= 40 ? new Date(v) : null;
  return when && !Number.isNaN(when.getTime()) ? when.toISOString() : null;
};
// A stored cron was validated 5-field on write; anything else (or an
// overlong blob) reads null, never a truncated fake cron. A stored
// timezone was validated on write; junk falls back to the default.
const cronOrNull = (v) => (
  typeof v === 'string' && v.length <= 500 && /^(\S+\s+){4}\S+$/.test(v.trim()) ? v : null
);
const timezoneOrDefault = (v) => (
  typeof v === 'string' && v.length <= 60 && validTimezone(v) ? v : 'Asia/Kolkata'
);

export function toSchedule(s) {
  const row = s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  const goalId = safeId(row.goalId);
  return {
    id: safeId(row.sid),
    kind: SCHEDULE_KINDS.has(row.kind) ? row.kind : 'unknown',
    title: cappedText(row.title, 200),
    prompt: cappedText(row.prompt, 4000),
    cron: cronOrNull(row.cron),
    cadenceLabel: null,
    timezone: timezoneOrDefault(row.timezone),
    chatId: safeId(row.chatId) || null,
    // Frontend rule: a junk status reads paused, never claims a run.
    status: SCHEDULE_STATUSES.has(row.status) ? row.status : 'paused',
    nextRunAt: dateOrNull(row.nextRunAt),
    lastRunAt: dateOrNull(row.lastRunAt),
    ...(goalId && { goalId }),
  };
}

// ---------------------------------------------------------------------------
// CRUD (used by the /schedules routes and the agent tools)
// ---------------------------------------------------------------------------

export async function listSchedules(userId, { kind, includeFinished = false } = {}) {
  const filter = { userId };
  // Goal runs are shown on their goal, not in the schedules list.
  filter.kind = kind || { $nin: ['goal', 'message'] }; // scheduled messages have their own list
  if (!includeFinished) filter.status = { $in: ['active', 'paused'] };
  const rows = await Schedule.find(filter).sort({ createdAt: -1 }).limit(200).lean();
  return rows.map(toSchedule);
}

export async function createCronSchedule(userId, { title, prompt, cron, timezone = 'Asia/Kolkata', chatId = null, createdByJobId = null }, now = new Date()) {
  const tz = timezone || 'Asia/Kolkata';
  assertValidCron(cron, tz, now);
  const active = await Schedule.countDocuments({ userId, kind: 'cron', status: { $in: ['active', 'paused'] } });
  if (active >= config.SCHEDULE_MAX_ACTIVE_PER_USER) {
    throw errors.validation(`You can have up to ${config.SCHEDULE_MAX_ACTIVE_PER_USER} schedules. Remove one first.`, { field: 'cron' });
  }
  const row = await Schedule.create({
    userId,
    sid: id('sch'),
    kind: 'cron',
    title: String(title).slice(0, 200),
    prompt: String(prompt).slice(0, 4000),
    cron: cron.trim(),
    timezone: tz,
    chatId,
    status: 'active',
    nextRunAt: nextCronRun(cron.trim(), tz, now),
    createdByJobId,
  });
  return toSchedule(row);
}

/** One-time reminder: `at` (ISO) or `inMinutes`. Fires once into `chatId`. */
export async function createReminder(userId, { at, inMinutes, note, chatId, createdByJobId = null }, now = new Date()) {
  if (!chatId) throw errors.validation('A reminder needs a hunt (chatId)', { field: 'chatId' });
  if (!note || !String(note).trim()) throw errors.validation('note is required', { field: 'note' });
  let when;
  if (inMinutes !== undefined && inMinutes !== null && inMinutes !== '') {
    const mins = Number(inMinutes);
    if (!Number.isFinite(mins) || mins < 1) throw errors.validation('inMinutes must be at least 1', { field: 'inMinutes' });
    when = new Date(now.getTime() + mins * 60_000);
  } else if (at) {
    when = new Date(at);
    if (Number.isNaN(when.getTime())) throw errors.validation('at must be an ISO date-time', { field: 'at' });
    if (when.getTime() < now.getTime() + 30_000) throw errors.validation('at must be in the future', { field: 'at' });
  } else {
    throw errors.validation('Give either at (ISO time) or inMinutes', { field: 'at' });
  }
  if (when.getTime() - now.getTime() > MAX_REMINDER_AHEAD_MS) throw errors.validation('Reminders can be at most a year ahead', { field: 'at' });
  const pending = await Schedule.countDocuments({ userId, kind: 'reminder', status: 'active' });
  if (pending >= config.REMINDER_MAX_PENDING_PER_USER) {
    throw errors.validation(`Up to ${config.REMINDER_MAX_PENDING_PER_USER} reminders can be pending at once`, { field: 'at' });
  }
  const text = String(note).trim().slice(0, 1000);
  const row = await Schedule.create({
    userId,
    sid: id('rem'),
    kind: 'reminder',
    title: text.slice(0, 80),
    prompt: text,
    chatId,
    status: 'active',
    nextRunAt: when,
    createdByJobId,
  });
  return toSchedule(row);
}

/**
 * Scheduled message: the user writes a message now and picks when it is sent.
 * At that time it is posted into the hunt as the user's own message (word for
 * word) and B0SS replies, exactly as if they had typed it then. With no hunt
 * (or if that hunt was deleted meanwhile) a new hunt is created.
 *
 * Like every background run it needs a recharged balance or the monthly
 * allowance (admins are exempt); the single free message only covers a
 * message typed live. Checked here and again when it fires.
 */
export async function createScheduledMessage(userId, { content, at, chatId = null, timezone = 'Asia/Kolkata' }, now = new Date()) {
  const text = String(content ?? '').trim();
  if (!text) throw errors.validation('Write the message to send', { field: 'content' });
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) throw errors.validation('Pick a valid date and time', { field: 'at' });
  if (when.getTime() < now.getTime() + 30_000) throw errors.validation('Pick a time at least a minute from now', { field: 'at' });
  if (when.getTime() - now.getTime() > MAX_REMINDER_AHEAD_MS) throw errors.validation('Messages can be scheduled at most a year ahead', { field: 'at' });
  const tz = timezone && validTimezone(timezone) ? timezone : 'Asia/Kolkata';
  const { assertCanReply } = await import('./messageGate.js');
  await assertCanReply(userId);
  if (chatId) {
    const { getChatRecord } = await import('./chats.js');
    await getChatRecord(userId, chatId); // 404 for someone else's hunt
  }
  const pending = await Schedule.countDocuments({ userId, kind: 'message', status: 'active' });
  if (pending >= config.REMINDER_MAX_PENDING_PER_USER) {
    throw errors.validation(`Up to ${config.REMINDER_MAX_PENDING_PER_USER} messages can be scheduled at once`, { field: 'at' });
  }
  const row = await Schedule.create({
    userId,
    sid: id('msg'),
    kind: 'message',
    title: text.replace(/\s+/g, ' ').slice(0, 80),
    prompt: text.slice(0, 4000),
    timezone: tz,
    chatId,
    status: 'active',
    nextRunAt: when,
  });
  return toSchedule(row);
}

/** One-time run for a goal (goals.js owns the goal; this row only fires it). */
export async function createGoalRun(userId, { goalId, title, at, chatId = null }, now = new Date()) {
  const when = new Date(at);
  if (Number.isNaN(when.getTime()) || when.getTime() < now.getTime()) throw errors.validation('runAt must be in the future', { field: 'runAt' });
  if (when.getTime() - now.getTime() > MAX_REMINDER_AHEAD_MS) throw errors.validation('Goals can be scheduled at most a year ahead', { field: 'runAt' });
  const row = await Schedule.create({
    userId,
    sid: id('gol'),
    kind: 'goal',
    goalId,
    title: String(title).slice(0, 200),
    prompt: '',
    chatId,
    status: 'active',
    nextRunAt: when,
  });
  return toSchedule(row);
}

export async function updateSchedule(userId, sid, changes, now = new Date()) {
  const row = await Schedule.findOne({ userId, sid });
  if (!row || ['done', 'cancelled'].includes(row.status)) throw errors.notFound('Schedule');
  changes = changes && typeof changes === 'object' ? changes : {};
  // Same caps as create: an over-long edit truncates instead of failing
  // Mongoose maxlength validation as a 500.
  if (changes.title !== undefined) row.title = String(changes.title).slice(0, 200);
  if (changes.prompt !== undefined) row.prompt = String(changes.prompt).slice(0, 4000);
  if (row.kind === 'cron' && (changes.cron !== undefined || changes.timezone !== undefined)) {
    const cron = changes.cron ?? row.cron;
    const tz = changes.timezone ?? row.timezone;
    assertValidCron(cron, tz, now);
    row.cron = cron.trim();
    row.timezone = tz;
    row.nextRunAt = nextCronRun(row.cron, tz, now);
  }
  if (changes.status === 'paused') row.status = 'paused';
  if (changes.status === 'active' && row.status === 'paused') {
    row.status = 'active';
    row.fireFailures = 0;
    row.busyRetries = 0;
    row.lastError = null;
    // Resuming never back-fires missed runs: the next run is the next one from now.
    if (row.kind === 'cron') row.nextRunAt = nextCronRun(row.cron, row.timezone, now);
    // A dead-lettered one-time run has no nextRunAt left; fire it on the
    // next tick after resume instead of leaving it active-but-never-due.
    else if (!row.nextRunAt) row.nextRunAt = now;
  }
  await row.save();
  return toSchedule(row);
}

export async function cancelSchedule(userId, sid) {
  const res = await Schedule.updateOne({ userId, sid, status: { $in: ['active', 'paused'] } }, { $set: { status: 'cancelled', nextRunAt: null } });
  return res.modifiedCount > 0;
}

export async function deleteSchedule(userId, sid) {
  const res = await Schedule.deleteOne({ userId, sid });
  return res.deletedCount > 0;
}

// ---------------------------------------------------------------------------
// Firing
// ---------------------------------------------------------------------------

async function claimDue(ownerId, now) {
  return Schedule.findOneAndUpdate(
    {
      status: 'active',
      nextRunAt: { $ne: null, $lte: now },
      $or: [{ leaseUntil: null }, { leaseUntil: { $lt: now } }],
    },
    { $set: { leaseOwner: ownerId, leaseUntil: new Date(now.getTime() + LEASE_MS) } },
    { sort: { nextRunAt: 1 }, returnDocument: 'after' },
  );
}

/** Pauses a claimed schedule, pauses a linked goal, and tells the user why. */
async function pauseClaimed(row, ownerId, { set, goalReason, notifyTitle }) {
  await Schedule.updateOne(
    { _id: row._id, leaseOwner: ownerId },
    { $set: { status: 'paused', nextRunAt: null, leaseOwner: null, leaseUntil: null, ...set } },
  );
  if (row.kind === 'goal' && row.goalId) {
    const { userData } = await import('../storage/userData.js');
    await userData(String(row.userId)).goals.patch(row.goalId, { status: 'paused', pausedReason: goalReason, updatedAt: new Date().toISOString() }).catch(() => null);
  }
  try {
    const { notify } = await import('./agentCore.js');
    await notify(String(row.userId), { type: 'schedule_paused', title: notifyTitle, chatId: row.chatId });
  } catch { /* the pause itself is the record; notice is best-effort */ }
}

/**
 * Records one consecutive fire failure: backoff retry, or dead-letter to
 * paused on the MAX_FIRE_FAILURES-th. Used by the tick's throw path and by
 * transient gate errors, which used to retry every 5 minutes forever
 * because fire() returned instead of throwing.
 */
async function recordFireFailure(row, ownerId, now, lastError) {
  const failures = Math.max(0, Number.isFinite(row.fireFailures) ? row.fireFailures : 0) + 1;
  if (failures >= MAX_FIRE_FAILURES) {
    await pauseClaimed(row, ownerId, {
      set: { fireFailures: failures, lastError },
      goalReason: 'fire_failed',
      notifyTitle: `Paused "${row.title || 'schedule'}": it kept failing to start, resume it when ready`,
    });
    return { failures, deadLettered: true };
  }
  await Schedule.updateOne(
    { _id: row._id, leaseOwner: ownerId },
    { $set: { nextRunAt: new Date(now.getTime() + fireBackoffMs(failures)), fireFailures: failures, lastError, leaseOwner: null, leaseUntil: null } },
  );
  return { failures, deadLettered: false };
}

/** Fires one claimed schedule. Returns { fired, jobId?, skipped? }. */
async function fire(row, ownerId, now) {
  const { startSystemTurn } = await import('./agent.js');
  const { createChat, getChatRecord } = await import('./chats.js');
  const { notify } = await import('./agentCore.js');
  const { assertCanReply } = await import('./messageGate.js');
  const userId = String(row.userId);
  const runAt = row.nextRunAt;
  const dedupeKey = `${row.sid}@${runAt.toISOString()}`;
  const advance = row.kind === 'cron' ? { nextRunAt: nextCronRun(row.cron, row.timezone, new Date(Math.max(now.getTime(), runAt.getTime()))) } : { status: 'done', nextRunAt: null };
  const release = { leaseOwner: null, leaseUntil: null };

  // Background runs never use the free message: they need a recharged
  // balance (admins are exempt). Otherwise pause and say why.
  try {
    await assertCanReply(userId);
  } catch (err) {
    // Only a real gate refusal pauses the schedule. A transient DB error
    // must not permanently stop it with a misleading recharge notice — but
    // it still counts as a fire failure, so a persistent error backs off
    // and dead-letters instead of retrying every 5 minutes forever.
    if (!['recharge_required', 'account_blocked'].includes(err?.code)) {
      const lastError = `transient_retry: ${String(err?.message ?? err).slice(0, 280)}`;
      const { failures, deadLettered } = await recordFireFailure(row, ownerId, now, lastError);
      return { fired: false, skipped: 'transient_retry', failures, ...(deadLettered && { deadLettered }) };
    }
    await Schedule.updateOne({ _id: row._id, leaseOwner: ownerId }, { $set: { status: 'paused', lastError: 'recharge_required', ...release } });
    if (row.kind === 'goal' && row.goalId) {
      const { userData } = await import('../storage/userData.js');
      await userData(userId).goals.patch(row.goalId, { status: 'paused', pausedReason: 'recharge_required', updatedAt: new Date().toISOString() }).catch(() => null);
    }
    await notify(userId, { type: 'schedule_paused', title: `Paused "${row.title || 'schedule'}": recharge your wallet to keep it running`, chatId: row.chatId });
    return { fired: false, skipped: 'recharge_required' };
  }

  // Which hunt the run goes into. Cron schedules keep one hunt and reuse it.
  let chatId = row.chatId;
  if (chatId) {
    try {
      await getChatRecord(userId, chatId);
    } catch {
      chatId = null; // the hunt was deleted
    }
  }
  // A goal run: the goal may have been deleted or finished meanwhile.
  let goal = null;
  if (row.kind === 'goal') {
    const { userData } = await import('../storage/userData.js');
    goal = row.goalId ? await userData(userId).goals.get(row.goalId) : null;
    if (!goal || goal.status === 'done') {
      await Schedule.updateOne({ _id: row._id, leaseOwner: ownerId }, { $set: { status: 'cancelled', lastError: 'goal_gone', nextRunAt: null, ...release } });
      return { fired: false, skipped: 'goal_gone' };
    }
  }
  if (!chatId) {
    if (row.kind === 'reminder') {
      await Schedule.updateOne({ _id: row._id, leaseOwner: ownerId }, { $set: { status: 'cancelled', lastError: 'hunt_deleted', nextRunAt: null, ...release } });
      return { fired: false, skipped: 'hunt_deleted' };
    }
    const chat = await createChat(userId, { title: row.kind === 'goal' ? `Goal: ${row.title}`.slice(0, 120) : row.title || (row.kind === 'message' ? 'Scheduled message' : 'Scheduled hunt') });
    chatId = chat.id;
  }

  const { goalPrompt } = await import('./goals.js');
  const content = row.kind === 'message'
    ? row.prompt
    : row.kind === 'reminder'
    ? `Reminder you set: ${row.prompt}\n\n(This is your own one-time reminder firing. Check task_list and list_past_jobs for where things stand, including any sub-agent results, then continue the work.)`
    : row.kind === 'goal'
      ? goalPrompt(goal)
      : `Scheduled run of "${row.title}": ${row.prompt}`;
  const runTitle = { reminder: 'Reminder', goal: 'Goal', cron: 'Scheduled', message: 'Scheduled message' }[row.kind];

  let job = null;
  try {
    ({ job } = await startSystemTurn(userId, chatId, {
      content,
      title: `${runTitle}: ${row.title}`,
      source: { reminder: 'reminder', goal: 'goal', cron: 'schedule', message: 'scheduled_message' }[row.kind],
      dedupeKey,
    }));
  } catch (err) {
    if (err?.code === 11000) {
      // This exact run was already enqueued (a previous worker died mid-fire).
      await Schedule.updateOne({ _id: row._id, leaseOwner: ownerId }, { $set: { ...advance, lastRunAt: runAt, fireFailures: 0, busyRetries: 0, ...release, chatId } });
      return { fired: false, skipped: 'duplicate' };
    }
    if (err?.code === 'already_running') {
      // The hunt is busy right now: wait for it with growing backoff
      // instead of piling up — but bounded (see MAX_BUSY_RETRIES), so a
      // wedged hunt pauses the schedule with a notice instead of making
      // it poll every minute forever and fire arbitrarily late.
      const retries = Math.max(0, Number.isFinite(row.busyRetries) ? row.busyRetries : 0) + 1;
      if (retries >= MAX_BUSY_RETRIES) {
        await pauseClaimed(row, ownerId, {
          set: { busyRetries: retries, lastError: 'busy_timeout' },
          goalReason: 'busy_timeout',
          notifyTitle: `Paused "${row.title || 'schedule'}": its hunt stayed busy for about a day, resume it when ready`,
        });
        return { fired: false, skipped: 'busy', busyRetries: retries, deadLettered: true };
      }
      await Schedule.updateOne({ _id: row._id, leaseOwner: ownerId }, { $set: { nextRunAt: new Date(now.getTime() + busyBackoffMs(retries)), busyRetries: retries, lastError: 'busy', ...release } });
      return { fired: false, skipped: 'busy', busyRetries: retries };
    }
    throw err;
  }

  await Schedule.updateOne(
    { _id: row._id, leaseOwner: ownerId },
    { $set: { ...advance, lastRunAt: now, lastError: null, fireFailures: 0, busyRetries: 0, chatId, ...release }, $inc: { runCount: 1 } },
  );
  if (row.kind === 'goal') {
    const { markGoalRunning } = await import('./goals.js');
    await markGoalRunning(userId, row.goalId, { chatId }).catch(() => null);
  }
  await notify(userId, {
    type: { reminder: 'reminder_fired', goal: 'goal_started', cron: 'schedule_ran', message: 'scheduled_message_sent' }[row.kind],
    title: { reminder: `Reminder: ${row.title}`, goal: `Goal started: ${row.title}`, cron: `Scheduled hunt started: ${row.title}`, message: `Scheduled message sent: ${row.title}` }[row.kind],
    chatId,
  });
  return { fired: true, jobId: String(job._id), chatId };
}

/**
 * One scheduler pass: fires every schedule due at `now` (bounded per pass so
 * a backlog cannot starve the job worker). Returns what it did.
 */
export async function schedulerTick({ now = new Date(), ownerId = `sched-${crypto.randomBytes(4).toString('hex')}`, max = 25 } = {}) {
  // Incoming calls nobody answered in time become missed calls
  try {
    const { sweepRings } = await import('./ringing.js');
    await sweepRings({ now });
  } catch (err) {
    logger.debug({ err: err.message }, 'ring sweep failed');
  }
  const results = [];
  for (let i = 0; i < max; i += 1) {
    const row = await claimDue(ownerId, now);
    if (!row) break;
    try {
      results.push({ id: row.sid, ...(await fire(row, ownerId, now)) });
    } catch (err) {
      logger.warn({ err: err.message, schedule: row.sid }, 'schedule fire failed');
      // Dead-letter after MAX_FIRE_FAILURES instead of retrying forever,
      // and tell the user. Resuming (updateSchedule) resets the count.
      const lastError = `fire_failed: ${String(err.message ?? err).slice(0, 280)}`;
      const { failures, deadLettered } = await recordFireFailure(row, ownerId, now, lastError);
      results.push({ id: row.sid, fired: false, error: err.message, failures, ...(deadLettered && { deadLettered }) });
    }
  }
  return results;
}

/** Runs the scheduler forever (inline worker and the separate worker). */
export function runSchedulerLoop({ pollMs = config.SCHEDULER_POLL_MS } = {}) {
  const ownerId = `sched-${crypto.randomBytes(4).toString('hex')}`;
  let stopped = false;
  let timer = null;
  const loop = async () => {
    if (stopped) return;
    try {
      const fired = await schedulerTick({ ownerId });
      if (fired.length) logger.info({ fired: fired.length }, 'scheduler fired');
    } catch (err) {
      logger.warn({ err: err.message }, 'scheduler tick failed');
    }
    if (!stopped) timer = setTimeout(loop, pollMs);
  };
  timer = setTimeout(loop, Math.min(pollMs, 5000));
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
