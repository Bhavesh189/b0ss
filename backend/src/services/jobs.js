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
import { Job } from '../db/models/ops.js';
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

export async function cancelJobsForChat(userId, chatId) {
  const res = await Job.updateMany(
    { userId, chatId, status: { $in: ['queued', 'running', 'waiting', 'paused'] } },
    { $set: { status: 'cancelled', cancelRequested: true, finishedAt: new Date() } },
  );
  return res.modifiedCount;
}

export async function cancelJob(userId, jobId) {
  const job = await getJob(userId, jobId);
  if (['done', 'failed', 'cancelled'].includes(job.status)) return job;
  job.status = 'cancelled';
  job.cancelRequested = true;
  job.finishedAt = new Date();
  await job.save();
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

export async function resumeJobDoc(job) {
  job.status = 'queued';
  job.pauseRequested = false;
  job.cancelRequested = false;
  job.runAfter = new Date();
  job.leaseOwner = null;
  job.leaseUntil = null;
  await job.save();
  return job;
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

/**
 * Atomically claims the next due job (lease = ownership).
 * Also re-claims a `running` job whose lease expired — that is how a crashed
 * worker's job is resumed by another worker, from its last checkpoint.
 */
export async function claimNext(ownerId) {
  const now = new Date();
  return Job.findOneAndUpdate(
    {
      $or: [
        { status: 'queued', runAfter: { $lte: now }, leaseUntil: null },
        { status: 'queued', runAfter: { $lte: now }, leaseUntil: { $lt: now } },
        { status: 'running', leaseUntil: { $lt: now } },
      ],
    },
    { $set: { status: 'running', leaseOwner: ownerId, leaseUntil: new Date(Date.now() + config.JOB_LEASE_MS), startedAt: now }, $inc: { attempts: 1 } },
    { sort: { runAfter: 1 }, new: true },
  );
}

async function heartbeat(jobId, ownerId) {
  await Job.updateOne({ _id: jobId, leaseOwner: ownerId, status: 'running' }, { $set: { leaseUntil: new Date(Date.now() + config.JOB_LEASE_MS) } });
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

  async function tick() {
    if (stopped) return;
    try {
      while (active.size < concurrency) {
        const job = await claimNext(ownerId);
        if (!job) break;
        active.add(String(job._id));
        runOne(job).finally(() => active.delete(String(job._id)));
      }
    } catch (err) {
      logger.warn({ err: err.message }, 'worker tick failed');
    }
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
      const result = await runMetered({ userId: String(fresh.userId), chatId: fresh.chatId ?? null, jobId: String(fresh._id), kind: fresh.kind, free: Boolean(fresh.payload?.freeTurn) }, () => handler(fresh));
      await Job.updateOne(
        { _id: job._id },
        { $set: { status: 'done', result: result ?? null, finishedAt: new Date(), leaseOwner: null, leaseUntil: null } },
      );
    } catch (err) {
      const fresh = await Job.findById(job._id).lean();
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
        if (fresh?.status === 'waiting' && Array.isArray(fresh.waitingFor?.subagents) && fresh.waitingFor.subagents.length) {
          const pending = await Job.countDocuments({ _id: { $in: fresh.waitingFor.subagents }, status: { $in: ['queued', 'running', 'waiting'] } });
          if (!pending) {
            await Job.updateOne({ _id: job._id }, { $set: { status: 'queued', waitingFor: null, runAfter: new Date(), leaseOwner: null, leaseUntil: null } });
          }
        }
        return;
      }
      if (fresh?.status === 'waiting') return; // handler paused for a user decision; leave it
      if (fresh?.cancelRequested) {
        await Job.updateOne({ _id: job._id }, { $set: { status: 'cancelled', finishedAt: new Date() } });
        return;
      }
      const attempts = (fresh?.attempts ?? 1) + 1;
      // Out of tokens / over budget: retrying would only fail again.
      if (attempts >= 3 || err?.code === 'budget_exceeded' || err?.noRetry) {
        await Job.updateOne({ _id: job._id }, { $set: { status: 'failed', error: { message: String(err.message ?? err).slice(0, 500) }, finishedAt: new Date(), leaseOwner: null, leaseUntil: null } });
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
      if (!stopped) tick();
    },
  };
}
