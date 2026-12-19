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
import { clampGovernorConfig, GOVERNOR_CONFIG_RANGES } from './brakes.js';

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
    // Token caps for unpaid users (Bhavesh, 2026-12-03): lifetime FREE tokens,
    // counted from the provider's own usage numbers. Guests get very little;
    // a free Google-signed user gets more; each single message (turn) is
    // capped too. Paid tokens never count towards these caps. Admins exempt.
    guestTokenCap: { type: Number, default: null },
    freeTokenCap: { type: Number, default: null },
    perMessageTokenCap: { type: Number, default: null },
    // Abuse guard: most non-guest accounts one device (browser id) may create.
    // Admin accounts never count towards it. A new account past it is created
    // blocked (services/abuse.js).
    maxAccountsPerDevice: { type: Number, default: null },
    modeChangedAt: { type: Date, default: null },
    modeChangedBy: { type: String, default: null },
    // Noise-governor tuning (Cycle 24): bounded config + audit trail.
    governor: { type: Schema.Types.Mixed, default: null },
    governorChangedAt: { type: Date, default: null },
    governorChangedBy: { type: String, default: null },
    governorAudit: { type: [Schema.Types.Mixed], default: [] },
    admins: { type: [grantSchema], default: [] },
  },
  { timestamps: true, versionKey: false },
);

export const PlatformState = mongoose.models.PlatformState || mongoose.model('PlatformState', stateSchema);

export const DEFAULT_TEST_LIMIT = 10;
export const MAX_TEST_LIMIT = 1000;
// Token caps (Bhavesh, 2026-12-03, guest raised to 20,000 on 2026-12-07).
// A small hunt message measured ~16.6K tokens, so a guest gets about one
// short hunt and a free Google user about three before they must sign up /
// recharge. There is NO daily cap (Bhavesh, 2026-12-07): anyone with a
// bought or admin-granted balance may use their whole balance.
export const DEFAULT_GUEST_TOKEN_CAP = 20_000;
export const DEFAULT_FREE_TOKEN_CAP = 50_000;
export const DEFAULT_PER_MESSAGE_TOKEN_CAP = 25_000;
export const DEFAULT_MAX_ACCOUNTS_PER_DEVICE = 3;
export const MAX_TOKEN_CAP = 100_000_000;
export const MAX_ACCOUNTS_PER_DEVICE = 100;
const defaultMode = () => (MODES.includes(config.PLATFORM_MODE_DEFAULT) ? config.PLATFORM_MODE_DEFAULT : 'test');

// In-memory copy. Starts at the default so nothing is ever more open than intended.
let cache = {
  mode: defaultMode(), testMessageLimit: DEFAULT_TEST_LIMIT, freeMessageLimit: null,
  guestTokenCap: DEFAULT_GUEST_TOKEN_CAP, freeTokenCap: DEFAULT_FREE_TOKEN_CAP,
  perMessageTokenCap: DEFAULT_PER_MESSAGE_TOKEN_CAP, maxAccountsPerDevice: DEFAULT_MAX_ACCOUNTS_PER_DEVICE,
  admins: [], modeChangedAt: null, modeChangedBy: null,
  governor: null, governorChangedAt: null, governorChangedBy: null, governorAudit: [],
};
let loadedAt = 0;
let loading = null;

const capOr = (v, fallback, max) => (Number.isInteger(v) && v >= 0 && v <= max ? v : fallback);

// Junk-safe coercion for the stored row (torn/legacy/hand-edited): the
// frontend coerces before render, but the cache also drives the message
// gate and isAdminEmail, so limits/admins coerce here at source with the
// same caps (admin/adminPlatformState.js). A torn admins field must
// never throw and wedge the whole state on the last good copy; valid
// rows keep exact shapes (dates read as the ISO strings JSON sent).
export const MAX_ADMINS = 500;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const textOrNull = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const isoOrNull = (v) => {
  const d = v instanceof Date ? v : typeof v === 'string' && v ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
};
const cleanEmail = (v) => {
  if (typeof v !== 'string') return null;
  const email = v.trim().toLowerCase();
  return email.length <= 254 && EMAIL_RE.test(email) ? email : null;
};

function cleanAdmins(value) {
  const admins = [];
  const seen = new Set();
  for (const item of Array.isArray(value) ? value : []) {
    const email = cleanEmail(obj(item)?.email);
    if (!email || seen.has(email)) continue;
    seen.add(email);
    admins.push({ email, grantedBy: textOrNull(item.grantedBy, 254), grantedAt: isoOrNull(item.grantedAt) });
  }
  return admins;
}

/** Owner emails from the env, valid/deduped like granted admins. */
function cleanOwners() {
  const owners = [];
  const seen = new Set();
  for (const value of config.adminEmails ?? []) {
    const email = cleanEmail(value);
    if (!email || seen.has(email)) continue;
    seen.add(email);
    owners.push(email);
  }
  return owners;
}

function cleanGovernorAudit(value) {
  const audit = [];
  for (const item of Array.isArray(value) ? value : []) {
    if (!obj(item)) continue;
    audit.push({
      at: isoOrNull(item.at),
      by: textOrNull(item.by, 254),
      before: obj(item.before) ? clampGovernorConfig(item.before) : null,
      after: obj(item.after) ? clampGovernorConfig(item.after) : null,
    });
  }
  return audit.slice(-20);
}

function apply(doc) {
  cache = {
    mode: MODES.includes(doc?.mode) ? doc.mode : defaultMode(),
    testMessageLimit: Number.isInteger(doc?.testMessageLimit) && doc.testMessageLimit >= 1 && doc.testMessageLimit <= MAX_TEST_LIMIT
      ? doc.testMessageLimit : DEFAULT_TEST_LIMIT,
    freeMessageLimit: Number.isInteger(doc?.freeMessageLimit) && doc.freeMessageLimit >= 0 && doc.freeMessageLimit <= MAX_TEST_LIMIT
      ? doc.freeMessageLimit : null,
    guestTokenCap: capOr(doc?.guestTokenCap, DEFAULT_GUEST_TOKEN_CAP, MAX_TOKEN_CAP),
    freeTokenCap: capOr(doc?.freeTokenCap, DEFAULT_FREE_TOKEN_CAP, MAX_TOKEN_CAP),
    perMessageTokenCap: capOr(doc?.perMessageTokenCap, DEFAULT_PER_MESSAGE_TOKEN_CAP, MAX_TOKEN_CAP),
    maxAccountsPerDevice: Number.isInteger(doc?.maxAccountsPerDevice) && doc.maxAccountsPerDevice >= 1 && doc.maxAccountsPerDevice <= MAX_ACCOUNTS_PER_DEVICE
      ? doc.maxAccountsPerDevice : DEFAULT_MAX_ACCOUNTS_PER_DEVICE,
    admins: cleanAdmins(doc?.admins),
    modeChangedAt: isoOrNull(doc?.modeChangedAt),
    modeChangedBy: textOrNull(doc?.modeChangedBy, 254),
    // Stored governor config re-clamps on every read: a hand-edited
    // document can never widen the brake past the safe ranges. Junk
    // reads as unset (env/defaults), never fabricated defaults.
    governor: obj(doc?.governor) ? clampGovernorConfig(doc.governor) : null,
    governorChangedAt: isoOrNull(doc?.governorChangedAt),
    governorChangedBy: textOrNull(doc?.governorChangedBy, 254),
    governorAudit: cleanGovernorAudit(doc?.governorAudit),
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
export const freeMessageLimit = () => cache.freeMessageLimit
  ?? (Number.isInteger(config.GUEST_MESSAGE_LIMIT) ? Math.max(0, config.GUEST_MESSAGE_LIMIT) : 5);
/** Lifetime free-token cap for guests (20,000 by default). */
export const guestTokenCap = () => cache.guestTokenCap;
/** Lifetime free-token cap for free (never recharged) Google/email users (50,000 by default). */
export const freeTokenCap = () => cache.freeTokenCap;
/** Most tokens one message (turn) from an unpaid user may spend (25,000 by default). */
export const perMessageTokenCap = () => cache.perMessageTokenCap;
/** Most non-guest accounts one device may create before new ones are auto-blocked (3 by default). */
export const maxAccountsPerDevice = () => cache.maxAccountsPerDevice;
export const ownerEmails = () => cleanOwners();
export const grantedAdminEmails = () => cache.admins.map((a) => a.email);

/** True when this (already Google-verified, lower-cased) email is an owner or a granted admin. */
export function isAdminEmail(email) {
  // String only: an array/object String()-coerces into an owner address.
  if (typeof email !== 'string') return false;
  const e = email.trim().toLowerCase();
  if (!e) return false;
  return cleanOwners().includes(e) || cache.admins.some((a) => a.email === e);
}

export function publicState() {
  return {
    mode: cache.mode,
    testMessageLimit: cache.testMessageLimit,
    freeMessageLimit: freeMessageLimit(),
    guestTokenCap: cache.guestTokenCap,
    freeTokenCap: cache.freeTokenCap,
    perMessageTokenCap: cache.perMessageTokenCap,
    maxAccountsPerDevice: cache.maxAccountsPerDevice,
    modeChangedAt: cache.modeChangedAt,
    modeChangedBy: cache.modeChangedBy,
    governor: cache.governor,
    governorRanges: GOVERNOR_CONFIG_RANGES,
    governorChangedAt: cache.governorChangedAt,
    governorChangedBy: cache.governorChangedBy,
    governorAudit: cache.governorAudit.map((entry) => ({ ...entry })),
    owners: cleanOwners(),
    // Render bound only (frontend MAX_ADMINS): the cache keeps every
    // grant for isAdminEmail, the payload never carries an unbounded list.
    admins: cache.admins.slice(0, MAX_ADMINS).map((a) => ({ ...a })),
  };
}

/** Admin-set governor config (clamped) or null = env/defaults apply. */
export const governorConfig = () => cache.governor;

/**
 * Save bounded governor tuning with an audit entry (who/when/before/
 * after, ring-capped). Out-of-range values clamp into
 * GOVERNOR_CONFIG_RANGES — config abuse cannot disable the brake or
 * widen the aggregate rate past the ceiling. Returns publicState.
 */
export async function setGovernorConfig(partial = {}, byEmail = null) {
  const before = cache.governor;
  const after = clampGovernorConfig(partial, before ?? {});
  const audit = {
    at: new Date().toISOString(), by: byEmail ?? null, before, after,
  };
  const doc = await PlatformState.findOneAndUpdate(
    { key: KEY },
    {
      $set: {
        governor: after, governorChangedAt: new Date(),
        governorChangedBy: byEmail ?? null,
      },
      $push: { governorAudit: { $each: [audit], $slice: -20 } },
      $setOnInsert: { key: KEY },
    },
    { upsert: true, returnDocument: 'after' },
  ).lean();
  apply(doc);
  return publicState();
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

/** Saves any limits: { testMessageLimit: 1..1000, freeMessageLimit: 0..1000, guestTokenCap/freeTokenCap/perMessageTokenCap: 0..100M, maxAccountsPerDevice: 1..100 }. */
export async function setLimits({ testMessageLimit: test, freeMessageLimit: free, guestTokenCap: guest, freeTokenCap: freeCap, perMessageTokenCap: perMsg, maxAccountsPerDevice: perDevice } = {}) {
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
  for (const [key, value] of [['guestTokenCap', guest], ['freeTokenCap', freeCap], ['perMessageTokenCap', perMsg]]) {
    if (value !== undefined) {
      const n = Math.trunc(Number(value));
      if (!(n >= 0 && n <= MAX_TOKEN_CAP)) throw new Error(`bad ${key}`);
      set[key] = n;
    }
  }
  if (perDevice !== undefined) {
    const n = Math.trunc(Number(perDevice));
    if (!(n >= 1 && n <= MAX_ACCOUNTS_PER_DEVICE)) throw new Error('bad max accounts per device');
    set.maxAccountsPerDevice = n;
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

export const validAdminEmail = (email) => cleanEmail(email) !== null;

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
  cache = {
    mode: defaultMode(), testMessageLimit: DEFAULT_TEST_LIMIT, freeMessageLimit: null,
    guestTokenCap: DEFAULT_GUEST_TOKEN_CAP, freeTokenCap: DEFAULT_FREE_TOKEN_CAP,
    perMessageTokenCap: DEFAULT_PER_MESSAGE_TOKEN_CAP, maxAccountsPerDevice: DEFAULT_MAX_ACCOUNTS_PER_DEVICE,
    admins: [], modeChangedAt: null, modeChangedBy: null,
    governor: null, governorChangedAt: null, governorChangedBy: null, governorAudit: [],
  };
  loadedAt = 0;
}
