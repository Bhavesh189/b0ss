/**
 * Durable job queue (Mongo-backed).
 *
 * A job is one unit of agent work: a hunt turn, a sub-agent, a scheduled
 * check, a data export. Workers claim jobs by taking a lease; a crashed
 * worker's lease expires and another worker resumes the job from its last
 * checkpoint, so hunts survive restarts and closed browser tabs.
 *
 * Statuses: queued → running → done/failed, with `waiting` (paused for a
 * user decision — approval or vault secret) and `paused`/`cancelled` on top.
 * The frontend only knows queued/running/done/failed, so `toJob` maps the
 * rest onto those.
 */
import crypto from 'node:crypto';
import { config } from '../config/env.js';
import { runMetered } from './metering.js';
import { errors } from '../lib/errors.js';
import { Job, SpawnSlot } from '../db/models/ops.js';
import { logger } from '../lib/logger.js';

export function toJob(job) {
  const statusMap = { queued: 'queued', running: 'running', waiting: 'running', paused: 'queued', done: 'done', failed: 'failed', cancelled: 'failed' };
  return {
    id: String(job._id),
    chatId: job.chatId ?? null,
    label: job.title || job.kind,
    status: statusMap[job.status] ?? job.status,
    progress: job.result?.progress ?? (job.status === 'done' ? 1 : job.status === 'running' ? 0.5 : 0),
  };
}

export async function enqueueJob(userId, { kind, chatId = null, title = '', payload = {}, depth = 0, parentJobId = null, runAfter = null }) {
  const job = await Job.create({ userId, kind, chatId, title, payload, depth, parentJobId, runAfter: runAfter ?? new Date() });
  return job;
}

// ---- atomic spawn-cap reservations (Cycle 16) -------------------------------
//
// Count-then-enqueue raced under parallel spawns: every caller counted
// below the cap, then all enqueued. Acquisition is now one atomic slot
// insert per cap key (unique {key, slot}); a full key refuses. Slots
// release when the job reaches a terminal state and expire as a
// backstop — the running job's heartbeat renews them, and an expired
// slot may be stolen atomically, so a crashed holder never wedges a cap.

export const SPAWN_SLOT_TTL_MS = 30 * 60_000;

/**
 * Acquire one slot under each {key, cap} or none at all (rollback on
 * refusal). Returns { owner, keys } or null when any cap is full.
 */
let spawnSlotIndexReady = null;
function ensureSpawnSlotIndex() {
  // The unique {key, slot} index is the atomicity authority. Model
  // registration only starts the index build (autoIndex); parallel
  // first spawns inserting before it exists would all be admitted
  // and the index build would then fail on the duplicates. Wait for
  // it once, memoized, before any slot insert.
  spawnSlotIndexReady ??= SpawnSlot.ensureIndexes().catch((err) => {
    logger.warn({ err: err.message }, 'spawn slot index build failed');
    spawnSlotIndexReady = null; // retry on next spawn, never wedge
    throw err;
  });
  return spawnSlotIndexReady;
}

export async function acquireSpawnSlots(specs, { owner = crypto.randomUUID(), ttlMs = SPAWN_SLOT_TTL_MS } = {}) {
  await ensureSpawnSlotIndex();
  const acquired = [];
  const expiresAt = new Date(Date.now() + ttlMs);
  for (const { key, cap } of specs) {
    let got = false;
    for (let slot = 0; slot < Math.max(0, Math.floor(cap)); slot += 1) {
      try {
        await SpawnSlot.create({ key, slot, owner, expiresAt });
        got = true;
        break;
      } catch (err) {
        if (err?.code !== 11000) throw err;
        // Occupied: steal when expired, when the bound job is gone or
        // terminal (self-heal after deletes/crashes), or when an
        // unbound reservation is stale (spawn died before bind). The
        // conditional update on the observed owner keeps it atomic.
        const existing = await SpawnSlot.findOne({ key, slot }).lean().catch(() => null);
        let stealable = !existing || existing.expiresAt < new Date();
        if (!stealable && existing.jobId) {
          const bound = await Job.findById(existing.jobId, { status: 1 }).lean().catch(() => null);
          stealable = !bound || !['queued', 'running', 'waiting', 'paused'].includes(bound.status);
        }
        if (!stealable && !existing.jobId && existing.createdAt
          && Date.now() - new Date(existing.createdAt).getTime() > 60_000) stealable = true;
        if (stealable && existing) {
          const stolen = await SpawnSlot.findOneAndUpdate(
            { key, slot, owner: existing.owner },
            { $set: { owner, jobId: null, expiresAt } },
            { returnDocument: 'after' },
          ).lean().catch(() => null);
          if (stolen) { got = true; break; }
        }
      }
    }
    if (!got) {
      await releaseSpawnSlots(owner).catch(() => null);
      return null;
    }
    acquired.push(key);
  }
  return { owner, keys: acquired };
}

/** Bind acquired slots to the enqueued job (release/renew key on it). */
export async function bindSpawnSlots(owner, jobId) {
  await SpawnSlot.updateMany({ owner }, { $set: { jobId: String(jobId) } }).catch(() => null);
}

export async function releaseSpawnSlots(ownerOrJobId) {
  if (!ownerOrJobId) return 0;
  const res = await SpawnSlot.deleteMany({
    $or: [{ owner: String(ownerOrJobId) }, { jobId: String(ownerOrJobId) }],
  }).catch(() => ({ deletedCount: 0 }));
  return res.deletedCount ?? 0;
}

/** Heartbeat renewal while the job runs (expiry is only a backstop). */
export async function renewSpawnSlots(jobId) {
  await SpawnSlot.updateMany(
    { jobId: String(jobId) },
    { $set: { expiresAt: new Date(Date.now() + SPAWN_SLOT_TTL_MS) } },
  ).catch(() => null);
}

export async function getJob(userId, jobId) {
  const job = await Job.findOne({ _id: jobId, userId });
  if (!job) throw errors.notFound('Job');
  return job;
}

export async function listJobs(userId, { chatId, status } = {}) {
  const filter = { userId };
  if (chatId) filter.chatId = chatId;
  if (status) filter.status = status;
  const jobs = await Job.find(filter).sort({ createdAt: -1 }).limit(50).lean();
  return { items: jobs.map(toJob) };
}

/** How many jobs are currently active for this hunt (drives the sidebar dot). */
export async function chatRunning(userId, chatId) {
  const n = await Job.countDocuments({ userId, chatId, status: { $in: ['queued', 'running', 'waiting'] } });
  return n > 0;
}

/**
 * Is a reply being worked on right now (queued / thinking / waiting on its own
 * sub-agents)? A turn that only waits for the user's card is not "busy": its
 * stream has ended and the composer is free.
 */
export async function chatBusy(userId, chatId) {
  const n = await Job.countDocuments({
    userId,
    chatId,
    $or: [{ status: { $in: ['queued', 'running'] } }, { status: 'waiting', 'waitingFor.subagents.0': { $exists: true } }],
  });
  return n > 0;
}

export async function cancelJobsForChat(userId, chatId) {
  const targets = await Job.find(
    { userId, chatId, status: { $in: ['queued', 'running', 'waiting', 'paused'] } },
    { _id: 1 },
  ).lean().catch(() => []);
  const res = await Job.updateMany(
    { userId, chatId, status: { $in: ['queued', 'running', 'waiting', 'paused'] } },
    { $set: { status: 'cancelled', cancelRequested: true, finishedAt: new Date() } },
  );
  // Stop wins (Cycle 16): cancelled jobs release their spawn slots at
  // once; nothing about a stopped hunt keeps cap reservations alive.
  await Promise.all(targets.map((j) => releaseSpawnSlots(String(j._id))));
  return res.modifiedCount;
}

export async function cancelJob(userId, jobId) {
  const job = await getJob(userId, jobId);
  if (['done', 'failed', 'cancelled'].includes(job.status)) return job;
  job.status = 'cancelled';
  job.cancelRequested = true;
  job.finishedAt = new Date();
  await job.save();
  await releaseSpawnSlots(String(job._id));
  return job;
}

export async function pauseJob(userId, jobId) {
  const job = await getJob(userId, jobId);
  if (job.status === 'running' || job.status === 'queued') {
    job.pauseRequested = true;
    job.status = 'paused';
    await job.save();
  }
  return job;
}

export async function resumeJobDoc(job, { approvalDecision = undefined, approvalId = null } = {}) {
  // Conditional (Cycle 16 stop-wins, gate-resume fix): a paused job
  // (balance/user resume) or a job waiting on THIS gate card
  // (connect/vault/approval decision) resumes exactly once. The gate
  // decision is persisted in the same atomic update that re-queues,
  // so it can never be lost between "card answered" and "turn woke"
  // (the old unconditional save() did both; a paused-only condition
  // silently dropped both). A cancelled/done job, a job waiting on
  // sub-agents, or a job waiting on a DIFFERENT card is never
  // resurrected/woken by a racing resume. payload.pausedByUser is
  // deliberately kept: a gate answered while user-paused wakes only
  // to consume the decision and checkpoint as paused-by-user before
  // any LLM/tool spend (deterministic drain), then resumeHunt owns it.
  const gateWait = approvalId
    ? {
      status: 'waiting',
      $or: [
        { 'waitingFor.approvalId': approvalId },
        // Legacy gate waits recorded no approvalId — but a wait on
        // sub-agents is not a gate wait and must never wake here.
        { 'waitingFor.approvalId': null, 'waitingFor.subagents': { $exists: false } },
        { 'waitingFor.approvalId': { $exists: false }, 'waitingFor.subagents': { $exists: false } },
      ],
    }
    : null;
  const updated = await Job.findOneAndUpdate(
    {
      _id: job._id,
      cancelRequested: { $ne: true },
      $or: [{ status: 'paused' }, ...(gateWait ? [gateWait] : [])],
    },
    {
      $set: {
        status: 'queued', pauseRequested: false, cancelRequested: false,
        waitingFor: null,
        runAfter: new Date(), leaseOwner: null, leaseUntil: null,
        ...(approvalDecision !== undefined ? { 'payload.approvalDecision': approvalDecision } : {}),
      },
    },
    { returnDocument: 'after' },
  ).catch(() => null);
  return updated;
}

/** Checkpoint so a re-claimed job resumes mid-turn instead of starting over. */
export async function saveCheckpoint(job, data) {
  await Job.updateOne({ _id: job._id }, { $set: { 'payload.checkpoint': data } });
}

export async function loadCheckpoint(job) {
  const fresh = await Job.findById(job._id).lean();
  return fresh?.payload?.checkpoint ?? null;
}

// ---- claiming ---------------------------------------------------------------

// ---- global hunt queue ------------------------------------------------------
//
// MAX_CONCURRENT_HUNTS caps how many HUNTS run at once on the whole server
// (one by default). A hunt = a top-level agent turn (kind 'turn', depth 0).
// Everything else — sub-agents of the running hunt, exports, deliveries — is
// not limited, otherwise a hunt waiting on its own sub-agent would deadlock.
//
// A hunt holds its slot while it runs and while it waits for its own
// sub-agents. A hunt waiting for the USER (approval card, Secure Vault card)
// gives the slot back, so one unanswered card can never block everybody;
// when the user answers, it goes back to the front of the line because its
// place (`queuedAt`) never changes.

const HUNT = { kind: 'turn', depth: { $in: [0, null] } };

function huntLimit() {
  return Math.max(0, Number(config.MAX_CONCURRENT_HUNTS) || 0);
}

/** Hunts currently holding a slot. */
function slotHolderFilter() {
  return {
    ...HUNT,
    $or: [{ status: 'running' }, { status: 'waiting', 'waitingFor.subagents.0': { $exists: true } }],
  };
}

/** Queued hunts that are due, in line order (oldest first). */
function dueHuntsFilter(now) {
  return { ...HUNT, status: 'queued', runAfter: { $lte: now }, $or: [{ leaseUntil: null }, { leaseUntil: { $lt: now } }] };
}

/** Same as claim condition for unlimited jobs. */
function claimSet(ownerId, now) {
  return { $set: { status: 'running', leaseOwner: ownerId, leaseUntil: new Date(Date.now() + config.JOB_LEASE_MS), startedAt: now, queuePosition: null }, $inc: { attempts: 1 } };
}

/**
 * Atomically claims the next due job (lease = ownership).
 * Also re-claims a `running` job whose lease expired — that is how a crashed
 * worker's job is resumed by another worker, from its last checkpoint.
 * Hunts only start while a hunt slot is free, oldest first (see above).
 */
export async function claimNext(ownerId) {
  const now = new Date();
  const limit = huntLimit();
  const queuedDue = [
    { status: 'queued', runAfter: { $lte: now }, leaseUntil: null },
    { status: 'queued', runAfter: { $lte: now }, leaseUntil: { $lt: now } },
  ];

  // 1. Crash recovery (already holds its slot) and every non-hunt job.
  const other = await Job.findOneAndUpdate(
    {
      $or: [
        { status: 'running', leaseUntil: { $lt: now } },
        ...queuedDue.map((q) => (limit ? { ...q, $nor: [{ kind: 'turn', depth: { $in: [0, null] } }] } : q)),
      ],
    },
    claimSet(ownerId, now),
    { sort: { runAfter: 1 }, returnDocument: 'after' },
  );
  if (other || !limit) return other;

  // 2. The next hunt in line, if a slot is free.
  if ((await Job.countDocuments(slotHolderFilter())) >= limit) return null;
  const job = await Job.findOneAndUpdate(dueHuntsFilter(now), claimSet(ownerId, now), { sort: { queuedAt: 1, createdAt: 1 }, returnDocument: 'after' });
  if (!job) return null;

  // Two workers can both see a free slot at the same moment. Keep the claim
  // only if this hunt is among the first `limit` holders in line order;
  // otherwise hand it straight back (it keeps its place in the queue).
  const holders = await Job.find(slotHolderFilter(), { _id: 1 }).sort({ queuedAt: 1, createdAt: 1 }).limit(limit).lean();
  if (holders.some((h) => String(h._id) === String(job._id))) return job;
  await Job.updateOne(
    { _id: job._id, leaseOwner: ownerId, status: 'running' },
    { $set: { status: 'queued', leaseOwner: null, leaseUntil: null, startedAt: null }, $inc: { attempts: -1 } },
  );
  return null;
}

/**
 * Tells every waiting hunt where it stands: a `status` event
 * "Queued — position N" in its event log (live SSE + step card), only when
 * the number changes. Runs on every worker tick, so it also catches up after
 * a restart, a cancel or a finished hunt. Positions count hunts in line
 * ahead of you, so the next hunt to start is always position 1.
 */
export async function refreshQueuePositions() {
  const limit = huntLimit();
  if (!limit) return 0;
  const now = new Date();
  const line = await Job.find(dueHuntsFilter(now), { userId: 1, chatId: 1, queuePosition: 1 }).sort({ queuedAt: 1, createdAt: 1 }).limit(500).lean();
  if (!line.length) return 0;
  const free = Math.max(0, limit - (await Job.countDocuments(slotHolderFilter())));
  let emitted = 0;
  for (let i = 0; i < line.length; i += 1) {
    const job = line[i];
    if (i < free) continue; // starts on this tick; no point announcing a queue
    const position = i + 1 - free;
    if (job.queuePosition === position) continue;
    const res = await Job.updateOne({ _id: job._id, status: 'queued' }, { $set: { queuePosition: position } });
    if (!res.modifiedCount || !job.chatId) continue;
    const { appendEvent } = await import('../storage/eventLog.js');
    await appendEvent(String(job.userId), job.chatId, 'status', {
      state: 'queued',
      label: `Queued — position ${position}`,
      action: 'queue',
      queue: { position, ahead: position - 1 },
    }).catch((err) => logger.warn({ err: err.message }, 'queue status failed'));
    emitted += 1;
  }
  return emitted;
}

async function heartbeat(jobId, ownerId) {
  await Job.updateOne({ _id: jobId, leaseOwner: ownerId, status: 'running' }, { $set: { leaseUntil: new Date(Date.now() + config.JOB_LEASE_MS) } });
  await renewSpawnSlots(jobId);
}

// ---- worker loop ------------------------------------------------------------

/**
 * Runs jobs forever. `handlers` maps job kind -> async (job) => result.
 * A handler that throws marks the job failed (after 3 attempts it stays failed).
 * `waiting` jobs are left alone — an approval/vault decision re-queues them.
 */
export function runWorkerLoop(handlers, { ownerId = `worker-${crypto.randomBytes(4).toString('hex')}`, pollMs = 1000, concurrency = config.WORKER_CONCURRENCY } = {}) {
  let stopped = false;
  const active = new Set();

  let filling = false;

  /** Claims due jobs until the worker is full, then updates queue positions. */
  async function fill() {
    if (stopped || filling) return;
    filling = true;
    try {
      // Wake parents whose awaited sub-agents all finished (delivery
      // race: result delivered before waitingFor was recorded).
      const waitingParents = await Job.find(
        { status: 'waiting', 'waitingFor.subagents.0': { $exists: true } },
        { waitingFor: 1 },
      ).limit(50).lean().catch(() => []);
      for (const parent of waitingParents) {
        const ids = parent.waitingFor?.subagents ?? [];
        if (!ids.length) continue;
        const pending = await Job.countDocuments({
          _id: { $in: ids }, status: { $in: ['queued', 'running', 'waiting'] },
        }).catch(() => 1);
        if (!pending) {
          await Job.updateOne(
            { _id: parent._id, status: 'waiting' },
            { $set: { status: 'queued', waitingFor: null, runAfter: new Date(), leaseOwner: null, leaseUntil: null } },
          ).catch(() => null);
        }
      }
      while (active.size < concurrency) {
        const job = await claimNext(ownerId);
        if (!job) break;
        active.add(String(job._id));
        runOne(job).finally(() => {
          active.delete(String(job._id));
          // A hunt finished: start the next one in line now, not on the next poll.
          fill();
        });
      }
      await refreshQueuePositions();
    } catch (err) {
      logger.warn({ err: err.message }, 'worker tick failed');
    } finally {
      filling = false;
    }
  }

  async function tick() {
    if (stopped) return;
    await fill();
    if (!stopped) setTimeout(tick, pollMs);
  }

  async function runOne(job) {
    const beat = setInterval(() => heartbeat(job._id, ownerId).catch(() => {}), Math.max(5000, config.JOB_LEASE_MS / 3));
    try {
      const handler = handlers[job.kind];
      if (!handler) throw new Error(`No handler for job kind ${job.kind}`);
      const fresh = await Job.findById(job._id);
      if (!fresh || fresh.cancelRequested) return;
      // Every AI call this job makes is metered to its user (see services/metering.js).
      // Parent turn = workers (it executes); manager spend is only the
      // semantic-review call, tagged explicitly there (Cycle 16).
      const role = fresh.kind === 'subagent'
        ? (fresh.payload?.worker?.lane === 'verify' ? 'verify' : 'workers')
        : fresh.kind === 'turn' ? 'workers' : 'other';
      const result = await runMetered({ userId: String(fresh.userId), chatId: fresh.chatId ?? null, jobId: String(fresh._id), kind: fresh.kind, role, free: Boolean(fresh.payload?.freeTurn) }, () => handler(fresh));
      // Stop wins (Cycle 16): a job cancelled while its handler ran
      // stays cancelled — completion never overwrites the stop.
      const done = await Job.updateOne(
        { _id: job._id, status: { $nin: ['cancelled', 'done'] }, cancelRequested: { $ne: true } },
        { $set: { status: 'done', result: result ?? null, finishedAt: new Date(), leaseOwner: null, leaseUntil: null } },
      );
      if (done.modifiedCount) await releaseSpawnSlots(String(job._id));
    } catch (err) {
      const fresh = await Job.findById(job._id).lean();
      if (fresh?.status === 'done') return; // the handler finished and already released the job; a throw in its post-done bookkeeping must not resurrect it as failed or queued
      if (err?.waiting) {
        // Paused for a user decision (approval/vault) or for a sub-agent.
        // This is never a failure: leave the job alone — except when every
        // awaited sub-agent already finished before this turn paused (the
        // sub-agent delivered its result while the parent was still running,
        // so nobody re-queued it yet). Then resume now instead of waiting
        // forever. Always release this run's lease, so whichever side
        // re-queues the job (this turn or the sub-agent) leaves it
        // immediately claimable instead of stuck behind a 60 s lease.
        await Job.updateOne({ _id: job._id, leaseOwner: ownerId }, { $set: { leaseOwner: null, leaseUntil: null } });
        // The card was answered (or the user wrote again) while this turn was
        // still pausing: nobody else will wake it, so carry on now.
        if (fresh?.status === 'waiting' && (fresh.payload?.approvalDecision || fresh.payload?.pendingInputs?.length)) {
          await Job.updateOne({ _id: job._id, status: 'waiting' }, { $set: { status: 'queued', waitingFor: null, runAfter: new Date(), leaseOwner: null, leaseUntil: null } });
          import('./agent.js').then((m) => m.kickInlineWorker()).catch(() => {});
          return;
        }
        if (fresh?.status === 'waiting' && Array.isArray(fresh.waitingFor?.subagents) && fresh.waitingFor.subagents.length) {
          const pending = await Job.countDocuments({ _id: { $in: fresh.waitingFor.subagents }, status: { $in: ['queued', 'running', 'waiting'] } });
          if (!pending) {
            await Job.updateOne({ _id: job._id }, { $set: { status: 'queued', waitingFor: null, runAfter: new Date(), leaseOwner: null, leaseUntil: null } });
          }
        }
        return;
      }
      if (fresh?.status === 'waiting') return; // handler paused for a user decision; leave it
      // Hunter-depth round: a hunt that paused for balance is left `paused`
      // (resumable from its checkpoint), never retried and never failed.
      if (err?.code === 'hunt_paused_balance' || err?.code === 'hunt_paused_gate' || err?.code === 'hunt_paused_user' || fresh?.status === 'paused') {
        // Stop wins: a cancelled job never flips back to paused.
        await Job.updateOne(
          { _id: job._id, status: { $nin: ['cancelled', 'done'] }, cancelRequested: { $ne: true } },
          { $set: { status: 'paused', leaseOwner: null, leaseUntil: null } },
        );
        logger.info({ jobId: String(job._id) }, err?.code === 'hunt_paused_gate' ? 'hunt paused on gate' : 'hunt paused for balance');
        return;
      }
      if (fresh?.cancelRequested) {
        await Job.updateOne({ _id: job._id }, { $set: { status: 'cancelled', finishedAt: new Date() } });
        await releaseSpawnSlots(String(job._id));
        // Terminal child: wake the parent with a synthetic failed result
        // (Cycle 8) — waitingFor.subagents must never hang on a dead child.
        if (fresh.kind === 'subagent' && fresh.parentJobId) {
          await import('./agent.js').then((m) => m.deliverSubagentFailure(fresh, new Error('cancelled'))).catch(() => null);
        }
        return;
      }
      const attempts = (fresh?.attempts ?? 1) + 1;
      // Out of tokens / over budget: retrying would only fail again.
      if (attempts >= 3 || err?.code === 'budget_exceeded' || err?.noRetry) {
        await Job.updateOne(
          { _id: job._id, status: { $nin: ['cancelled', 'done'] } },
          { $set: { status: 'failed', error: { message: String(err.message ?? err).slice(0, 500) }, finishedAt: new Date(), leaseOwner: null, leaseUntil: null } },
        );
        await releaseSpawnSlots(String(job._id));
        if (fresh?.kind === 'subagent' && fresh.parentJobId) {
          await import('./agent.js').then((m) => m.deliverSubagentFailure(fresh, err)).catch(() => null);
        }
      } else {
        // Transient failure: re-queue with backoff so a restart resumes from the checkpoint.
        await Job.updateOne({ _id: job._id }, { $set: { status: 'queued', runAfter: new Date(Date.now() + attempts * 5000), leaseOwner: null, leaseUntil: null }, $inc: { attempts: 1 } });
      }
      logger.warn({ err: err.message, jobId: String(job._id) }, 'job failed');
    } finally {
      clearInterval(beat);
    }
  }

  tick();
  return {
    stop() {
      stopped = true;
    },
    /** Runs one claim cycle immediately (used right after a job is enqueued). */
    kick() {
      fill();
    },
  };
}

/** Read-only numbers for Admin -> Server health. */
export async function queueHealth() {
  const now = new Date();
  const [running, queued, failedToday] = await Promise.all([
    Job.countDocuments(slotHolderFilter()),
    Job.countDocuments(dueHuntsFilter(now)),
    Job.countDocuments({ ...HUNT, status: 'failed', updatedAt: { $gte: new Date(Date.now() - 86_400_000) } }),
  ]);
  return { huntsRunning: running, huntsQueued: queued, huntsFailed24h: failedToday, maxConcurrentHunts: huntLimit() };
}
