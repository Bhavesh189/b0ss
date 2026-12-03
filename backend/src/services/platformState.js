/**
 * Platform state the admin controls from the Admin panel:
 *
 *   mode    'test' | 'production'
 *     test        every non-admin account gets a small fixed number of messages
 *                 in total, ever (testMessageLimit, default 10, editable in
 *                 the panel).
 *                 After that nothing opens it: not a new chat, not Google,
 *                 not a recharge (wallet top-ups are closed in test mode).
 *     production  the normal rules: a few free messages (freeMessageLimit,
 *                 default GUEST_MESSAGE_LIMIT = 5, editable in the panel),
 *                 then a recharged wallet.
 *     Admins are unlimited in both modes.
 *
 *   admins  extra admin emails granted from the panel. ADMIN_EMAILS (host env)
 *           stays the permanent owner list: the panel can't remove an owner,
 *           so the owner can never lock himself out. A granted admin still
 *           only counts once that address is Google-verified on the account
 *           (see lib/controlToken.js isAdminUser).
 *
 * Stored in one Mongo document. isAdminUser() and the message gate are
 * synchronous and called everywhere, so the state is cached in memory and
 * re-read at most every REFRESH_MS (middleware in app.js + the worker poll).
 * Every change made through this module updates the cache immediately.
 */
import { mongoose, Schema } from '../db/mongo.js';
import { config } from '../config/env.js';
import { logger } from '../lib/logger.js';

export const MODES = ['test', 'production'];
const KEY = 'platform';
const REFRESH_MS = 15_000;

const grantSchema = new Schema(
  {
    email: { type: String, required: true, lowercase: true, trim: true },
    grantedBy: { type: String, default: null },
    grantedAt: { type: Date, default: () => new Date() },
  },
  { _id: false },
);

const stateSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    mode: { type: String, enum: MODES, default: null },
    testMessageLimit: { type: Number, default: null },
    freeMessageLimit: { type: Number, default: null },
    modeChangedAt: { type: Date, default: null },
    modeChangedBy: { type: String, default: null },
    admins: { type: [grantSchema], default: [] },
  },
  { timestamps: true, versionKey: false },
);

export const PlatformState = mongoose.models.PlatformState || mongoose.model('PlatformState', stateSchema);

export const DEFAULT_TEST_LIMIT = 10;
export const MAX_TEST_LIMIT = 1000;
const defaultMode = () => (MODES.includes(config.PLATFORM_MODE_DEFAULT) ? config.PLATFORM_MODE_DEFAULT : 'test');

// In-memory copy. Starts at the default so nothing is ever more open than intended.
let cache = { mode: defaultMode(), testMessageLimit: DEFAULT_TEST_LIMIT, freeMessageLimit: null, admins: [], modeChangedAt: null, modeChangedBy: null };
let loadedAt = 0;
let loading = null;

function apply(doc) {
  cache = {
    mode: MODES.includes(doc?.mode) ? doc.mode : defaultMode(),
    testMessageLimit: Number.isInteger(doc?.testMessageLimit) && doc.testMessageLimit >= 1 ? doc.testMessageLimit : DEFAULT_TEST_LIMIT,
    freeMessageLimit: Number.isInteger(doc?.freeMessageLimit) && doc.freeMessageLimit >= 0 ? doc.freeMessageLimit : null,
    admins: (doc?.admins ?? []).map((a) => ({ email: a.email, grantedBy: a.grantedBy ?? null, grantedAt: a.grantedAt ?? null })),
    modeChangedAt: doc?.modeChangedAt ?? null,
    modeChangedBy: doc?.modeChangedBy ?? null,
  };
  loadedAt = Date.now();
  return cache;
}

/** Reads the state from Mongo into the cache. Never throws (keeps the last good copy). */
export async function loadPlatformState() {
  if (mongoose.connection.readyState !== 1) return cache;
  if (!loading) {
    loading = PlatformState.findOne({ key: KEY })
      .lean()
      .then(apply)
      .catch((err) => {
        logger.warn({ err: err.message }, 'platform state load failed');
        return cache;
      })
      .finally(() => {
        loading = null;
      });
  }
  return loading;
}

/** Express middleware: refresh the cache when it is older than REFRESH_MS. */
export function platformStateFresh() {
  return async (_req, _res, next) => {
    if (Date.now() - loadedAt > REFRESH_MS) await loadPlatformState();
    next();
  };
}

export const platformMode = () => cache.mode;
export const isTestMode = () => cache.mode === 'test';
/** Messages every non-admin account gets in total while in test mode. */
export const testMessageLimit = () => cache.testMessageLimit;
/** Free messages per account in production: the panel's value, else GUEST_MESSAGE_LIMIT. */
export const freeMessageLimit = () => cache.freeMessageLimit ?? Math.max(0, Number(config.GUEST_MESSAGE_LIMIT ?? 5));
export const ownerEmails = () => config.adminEmails;
export const grantedAdminEmails = () => cache.admins.map((a) => a.email);

/** True when this (already Google-verified, lower-cased) email is an owner or a granted admin. */
export function isAdminEmail(email) {
  const e = String(email ?? '').toLowerCase();
  if (!e) return false;
  return config.adminEmails.includes(e) || cache.admins.some((a) => a.email === e);
}

export function publicState() {
  return {
    mode: cache.mode,
    testMessageLimit: cache.testMessageLimit,
    freeMessageLimit: freeMessageLimit(),
    modeChangedAt: cache.modeChangedAt,
    modeChangedBy: cache.modeChangedBy,
    owners: [...config.adminEmails],
    admins: cache.admins.map((a) => ({ ...a })),
  };
}

export async function setMode(mode, byEmail) {
  if (!MODES.includes(mode)) throw new Error('bad mode');
  const doc = await PlatformState.findOneAndUpdate(
    { key: KEY },
    { $set: { mode, modeChangedAt: new Date(), modeChangedBy: byEmail ?? null }, $setOnInsert: { key: KEY } },
    { upsert: true, returnDocument: 'after' },
  ).lean();
  apply(doc);
  return publicState();
}

/** Saves either limit: { testMessageLimit: 1..1000, freeMessageLimit: 0..1000 }. */
export async function setLimits({ testMessageLimit: test, freeMessageLimit: free } = {}) {
  const set = {};
  if (test !== undefined) {
    const n = Math.trunc(Number(test));
    if (!(n >= 1 && n <= MAX_TEST_LIMIT)) throw new Error('bad test limit');
    set.testMessageLimit = n;
  }
  if (free !== undefined) {
    const n = Math.trunc(Number(free));
    if (!(n >= 0 && n <= MAX_TEST_LIMIT)) throw new Error('bad free limit');
    set.freeMessageLimit = n;
  }
  if (!Object.keys(set).length) return publicState();
  const doc = await PlatformState.findOneAndUpdate(
    { key: KEY },
    { $set: set, $setOnInsert: { key: KEY } },
    { upsert: true, returnDocument: 'after' },
  ).lean();
  apply(doc);
  return publicState();
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const validAdminEmail = (email) => EMAIL_RE.test(String(email ?? '').trim()) && String(email).length <= 254;

/** Adds a granted admin. Returns { added: boolean, state }. */
export async function grantAdmin(email, byEmail) {
  const e = String(email).trim().toLowerCase();
  if (config.adminEmails.includes(e)) return { added: false, owner: true, state: publicState() };
  const doc = await PlatformState.findOneAndUpdate(
    { key: KEY, 'admins.email': { $ne: e } },
    { $push: { admins: { email: e, grantedBy: byEmail ?? null, grantedAt: new Date() } }, $setOnInsert: { key: KEY } },
    { upsert: false, returnDocument: 'after' },
  ).lean();
  if (doc) {
    apply(doc);
    return { added: true, state: publicState() };
  }
  // No document yet (first grant), or already listed.
  const existing = await PlatformState.findOne({ key: KEY }).lean();
  if (existing) {
    apply(existing);
    return { added: false, state: publicState() };
  }
  const created = await PlatformState.create({ key: KEY, mode: null, admins: [{ email: e, grantedBy: byEmail ?? null }] });
  apply(created.toObject());
  return { added: true, state: publicState() };
}

/** Removes a granted admin. Owners (ADMIN_EMAILS) can't be removed here. */
export async function revokeAdmin(email) {
  const e = String(email).trim().toLowerCase();
  if (config.adminEmails.includes(e)) return { removed: false, owner: true, state: publicState() };
  const before = cache.admins.length;
  const doc = await PlatformState.findOneAndUpdate({ key: KEY }, { $pull: { admins: { email: e } } }, { returnDocument: 'after' }).lean();
  if (doc) apply(doc);
  return { removed: Boolean(doc) && cache.admins.length < before, state: publicState() };
}

/** Tests only: forget the cache so the next load starts clean. */
export function _resetPlatformCacheForTests() {
  cache = { mode: defaultMode(), testMessageLimit: DEFAULT_TEST_LIMIT, freeMessageLimit: null, admins: [], modeChangedAt: null, modeChangedBy: null };
  loadedAt = 0;
}
