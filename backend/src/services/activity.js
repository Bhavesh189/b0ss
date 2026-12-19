/**
 * Activity log + admin analytics.
 *
 * A lightweight, metadata-only record of what happened and when, for the
 * Admin panel's Overview / Users / Activity tabs:
 *   signup, login (with method), logout, guest_created, guest_upgraded,
 *   google_linked, message_sent, hunt_started, hunt_finished, settings_changed
 *
 * Stored per event: userId, type, time, sign-in method, a coarse device label
 * ("Chrome on Android") and a tiny meta object (e.g. chatId, setting KEY
 * names, hunt outcome). Never message or chat contents, never secrets, never
 * IP addresses. Entries expire after ACTIVITY_RETENTION_DAYS (Mongo TTL).
 *
 * Per-user counters (loginCount, messageCount, huntCount, lastLoginAt,
 * lastActiveAt) live on the User document so they outlive the retention.
 * recordActivity() never throws: analytics must not break sign-in or chat.
 */
import { mongoose, Schema } from '../db/mongo.js';
import { User } from '../db/models/account.js';
import { config } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { safePictureUrl } from '../lib/pictureUrl.js';
import { csvCell } from '../lib/csv.js';

export { csvCell };

export const ACTIVITY_TYPES = [
  'signup',
  'login',
  'logout',
  'guest_created',
  'guest_upgraded',
  'google_linked',
  'message_sent',
  'hunt_started',
  'hunt_finished',
  'settings_changed',
  'admin_granted',
  'admin_revoked',
  'account_blocked',
  'account_unblocked',
  'account_deleted',
  'mode_changed',
  'governor_config',
  'payment_submitted',
  'payment_approved',
  'payment_rejected',
  'tokens_granted',
  'account_action',
];

export const LOGIN_METHODS = ['email', 'google', 'guest'];

const activitySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    type: { type: String, enum: ACTIVITY_TYPES, required: true },
    method: { type: String, enum: [...LOGIN_METHODS, null], default: null },
    device: { type: String, default: null, maxlength: 60 },
    meta: { type: Schema.Types.Mixed, default: undefined },
    at: { type: Date, default: () => new Date() },
  },
  { versionKey: false },
);
activitySchema.index({ at: 1 }, { expireAfterSeconds: Math.max(1, config.ACTIVITY_RETENTION_DAYS) * 86400 });
activitySchema.index({ userId: 1, at: -1 });
activitySchema.index({ type: 1, at: -1 });

export const ActivityEvent = mongoose.models.ActivityEvent || mongoose.model('ActivityEvent', activitySchema);

/** Keeps meta tiny and content-free: short scalar values only, known keys only.
 *  Applied on write AND on read (eventRow), so a torn stored meta can never
 *  reach a client raw: objects drop instead of "[object Object]", list
 *  entries keep only real strings, a junk mode never poses as a real one,
 *  and a path-like chatId never passes. Valid meta keeps its exact shape. */
const META_KEYS = ['chatId', 'keys', 'via', 'outcome', 'linked', 'email', 'mode', 'tokens', 'governor', 'action'];
function cleanMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined;
  const out = {};
  for (const key of META_KEYS) {
    const value = meta[key];
    if (value === undefined || value === null) continue;
    if (key === 'mode') {
      if (value === 'test' || value === 'production') out.mode = value;
    } else if (key === 'chatId') {
      if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value)) out.chatId = value;
    } else if (key === 'keys') {
      // A string here crashed describeEvent on .join; list or nothing.
      if (Array.isArray(value)) {
        const items = value.filter((v) => typeof v === 'string' && v).slice(0, 20).map((v) => v.slice(0, 40));
        if (items.length) out.keys = items;
      }
    } else if (key === 'tokens') {
      if (typeof value === 'number' && Number.isFinite(value)) out.tokens = value;
    } else if (typeof value === 'boolean' && key === 'linked') out[key] = value;
    else if (typeof value === 'string' && value) out[key] = value.slice(0, key === 'email' ? 254 : 60);
  }
  return Object.keys(out).length ? out : undefined;
}

const COUNTERS = Object.assign(Object.create(null), {
  login: (now) => ({ $inc: { loginCount: 1 }, $set: { lastLoginAt: now, lastActiveAt: now } }),
  signup: (now) => ({ $set: { lastActiveAt: now } }),
  message_sent: (now) => ({ $inc: { messageCount: 1 }, $set: { lastActiveAt: now } }),
  hunt_started: (now) => ({ $inc: { huntCount: 1 }, $set: { lastActiveAt: now } }),
});

/**
 * Records one activity event. Never throws.
 * @param {string|ObjectId} userId
 * @param {string} type one of ACTIVITY_TYPES
 * @param {{ method?: string, device?: string, meta?: object, at?: Date }} [details]
 */
export async function recordActivity(userId, type, { method = null, device = null, meta, at } = {}) {
  if (!userId || !ACTIVITY_TYPES.includes(type)) return;
  const now = at ?? new Date();
  try {
    await ActivityEvent.create({
      userId,
      type,
      method: LOGIN_METHODS.includes(method) ? method : null,
      device: device ? String(device).slice(0, 60) : null,
      meta: cleanMeta(meta),
      at: now,
    });
    const update = COUNTERS[type]?.(now);
    if (update) await User.updateOne({ _id: userId }, update);
  } catch (err) {
    logger.warn({ err: err.message, type }, 'activity log write failed');
  }
}

export async function deleteUserActivity(userId) {
  await ActivityEvent.deleteMany({ userId });
}

/** A "seen again" touch may refresh lastLoginAt at most once per 10 minutes. */
export const TOUCH_LOGIN_WINDOW_MS = 10 * 60_000;

/**
 * Marks a user as seen again (token refresh, session restore): refreshes
 * lastLoginAt + lastActiveAt, but at most once per TOUCH_LOGIN_WINDOW_MS, so
 * a user who stays signed in keeps a fresh "Last login" without a write on
 * every request. No activity event and no loginCount change — this is not a
 * sign-in, just proof the user is still here. Never throws.
 */
export async function touchLastLogin(userId, { at = new Date() } = {}) {
  if (!userId) return false;
  try {
    const cutoff = new Date(at.getTime() - TOUCH_LOGIN_WINDOW_MS);
    const res = await User.updateOne(
      { _id: userId, $or: [{ lastLoginAt: null }, { lastLoginAt: { $lt: cutoff } }] },
      { $set: { lastLoginAt: at, lastActiveAt: at } },
    );
    return res.modifiedCount > 0;
  } catch (err) {
    logger.warn({ err: err.message }, 'last-login touch failed');
    return false;
  }
}

/* ------------------------------------------------------------------------ */
/* Admin queries                                                            */
/* ------------------------------------------------------------------------ */

const DAY = 86400_000;
const startOfUtcDay = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const dayKey = (d) => d.toISOString().slice(0, 10);
const monthKey = (d) => d.toISOString().slice(0, 7);

/** Mongo filter for a user type. */
export function typeFilter(type) {
  if (type === 'guest') return { isGuest: true };
  if (type === 'google') return { isGuest: { $ne: true }, googleSub: { $exists: true, $ne: null } };
  if (type === 'email') return { isGuest: { $ne: true }, $or: [{ googleSub: { $exists: false } }, { googleSub: null }] };
  return {};
}

export function userType(user) {
  const row = user && typeof user === 'object' ? user : {};
  if (row.isGuest === true) return 'guest';
  return typeof row.googleSub === 'string' && row.googleSub ? 'google' : 'email';
}

/** Overview numbers + time series. `days` = 7 | 30 | 90. */
export async function adminStats({ now = new Date(), days = 30 } = {}) {
  const span = [7, 30, 90].includes(Number(days)) ? Number(days) : 30;
  const today = startOfUtcDay(now);
  const weekAgo = new Date(today.getTime() - 6 * DAY);
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const seriesFrom = new Date(today.getTime() - (span - 1) * DAY);
  const yearFrom = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1));

  const count = (filter) => User.countDocuments(filter);
  const active = (ms) => User.countDocuments({ lastActiveAt: { $gte: new Date(now.getTime() - ms) } });

  const [users, guests, google, email, newToday, newWeek, newMonth, active24h, active7d, active30d, signupDays, loginDays, months] = await Promise.all([
    count({}),
    count(typeFilter('guest')),
    count(typeFilter('google')),
    count(typeFilter('email')),
    count({ createdAt: { $gte: today } }),
    count({ createdAt: { $gte: weekAgo } }),
    count({ createdAt: { $gte: monthStart } }),
    active(DAY),
    active(7 * DAY),
    active(30 * DAY),
    User.aggregate([{ $match: { createdAt: { $gte: seriesFrom } } }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, n: { $sum: 1 } } }]),
    ActivityEvent.aggregate([{ $match: { type: 'login', at: { $gte: seriesFrom } } }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$at' } }, n: { $sum: 1 } } }]),
    User.aggregate([
      { $match: { createdAt: { $gte: yearFrom } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } }, n: { $sum: 1 }, guests: { $sum: { $cond: ['$isGuest', 1, 0] } } } },
    ]),
  ]);

  const byDay = (rows) => new Map(rows.map((r) => [r._id, r.n]));
  const sMap = byDay(signupDays);
  const lMap = byDay(loginDays);
  const daily = [];
  for (let i = 0; i < span; i += 1) {
    const d = new Date(seriesFrom.getTime() + i * DAY);
    const key = dayKey(d);
    daily.push({ date: key, signups: sMap.get(key) ?? 0, logins: lMap.get(key) ?? 0 });
  }
  const mMap = new Map(months.map((r) => [r._id, r]));
  const monthly = [];
  for (let i = 0; i < 12; i += 1) {
    const d = new Date(Date.UTC(yearFrom.getUTCFullYear(), yearFrom.getUTCMonth() + i, 1));
    const row = mMap.get(monthKey(d));
    monthly.push({ month: monthKey(d), signups: row?.n ?? 0, guests: row?.guests ?? 0 });
  }

  return {
    totals: { users, guests, google, emailOnly: email },
    newUsers: { today: newToday, week: newWeek, month: newMonth },
    active: { last24h: active24h, last7d: active7d, last30d: active30d },
    daily,
    days: span,
    monthly,
    retentionDays: config.ACTIVITY_RETENTION_DAYS,
    generatedAt: now.toISOString(),
  };
}

// Same caps/tokens the frontend admin user/activity rows enforce,
// applied at the source so no client receives a raw stored row: ids
// land in detail/block/grant/bulk-delete routes, junk type/method/
// reason must never pose as a real account state, and a junk stored
// date must read null instead of throwing in toISOString and 500'ing
// the whole admin list. createdDeviceHash is documented "never
// shown" and no client reads it, so it stays server-side (the
// same-device count still travels as accountsOnDevice).
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,80}$/;
const DEVICE_HASH = /^[a-f0-9]{64}$/i;
const EVENT_TYPE = /^[a-z_]{1,40}$/;
const BLOCKED_REASONS = new Set(['device_abuse', 'admin']);
const MAX_COUNT = 1_000_000_000;

const rowOf = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const safeId = (v) => {
  const text = v && typeof v === 'object' && typeof v.toHexString === 'function'
    ? v.toHexString()
    : typeof v === 'string' ? v : '';
  return SAFE_SEGMENT.test(text) ? text : '';
};
const cappedText = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const dateOrNull = (v) => {
  const when = v instanceof Date ? v : typeof v === 'string' && v.length <= 40 ? new Date(v) : null;
  return when && !Number.isNaN(when.getTime()) ? when.toISOString() : null;
};
const countOrZero = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0
  ? Math.min(Math.floor(v), MAX_COUNT)
  : 0);
const deviceHashOrNull = (v) => (typeof v === 'string' && DEVICE_HASH.test(v) ? v : null);

export function adminUserRow(user) {
  const row = rowOf(user);
  return {
    id: safeId(row._id),
    name: cappedText(row.name, 60) ?? '',
    email: row.isGuest === true ? null : cappedText(row.email, 254),
    googleEmail: cappedText(row.googleEmail, 254),
    avatarUrl: safePictureUrl(row.googlePictureUrl),
    type: userType(row),
    createdAt: dateOrNull(row.createdAt),
    lastLoginAt: dateOrNull(row.lastLoginAt),
    lastActiveAt: dateOrNull(row.lastActiveAt),
    loginCount: countOrZero(row.loginCount),
    messageCount: countOrZero(row.messageCount),
    huntCount: countOrZero(row.huntCount),
    credits: countOrZero(row.credits),
    // Abuse round: is the account blocked. Enforcement blocks on any
    // truthy blockedAt, so the row does too; a torn date/reason/actor
    // reads null, never a fabricated admin block.
    blocked: Boolean(row.blockedAt),
    blockedReason: BLOCKED_REASONS.has(row.blockedReason) ? row.blockedReason : null,
    blockedAt: dateOrNull(row.blockedAt),
    blockedBy: cappedText(row.blockedBy, 254),
  };
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const USER_FIELDS = 'name email googleEmail googlePictureUrl isGuest googleSub credits createdAt lastLoginAt lastActiveAt loginCount messageCount huntCount blockedAt blockedReason blockedBy createdDeviceHash';

/** Paginated, searchable user list. */
export async function adminUsers({ page = 1, limit = 25, q = '', type = '', deviceHash = '', blocked = '' } = {}) {
  const filter = { ...typeFilter(type) };
  if (blocked === 'true') filter.blockedAt = { $ne: null };
  else if (blocked === 'false') filter.blockedAt = null;
  const query = String(q ?? '').trim().slice(0, 80);
  if (query) {
    const re = new RegExp(escapeRegex(query), 'i');
    const search = { $or: [{ name: re }, { email: re }, { googleEmail: re }] };
    if (filter.$or) {
      filter.$and = [{ $or: filter.$or }, search];
      delete filter.$or;
    } else Object.assign(filter, search);
  }
  // Same-device view: every account created from one browser device id.
  if (deviceHash && /^[a-f0-9]{64}$/i.test(deviceHash)) filter.createdDeviceHash = deviceHash.toLowerCase();
  const size = Math.min(100, Math.max(1, Number(limit) || 25));
  const current = Math.max(1, Number(page) || 1);
  const [total, rows] = await Promise.all([
    User.countDocuments(filter),
    User.find(filter, USER_FIELDS).sort({ createdAt: -1 }).skip((current - 1) * size).limit(size).lean(),
  ]);
  // How many accounts share each listed device (1 = only this account).
  // Only a real device-hash shape reaches the query or earns a count.
  const hashes = [...new Set(rows.map((u) => deviceHashOrNull(rowOf(u).createdDeviceHash)).filter(Boolean))];
  const counts = new Map();
  if (hashes.length) {
    const grouped = await User.aggregate([
      { $match: { createdDeviceHash: { $in: hashes } } },
      { $group: { _id: '$createdDeviceHash', n: { $sum: 1 } } },
    ]);
    for (const g of grouped) counts.set(g._id, countOrZero(g.n) || 1);
  }
  return {
    items: rows.map((u) => {
      const hash = deviceHashOrNull(rowOf(u).createdDeviceHash);
      return { ...adminUserRow(u), accountsOnDevice: hash ? (counts.get(hash) ?? 1) : null };
    }),
    page: current, limit: size, total, pages: Math.max(1, Math.ceil(total / size)),
  };
}

export function eventRow(e, users) {
  const row = rowOf(e);
  const userId = safeId(row.userId);
  const user = userId ? users?.get(userId) : null;
  return {
    id: safeId(row._id),
    userId,
    userName: cappedText(rowOf(user).name, 60),
    // A newer backend event type still shows as itself (plain token only).
    type: typeof row.type === 'string' && EVENT_TYPE.test(row.type) ? row.type : 'unknown',
    method: LOGIN_METHODS.includes(row.method) ? row.method : null,
    device: cappedText(row.device, 60),
    meta: cleanMeta(row.meta) ?? null,
    at: dateOrNull(row.at),
  };
}

/** One user + their activity timeline (newest first). */
export async function adminUserDetail(id, { limit = 100 } = {}) {
  if (!mongoose.isValidObjectId(id)) return null;
  const user = await User.findById(id, USER_FIELDS).lean();
  if (!user) return null;
  const events = await ActivityEvent.find({ userId: user._id }).sort({ at: -1 }).limit(Math.min(500, limit)).lean();
  // Other accounts created from the same device (for the bulk-remove decision).
  let deviceAccounts = [];
  const deviceHash = deviceHashOrNull(user.createdDeviceHash);
  if (deviceHash) {
    const { accountsOnDevice } = await import('./abuse.js');
    deviceAccounts = (await accountsOnDevice(deviceHash)).map((u) => {
      const row = rowOf(u);
      return {
        id: safeId(row._id),
        name: cappedText(row.name, 60) ?? '',
        email: cappedText(row.email, 254) ?? cappedText(row.googleEmail, 254),
        createdAt: dateOrNull(row.createdAt),
        blocked: Boolean(row.blockedAt),
      };
    });
  }
  return { user: adminUserRow(user), activity: events.map((e) => eventRow(e)), deviceAccounts };
}

/** Global activity feed, filterable by type / date / user. */
export async function adminActivity({ page = 1, limit = 50, type = '', from = null, to = null, userId = null } = {}) {
  const filter = {};
  if (ACTIVITY_TYPES.includes(type)) filter.type = type;
  if (userId && mongoose.isValidObjectId(userId)) filter.userId = userId;
  const fromDate = from ? new Date(from) : null;
  const toDate = to ? new Date(to) : null;
  if ((fromDate && !Number.isNaN(fromDate.getTime())) || (toDate && !Number.isNaN(toDate.getTime()))) {
    filter.at = {};
    if (fromDate && !Number.isNaN(fromDate.getTime())) filter.at.$gte = fromDate;
    // A bare date ("2026-12-02") as `to` means the end of that day.
    if (toDate && !Number.isNaN(toDate.getTime())) filter.at.$lt = /^\d{4}-\d{2}-\d{2}$/.test(String(to)) ? new Date(toDate.getTime() + DAY) : toDate;
  }
  const size = Math.min(200, Math.max(1, Number(limit) || 50));
  const current = Math.max(1, Number(page) || 1);
  const [total, events] = await Promise.all([
    ActivityEvent.countDocuments(filter),
    ActivityEvent.find(filter).sort({ at: -1 }).skip((current - 1) * size).limit(size).lean(),
  ]);
  const ids = [...new Set(events.map((e) => safeId(rowOf(e).userId)).filter(Boolean))];
  const users = new Map((await User.find({ _id: { $in: ids } }, 'name').lean()).map((u) => [safeId(u._id), u]));
  return { items: events.map((e) => eventRow(e, users)), page: current, limit: size, total, pages: Math.max(1, Math.ceil(total / size)) };
}

/* csvCell lives in lib/csv.js (shared with the usage export) and is
   re-exported above: quoted, guarded against formula injection. */

/** CSV export: all users, then the monthly signups table. */
export async function adminExportCsv({ now = new Date() } = {}) {
  const users = await User.find({}, USER_FIELDS).sort({ createdAt: 1 }).lean();
  const lines = [['id', 'name', 'email', 'type', 'created', 'last_login', 'logins', 'messages', 'hunts'].map(csvCell).join(',')];
  for (const u of users) {
    const r = adminUserRow(u);
    lines.push([r.id, r.name, r.email ?? r.googleEmail ?? '', r.type, r.createdAt, r.lastLoginAt ?? '', r.loginCount, r.messageCount, r.huntCount].map(csvCell).join(','));
  }
  const { monthly } = await adminStats({ now });
  lines.push('');
  lines.push(['month', 'new_users', 'of_which_guests'].map(csvCell).join(','));
  for (const m of monthly) lines.push([m.month, m.signups, m.guests].map(csvCell).join(','));
  return `${lines.join('\n')}\n`;
}
