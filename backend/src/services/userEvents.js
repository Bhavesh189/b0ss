/**
 * Per-user live event stream (cross-device sync).
 *
 * Anything that changes what another open device should show is published
 * here: hunts created / renamed / deleted / updated, new messages in any hunt,
 * a hunt starting to run, settings changes. A device subscribes once to
 * GET /v1/events/stream and keeps its sidebar, open hunt and settings in sync.
 *
 * Events live in Mongo (small, TTL'd collection) with a per-user increasing
 * `seq`, so:
 *  - a reconnecting device resumes with ?after=<seq> and misses nothing;
 *  - it works when the job worker runs in a separate process (the stream
 *    polls Mongo; same-process publishes also wake it instantly).
 * Only metadata the user's own devices already show is stored: chat objects
 * and messages are the user's own data, sent only to the same account.
 */
import { EventEmitter } from 'node:events';
import { mongoose, Schema } from '../db/mongo.js';
import { logger } from '../lib/logger.js';

const RETENTION_SECONDS = 2 * 24 * 3600; // a device offline longer than this just refetches
const POLL_MS = 1500;
const HEARTBEAT_MS = 20000;
const MAX_STREAMS_PER_USER = 8;

const eventSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    seq: { type: Number, required: true },
    type: { type: String, required: true },
    data: { type: Schema.Types.Mixed, default: {} },
    createdAt: { type: Date, default: Date.now },
  },
  { minimize: false, versionKey: false },
);
eventSchema.index({ userId: 1, seq: 1 }, { unique: true });
eventSchema.index({ createdAt: 1 }, { expireAfterSeconds: RETENTION_SECONDS });
export const UserEvent = mongoose.models.UserEvent || mongoose.model('UserEvent', eventSchema);

const counterSchema = new Schema({ _id: Schema.Types.ObjectId, seq: { type: Number, default: 0 } }, { versionKey: false });
const UserEventCounter = mongoose.models.UserEventCounter || mongoose.model('UserEventCounter', counterSchema);

const bus = new EventEmitter();
bus.setMaxListeners(0);
const openStreams = new Map(); // userId -> count

/**
 * Publishes one event to every device of this user. Never throws: sync is a
 * convenience and must not fail the action that triggered it.
 */
export async function publishUserEvent(userId, type, data = {}) {
  try {
    const counter = await UserEventCounter.findOneAndUpdate(
      { _id: userId },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: 'after' },
    ).lean();
    const event = await UserEvent.create({ userId, seq: counter.seq, type, data });
    bus.emit(String(userId), { seq: event.seq, type, data });
    return event.seq;
  } catch (err) {
    logger.debug({ err: err.message, type }, 'user event publish failed');
    return null;
  }
}

export async function latestUserSeq(userId) {
  const c = await UserEventCounter.findById(userId).lean();
  return c?.seq ?? 0;
}

export async function readUserEvents(userId, afterSeq, limit = 500) {
  return UserEvent.find({ userId, seq: { $gt: afterSeq } }).sort({ seq: 1 }).limit(limit).lean();
}

/**
 * Streams this user's events as SSE. `afterSeq` resumes after a known seq; when
 * absent, starts at "now" (the client just loaded fresh data). The first frame
 * is `hello` with the current seq. If the client is too far behind (events
 * already expired) it gets `resync` and should refetch.
 */
export async function streamUserEvents(userId, afterSeq, res) {
  const key = String(userId);
  const open = openStreams.get(key) ?? 0;
  if (open >= MAX_STREAMS_PER_USER) {
    res.status(429).json({ error: { code: 'rate_limited', message: 'Too many open sync streams' } });
    return;
  }
  openStreams.set(key, open + 1);

  let closed = false;
  let cursor = 0;
  let pumping = false;
  let again = false;
  let poll = null;
  let beat = null;
  let onLocal = null;

  // Cleanup is registered before any await: a client that disconnects
  // during setup, or a DB error while setting up, must free the slot —
  // otherwise 8 failed opens lock the user out with 429 until restart
  // and the poll/heartbeat intervals leak for the life of the process.
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (onLocal) bus.off(key, onLocal);
    if (poll) clearInterval(poll);
    if (beat) clearInterval(beat);
    const n = (openStreams.get(key) ?? 1) - 1;
    if (n <= 0) openStreams.delete(key);
    else openStreams.set(key, n);
  };
  res.on('close', cleanup);

  const write = (type, data, seq) => {
    if (closed || res.writableEnded) return;
    try {
      res.write(`event: ${type}\n`);
      // seq last: event data must never override the resume cursor.
      res.write(`data: ${JSON.stringify({ ...data, seq })}\n\n`);
    } catch {
      cleanup();
    }
  };

  let latest;
  let resync = false;
  try {
    latest = await latestUserSeq(userId);
    if (afterSeq === null || afterSeq === undefined || Number.isNaN(afterSeq)) {
      cursor = latest;
    } else {
      cursor = Math.min(afterSeq, latest);
      const oldest = await UserEvent.findOne({ userId }).sort({ seq: 1 }).lean();
      // Missed events that already expired: tell the client to refetch everything.
      if (cursor < latest && (!oldest || oldest.seq > cursor + 1)) {
        resync = true;
        cursor = latest;
      }
    }
  } catch (err) {
    cleanup();
    throw err;
  }
  if (closed) return; // disconnected during setup; slot already freed
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  if (closed) return; // close raced the headers; cleanup already ran
  if (resync) write('resync', {}, latest);
  write('hello', { latest }, cursor);
  if (closed) return; // a failed first write already cleaned up

  const pump = async () => {
    if (closed) return;
    if (pumping) {
      again = true;
      return;
    }
    pumping = true;
    try {
      do {
        again = false;
        const events = await readUserEvents(userId, cursor);
        for (const e of events) {
          write(e.type, e.data ?? {}, e.seq);
          cursor = Math.max(cursor, e.seq);
        }
      } while (again && !closed);
    } catch (err) {
      logger.debug({ err: err.message }, 'user event pump failed');
    } finally {
      pumping = false;
    }
  };

  onLocal = () => pump();
  bus.on(key, onLocal);
  poll = setInterval(pump, POLL_MS);
  beat = setInterval(() => {
    if (!closed && !res.writableEnded) {
      try {
        res.write(': ping\n\n');
      } catch {
        cleanup();
      }
    }
  }, HEARTBEAT_MS);
  pump();
}

/** Removes a user's sync events (Reset B0SS / account deletion). */
export async function deleteUserEvents(userId) {
  await Promise.all([UserEvent.deleteMany({ userId }), UserEventCounter.deleteOne({ _id: userId })]);
}
