/**
 * B0SS calls the user ("call me when you find a bug", "call me at 7pm").
 *
 * An incoming call is a small Mongo row (cross-process: the agent runs in the
 * worker, the answer comes through the API):
 *
 *   waiting  -> asked for "on_event" (finding / done), not ringing yet
 *   ringing  -> every open tab of the user shows the incoming-call screen
 *   answered -> the user picked up; the next call started with ?ring=<id>
 *               speaks `update` first (claimed once)
 *   declined / missed / replied -> a missed-call note + the update is posted
 *               into the hunt as a B0SS message, so nothing is lost
 *   cancelled -> the request was dropped (hunt deleted, replaced)
 *
 * Delivery: the per-user live event stream (`call_ringing` /
 * `call_ring_ended`), plus Web Push where the browser subscribed (tab closed).
 * Time-based calls reuse the scheduler's one-time reminder: at that time the
 * agent wakes up in the hunt, checks where things stand and calls with a
 * fresh update. Calls need balance like any message; without it the update
 * is sent as a chat message instead of ringing.
 */
import { config } from '../config/env.js';
import { errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { id } from '../lib/crypto.js';
import { isAllowedPushEndpoint } from '../lib/pushEndpoint.js';
import { mongoose, Schema } from '../db/mongo.js';
import { publishUserEvent } from './userEvents.js';

export const RING_EVENTS = ['finding', 'done'];
const MAX_WAITING_PER_USER = 10;
const REASON_MAX = 160;
const UPDATE_MAX = 1200;

const ringSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    rid: { type: String, required: true, unique: true },
    chatId: { type: String, default: null },
    reason: { type: String, default: '' },
    update: { type: String, default: '' },
    event: { type: String, default: null }, // waiting rows: 'finding' | 'done'
    status: { type: String, required: true },
    expiresAt: { type: Date, default: null }, // ringing rows: missed after this
    claimedByCall: { type: String, default: null }, // the voice call that spoke the update
    retryUsed: { type: Boolean, default: false }, // a missed callback got its one retry
    createdByJobId: { type: Schema.Types.ObjectId, default: null },
    createdAt: { type: Date, default: Date.now },
    endedAt: { type: Date, default: null },
  },
  { minimize: false, versionKey: false },
);
ringSchema.index({ userId: 1, status: 1 });
ringSchema.index({ status: 1, expiresAt: 1 });
export const RingCall = mongoose.models.RingCall || mongoose.model('RingCall', ringSchema);

const pushSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    endpoint: { type: String, required: true, unique: true },
    keys: { p256dh: String, auth: String },
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false },
);
pushSchema.index({ userId: 1 });
export const PushSubscription = mongoose.models.PushSubscription || mongoose.model('PushSubscription', pushSchema);

const clean = (text, max) => String(text ?? '').replace(/\s+\n/g, '\n').trim().slice(0, max);

export function toRing(row) {
  return {
    id: row.rid,
    chatId: row.chatId,
    reason: row.reason,
    update: row.update,
    event: row.event,
    status: row.status,
    expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
    createdAt: new Date(row.createdAt).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Web Push (optional; only with VAPID keys set)
// ---------------------------------------------------------------------------

export const pushConfigured = () => Boolean(config.VAPID_PUBLIC_KEY && config.VAPID_PRIVATE_KEY);

let webpush = null;
async function pushLib() {
  if (!webpush) {
    webpush = await import('web-push');
    webpush.setVapidDetails(config.VAPID_SUBJECT, config.VAPID_PUBLIC_KEY, config.VAPID_PRIVATE_KEY);
  }
  return webpush;
}

/** Test hook: replaces the push sender. */
let pushSender = null;
export function setPushSender(fn) {
  pushSender = fn;
}

export async function savePushSubscription(userId, { endpoint, keys }) {
  if (!pushConfigured()) throw errors.validation('Push notifications are not set up on this server', { field: 'endpoint' });
  // Only real browser push services: the server POSTs a VAPID-signed
  // payload to this URL, so an arbitrary https host would be an SSRF
  // lever aimed wherever the subscriber points it.
  if (!isAllowedPushEndpoint(endpoint)) throw errors.validation('Not a valid push endpoint', { field: 'endpoint' });
  const count = await PushSubscription.countDocuments({ userId });
  if (count >= 10) await PushSubscription.findOneAndDelete({ userId }, { sort: { createdAt: 1 } });
  await PushSubscription.updateOne({ endpoint }, { $set: { userId, keys: { p256dh: keys.p256dh, auth: keys.auth }, createdAt: new Date() } }, { upsert: true });
}

export async function removePushSubscription(userId, endpoint) {
  await PushSubscription.deleteOne({ userId, endpoint });
}

/** Sends one notification to every subscribed browser of the user. Never throws. */
async function pushToUser(userId, payload) {
  if (!pushConfigured() && !pushSender) return 0;
  const subs = await PushSubscription.find({ userId }).lean().catch(() => []);
  let sent = 0;
  for (const sub of subs) {
    // Rows stored before the allowlist existed get the same check at
    // send time — and are dropped so they are not re-checked forever.
    if (!isAllowedPushEndpoint(sub.endpoint)) {
      await PushSubscription.deleteOne({ _id: sub._id }).catch(() => {});
      continue;
    }
    try {
      if (pushSender) await pushSender(sub, payload);
      else {
        const lib = await pushLib();
        await lib.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, JSON.stringify(payload), { TTL: config.RING_TIMEOUT_SEC, urgency: 'high', topic: 'b0ss-call' });
      }
      sent += 1;
    } catch (err) {
      // Gone / expired subscription: forget it
      if (err?.statusCode === 404 || err?.statusCode === 410) await PushSubscription.deleteOne({ _id: sub._id }).catch(() => {});
      else logger.debug({ err: err?.message }, 'push send failed');
    }
  }
  return sent;
}

// ---------------------------------------------------------------------------
// Ringing
// ---------------------------------------------------------------------------

async function postToHunt(userId, chatId, content, via) {
  if (!chatId || !content) return null;
  try {
    const { addMessage, touchChat } = await import('./chats.js');
    const msg = await addMessage(userId, chatId, { role: 'assistant', content, meta: { via } });
    await touchChat(userId, chatId, { preview: content.replace(/\s+/g, ' ').trim().slice(0, 120) });
    return msg;
  } catch (err) {
    logger.debug({ err: err.message }, 'posting a call note to the hunt failed');
    return null;
  }
}

/**
 * Rings every open tab of the user now. Without balance (or with a call
 * already ringing) it does not ring: the update goes into the hunt as a
 * message instead. Returns { delivered: 'ringing' | 'message', ring? }.
 */
export async function ringUser(userId, { chatId = null, reason, update = '' }, { now = new Date(), createdByJobId = null } = {}) {
  const why = clean(reason, REASON_MAX) || 'Update from B0SS';
  const text = clean(update, UPDATE_MAX);
  const { assertCanReply } = await import('./messageGate.js');
  try {
    await assertCanReply(userId);
  } catch {
    await postToHunt(userId, chatId, text ? `${why}\n\n${text}` : why, 'call_no_balance');
    return { delivered: 'message', note: 'No balance for a call: the update was sent as a chat message instead.' };
  }
  await sweepRings({ now, userId });
  const busy = await RingCall.findOne({ userId, status: 'ringing' }).lean();
  if (busy) {
    await postToHunt(userId, chatId, text ? `${why}\n\n${text}` : why, 'call_busy');
    return { delivered: 'message', note: 'A call is already ringing: this update was sent as a chat message.' };
  }
  const row = await RingCall.create({
    userId,
    rid: id('ring'),
    chatId,
    reason: why,
    update: text,
    status: 'ringing',
    expiresAt: new Date(now.getTime() + config.RING_TIMEOUT_SEC * 1000),
    createdByJobId,
    createdAt: now,
  });
  const ring = toRing(row);
  await publishUserEvent(userId, 'call_ringing', { call: ring });
  await pushToUser(userId, { type: 'call', id: ring.id, chatId, reason: why, expiresAt: ring.expiresAt });
  return { delivered: 'ringing', ring };
}

/**
 * What the agent's call_user tool does. when:
 *   now      -> ring right away (e.g. it just confirmed a finding)
 *   at       -> one-time reminder: the agent wakes up then and calls with a fresh update
 *   on_event -> wait for a finding in this hunt / this hunt's work finishing
 */
export async function requestCall(userId, { chatId, reason, update, when = 'now', at, inMinutes, event }, { createdByJobId = null, now = new Date() } = {}) {
  const why = clean(reason, REASON_MAX);
  if (!why) throw errors.validation('reason is required', { field: 'reason' });
  if (when === 'now') return ringUser(userId, { chatId, reason: why, update }, { now, createdByJobId });
  if (when === 'at') {
    const { createReminder } = await import('./scheduler.js');
    const note = `CALL THE USER NOW (they asked you to call them about: ${why}). Check where things stand, then use call_user with when "now", reason "${why}" and a short spoken update in their language.`;
    const reminder = await createReminder(userId, { note, at, inMinutes, chatId, createdByJobId }, now);
    return { delivered: 'scheduled', at: reminder.nextRunAt, reminderId: reminder.id };
  }
  if (when === 'on_event') {
    if (!RING_EVENTS.includes(event)) throw errors.validation(`event must be one of: ${RING_EVENTS.join(', ')}`, { field: 'event' });
    if (!chatId) throw errors.validation('A call on an event needs a hunt', { field: 'chatId' });
    const waiting = await RingCall.countDocuments({ userId, status: 'waiting' });
    if (waiting >= MAX_WAITING_PER_USER) throw errors.validation(`Up to ${MAX_WAITING_PER_USER} call requests can wait at once`, { field: 'event' });
    // One request per hunt and event: asking again just updates the reason.
    const row = await RingCall.findOneAndUpdate(
      { userId, chatId, event, status: 'waiting' },
      { $set: { reason: why }, $setOnInsert: { rid: id('ring'), update: '', createdByJobId, createdAt: now } },
      { upsert: true, returnDocument: 'after' },
    );
    return { delivered: 'waiting', ring: toRing(row) };
  }
  throw errors.validation('when must be now, at or on_event', { field: 'when' });
}

/**
 * A hunt event happened (finding confirmed, work finished): rings for the
 * matching waiting request, if any. Never throws.
 */
export async function fireRingEvent(userId, chatId, event, update) {
  try {
    const row = await RingCall.findOneAndUpdate({ userId, chatId, event, status: 'waiting' }, { $set: { status: 'cancelled', endedAt: new Date() } }, { returnDocument: 'after' });
    if (!row) return null;
    return await ringUser(userId, { chatId, reason: row.reason, update });
  } catch (err) {
    logger.debug({ err: err.message }, 'ring on hunt event failed');
    return null;
  }
}

async function endRing(userId, rid, status, now = new Date()) {
  const row = await RingCall.findOneAndUpdate({ userId, rid, status: 'ringing' }, { $set: { status, endedAt: now } }, { returnDocument: 'after' });
  if (!row) return null;
  await publishUserEvent(userId, 'call_ring_ended', { id: rid, status });
  return row;
}

function missedNote(row, status) {
  const head = status === 'replied' ? `B0SS called about: ${row.reason}` : `Missed call from B0SS: ${row.reason}`;
  return row.update ? `${head}\n\n${row.update}` : head;
}

/** The user picked up. The call they start with ?ring=<id> speaks the update first. */
export async function answerRing(userId, rid, { now = new Date() } = {}) {
  const row = await RingCall.findOneAndUpdate(
    { userId, rid, status: 'ringing', expiresAt: { $gt: now } },
    { $set: { status: 'answered', endedAt: now } },
    { returnDocument: 'after' },
  );
  if (!row) throw errors.conflict('This call is over', 'call_over');
  await publishUserEvent(userId, 'call_ring_ended', { id: rid, status: 'answered' });
  return toRing(row);
}

/** Decline (or "Send a message"): the note + update land in the hunt. */
export async function declineRing(userId, rid, { replied = false, now = new Date() } = {}) {
  const status = replied ? 'replied' : 'declined';
  const row = await endRing(userId, rid, status, now);
  if (!row) {
    const done = await RingCall.findOne({ userId, rid }).lean();
    if (!done) throw errors.notFound('Call');
    return toRing(done); // already over (answered elsewhere / missed): nothing more to do
  }
  await postToHunt(userId, row.chatId, missedNote(row, status), 'missed_call');
  return toRing(row);
}

/** For a new voice call: the answered ring's update, claimed once. */
export async function claimRingOpening(userId, rid, callId) {
  const row = await RingCall.findOneAndUpdate({ userId, rid, status: 'answered', claimedByCall: null }, { $set: { claimedByCall: callId } }, { returnDocument: 'after' });
  if (!row) return null;
  return { chatId: row.chatId, opening: row.update || row.reason };
}

export async function listRinging(userId, { now = new Date() } = {}) {
  const rows = await RingCall.find({ userId, status: 'ringing', expiresAt: { $gt: now } }).sort({ createdAt: -1 }).lean();
  return rows.map(toRing);
}

/** Rings nobody answered in time become missed calls (note in the hunt). */
export async function sweepRings({ now = new Date(), userId = null } = {}) {
  const filter = { status: 'ringing', expiresAt: { $lte: now } };
  if (userId) filter.userId = userId;
  const due = await RingCall.find(filter).limit(50).lean();
  let missed = 0;
  for (const r of due) {
    const row = await endRing(r.userId, r.rid, 'missed', now);
    if (!row) continue;
    missed += 1;
    await postToHunt(String(row.userId), row.chatId, missedNote(row, 'missed'), 'missed_call');
    const { notify } = await import('./agentCore.js');
    await notify(String(row.userId), { type: 'missed_call', title: `Missed call from B0SS: ${row.reason}`, chatId: row.chatId }).catch(() => {});
    // Missed user-scheduled callback: try once more, 15 minutes later.
    // Non-callback rings, '(retry)' rings and already-retried rings are
    // never retried; a retry failure must never break the sweep.
    const reasonLower = String(row.reason ?? '').toLowerCase();
    if (reasonLower.startsWith('callback') && !reasonLower.includes('(retry)') && !row.retryUsed && row.chatId) {
      try {
        const { createReminder } = await import('./scheduler.js');
        const note = `CALL THE USER NOW — one retry of a missed callback about: ${row.reason}. Use call_user with when "now", reason "Callback (retry): ${row.reason}" and a short spoken update in their language.`;
        await createReminder(String(row.userId), { note, inMinutes: 15, chatId: row.chatId }, now);
        await RingCall.updateOne({ _id: row._id }, { $set: { retryUsed: true } });
      } catch (err) {
        logger.debug({ err: err.message }, 'missed-callback retry scheduling failed');
      }
    }
  }
  return missed;
}

export async function deleteUserRings(userId) {
  await RingCall.deleteMany({ userId });
  await PushSubscription.deleteMany({ userId });
}
