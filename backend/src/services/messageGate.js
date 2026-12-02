/**
 * Message gate: one free message, then a recharged wallet.
 *
 * Rule (Bhavesh, Dec 2026):
 *  - every non-admin account gets exactly ONE free message (one reply) in its
 *    lifetime, across all hunts. New chats do not reset it;
 *  - after that, no message, regenerate, voice turn or scheduled run until the
 *    purchased token balance (User.credits) is above zero;
 *  - only one free message per device (browser device id) and per signup
 *    network (hashed IP), so new accounts can't farm free messages;
 *  - admins (Google-verified ADMIN_EMAILS) are never limited.
 *
 * When the gate says no, the error carries a PREDEFINED message in the user's
 * language (config/rechargeMessages.js). No AI tokens are spent on it.
 *
 * Counters live on the Mongo account document and are bumped atomically, so
 * two tabs racing cannot both slip past the limit.
 */
import { config } from '../config/env.js';
import { AppError } from '../lib/errors.js';
import { sha256 } from '../lib/crypto.js';
import { isAdminUser } from '../lib/controlToken.js';
import { User, FreeMessageClaim } from '../db/models/account.js';
import { rechargeMessage } from './rechargeText.js';

export const RECHARGE_REQUIRED_CODE = 'recharge_required';
// Old code, still understood by older frontends.
export const GOOGLE_REQUIRED_CODE = 'google_login_required';

const FIELDS = { email: 1, isGuest: 1, googleSub: 1, googleEmail: 1, credits: 1, freeMessagesUsed: 1, rechargedAt: 1, balanceMinor: 1, language: 1, guestDeviceHash: 1, signupIpHash: 1 };
const limit = () => Math.max(0, Number(config.GUEST_MESSAGE_LIMIT ?? 1));

function variantFor(user) {
  return user?.rechargedAt || (user?.balanceMinor ?? 0) > 0 ? 'balance' : 'free';
}

/** The 402 the gate throws. `details` has everything the UI needs to draw the card. */
export function rechargeRequiredError(user, { language = null } = {}) {
  const variant = variantFor(user);
  const msg = rechargeMessage(language || user?.language, variant);
  return new AppError(402, RECHARGE_REQUIRED_CODE, msg.text, {
    reason: variant === 'free' ? 'free_message_used' : 'balance_finished',
    variant,
    language: msg.language,
    dir: msg.dir,
    text: msg.text,
    action: 'recharge',
    // Guests have no wallet: they sign in with Google first, then recharge.
    needsGoogle: Boolean(user?.isGuest || !user?.googleSub),
    needsAccount: Boolean(user?.isGuest),
  });
}

/** What the account can do right now: 'admin' | 'paid' | 'free' | 'blocked'. */
export function accessMode(user) {
  if (!user) return 'blocked';
  if (isAdminUser(user)) return 'admin';
  if ((user.credits ?? 0) > 0) return 'paid';
  if ((user.freeMessagesUsed ?? 0) < limit()) return 'free';
  return 'blocked';
}

/** Free messages left (0 or 1); null means unlimited (admin). Shown in the UI. */
export function freeMessagesLeft(user) {
  if (isAdminUser(user)) return null;
  return Math.max(0, limit() - (user?.freeMessagesUsed ?? 0));
}

/** Optional monthly free tokens (FREE_MONTHLY_TOKENS, 0 by default) also count as a balance. */
async function hasMonthlyAllowance(userId) {
  if (!(config.FREE_MONTHLY_TOKENS > 0)) return false;
  const { monthlyFreeLeft } = await import('./metering.js');
  return (await monthlyFreeLeft(userId)) > 0;
}

/** Keys that tie a free message to a device and a network. */
function claimKeys(user, { deviceHash = null } = {}) {
  const keys = [];
  const device = deviceHash || user.guestDeviceHash;
  if (device) keys.push(`device:${device}`);
  if (config.FREE_MESSAGE_PER_IP !== 'false' && user.signupIpHash) keys.push(`ip:${user.signupIpHash}`);
  return keys;
}

/** sha256 of the browser's device id header, when the frontend sent a valid one. */
export function deviceHashFromReq(req) {
  const raw = req?.get?.('x-b0ss-device');
  return raw && /^[a-f0-9]{32,64}$/i.test(raw) ? sha256(`device:${raw.toLowerCase()}`) : null;
}

/**
 * Gate for a new user message. Returns { mode, free } where `free` means this
 * turn is the one free message (the hunt then runs on FREE_MESSAGE_TOKEN_BUDGET).
 * Throws 402 recharge_required when the account may not send.
 */
export async function consumeMessage(userId, { language = null, deviceHash = null } = {}) {
  const user = await User.findById(userId, FIELDS).lean();
  if (!user) throw rechargeRequiredError(null, { language });
  const mode = accessMode(user);
  if (mode === 'admin' || mode === 'paid') return { mode, free: false };
  if (mode === 'blocked') {
    if (await hasMonthlyAllowance(userId)) return { mode: 'allowance', free: false };
    throw rechargeRequiredError(user, { language });
  }

  // Take the free message atomically (two tabs can't both get it).
  const taken = await User.findOneAndUpdate(
    { _id: userId, freeMessagesUsed: { $not: { $gte: limit() } } },
    { $inc: { freeMessagesUsed: 1 } },
    { returnDocument: 'after', projection: { _id: 1 } },
  );
  if (!taken) throw rechargeRequiredError({ ...user, freeMessagesUsed: limit() }, { language });

  // Same device or network already had its free message on another account?
  for (const key of claimKeys(user, { deviceHash })) {
    // Check first (works even before the unique index exists), then claim.
    const prior = await FreeMessageClaim.findOne({ key }, { userId: 1 }).lean();
    if (prior && String(prior.userId) !== String(userId)) {
      throw rechargeRequiredError({ ...user, freeMessagesUsed: limit() }, { language });
    }
    if (prior) continue;
    try {
      await FreeMessageClaim.create({ key, userId });
    } catch (err) {
      if (err?.code !== 11000) throw err;
      const owner = await FreeMessageClaim.findOne({ key }, { userId: 1 }).lean();
      if (owner && String(owner.userId) !== String(userId)) {
        throw rechargeRequiredError({ ...user, freeMessagesUsed: limit() }, { language });
      }
    }
  }
  return { mode: 'free', free: true };
}

/**
 * Re-running a reply (regenerate), a voice turn without a new message, or a
 * system run (schedule, goal): allowed for admins and paid balances only.
 * The single free message never covers a second reply.
 */
export async function assertCanReply(userId, { language = null } = {}) {
  const user = await User.findById(userId, FIELDS).lean();
  const mode = accessMode(user);
  if (mode === 'admin' || mode === 'paid') return { mode };
  if (user && (await hasMonthlyAllowance(userId))) return { mode: 'allowance' };
  throw rechargeRequiredError(user, { language });
}

/**
 * Gives the one free message back. Used when the free turn failed before any
 * reply reached the user (AI provider error, AI not configured): a failure on
 * our side must never eat the only free message. Removes this account's
 * device/network claims too, so the retry is not blocked by its own claim.
 * Returns true when something was refunded.
 */
export async function refundFreeMessage(userId) {
  const res = await User.updateOne({ _id: userId, freeMessagesUsed: { $gt: 0 } }, { $inc: { freeMessagesUsed: -1 } });
  await FreeMessageClaim.deleteMany({ userId });
  return res.modifiedCount > 0;
}

/** Remembers the language of the user's latest message (local detection, no AI). */
export async function rememberLanguage(userId, code) {
  if (!code || !/^[a-z]{2,3}(-[A-Za-z]{2,4})?$|^hinglish$/.test(code)) return;
  await User.updateOne({ _id: userId, language: { $ne: code } }, { $set: { language: code } });
}
