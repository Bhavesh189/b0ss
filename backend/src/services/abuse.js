/**
 * Account abuse + token caps (Bhavesh, 2026-12-03).
 *
 * Two guards, both admin-editable in the Admin panel (services/platformState.js):
 *
 *   1. Token caps for unpaid users (production mode only). Lifetime FREE
 *      tokens, counted from the provider's own usage numbers
 *      (UsageCounter 'all'.freeTokens — paid tokens never count):
 *        guest                 20,000 tokens total
 *        free Google/email     50,000 tokens total
 *        any unpaid message    25,000 tokens per turn (enforced in the agent
 *                              loop, services/agent.js)
 *      A guest at the cap gets the "Sign up with Google to continue" card
 *      (Google only — email signup alone unlocks nothing); a free user gets
 *      the recharge card. Admins are exempt (unlimited, per the 2026-12-02
 *      rule). Test mode keeps its message-count limit instead: one ~16.6K
 *      hunt message would otherwise end a guest's whole test allowance.
 *
 *   2. Many accounts from one device. A browser device id (x-b0ss-device,
 *      hashed) may create at most 3 non-guest accounts (admin accounts never
 *      count). A new account past that is created blocked, and a
 *      restore-access request lands in the Admin Inbox automatically, so the
 *      admin sees it even if the user never writes to Support. The admin can
 *      block / unblock any user and bulk-remove same-device accounts.
 *
 * A blocked account can still sign in (so it sees the notice and can reach
 * Support) but cannot send messages: the gate throws a predefined,
 * zero-token notice in the user's language.
 */
import { User, FreeMessageClaim, Settings, Permission, Session } from '../db/models/account.js';
import { AbuseRequest } from '../db/models/ops.js';
import { AppError } from '../lib/errors.js';
import { isAdminUser } from '../lib/controlToken.js';
import { guestTokenCap, freeTokenCap, maxAccountsPerDevice, isTestMode } from './platformState.js';
import { blockedMessage } from '../config/blockedMessages.js';
import { recordActivity } from './activity.js';
import { createAbuseRequest } from './supportInbox.js';
import { logger } from '../lib/logger.js';

/** True when the account is blocked (auto or by an admin). */
export function isBlocked(user) {
  return Boolean(user?.blockedAt);
}

/** The 403 a blocked account gets instead of a reply (predefined text, zero AI tokens). */
export function blockedError(user, { language = null } = {}) {
  const msg = blockedMessage(language || user?.language);
  return new AppError(403, 'account_blocked', msg.text, {
    reason: 'account_blocked',
    variant: 'blocked',
    language: msg.language,
    dir: msg.dir,
    text: msg.text,
    action: 'contact_support',
    needsGoogle: false,
    needsAccount: false,
  });
}

/** The 402 a guest gets when their free tokens are used up: Google only. */
export async function googleRequiredError(user, { language = null } = {}) {
  const { rechargeMessage } = await import('./rechargeText.js');
  const msg = rechargeMessage(language || user?.language, 'google');
  return new AppError(402, 'recharge_required', msg.text, {
    reason: 'guest_token_cap',
    variant: 'google_required',
    language: msg.language,
    dir: msg.dir,
    text: msg.text,
    action: 'google_login',
    needsGoogle: true,
    needsAccount: true,
  });
}

/**
 * Lifetime free-token cap for this user (null when none applies: admins, and
 * anyone with a purchased balance — their paid tokens don't count, and the
 * cap only gates free usage).
 */
export function tokenCapFor(user) {
  if (!user || isAdminUser(user)) return null;
  if (typeof user.credits === 'number' && Number.isFinite(user.credits) && user.credits > 0) return null;
  return user.isGuest ? guestTokenCap() : freeTokenCap();
}

/**
 * Throws the right 402 when an unpaid user has spent their lifetime free
 * tokens. Production only (see the module header for why test mode is exempt).
 * Never throws for admins or paid users.
 */
export async function assertTokenCap(user) {
  if (!user || isAdminUser(user)) return;
  if (typeof user.credits === 'number' && Number.isFinite(user.credits) && user.credits > 0) return;
  if (isTestMode()) return;
  const cap = tokenCapFor(user);
  if (cap === null) return;
  const { freeTokensUsedAllTime } = await import('./metering.js');
  const used = await freeTokensUsedAllTime(user._id);
  if (used < cap) return;
  if (user.isGuest) throw await googleRequiredError(user);
  const { rechargeRequiredError } = await import('./messageGate.js');
  throw rechargeRequiredError(user);
}

// ---- many accounts from one device -------------------------------------------

/** Accounts (non-guest, non-admin) created from this device hash. */
export async function accountsOnDevice(deviceHash) {
  if (!deviceHash) return [];
  const { ownerEmails, grantedAdminEmails } = await import('./platformState.js');
  const adminEmails = [...ownerEmails(), ...grantedAdminEmails()];
  return User.find(
    { createdDeviceHash: deviceHash, isGuest: { $ne: true }, email: { $nin: adminEmails } },
    { _id: 1, name: 1, email: 1, googleEmail: 1, createdAt: 1, blockedAt: 1 },
  ).sort({ createdAt: 1 }).lean();
}

/** How many accounts this device already has (the admin-exempt count). */
export async function deviceAccountCount(deviceHash) {
  return (await accountsOnDevice(deviceHash)).length;
}

/**
 * After a new non-guest account is created: block it when its device already
 * has maxAccountsPerDevice accounts. Admin accounts never count and are never
 * blocked. Returns true when the account was auto-blocked.
 */
export async function autoBlockIfAbusive(user, deviceHash) {
  if (!user || user.isGuest || !deviceHash) return false;
  if (isAdminUser(user)) return false;
  // Count includes the account just created: at most maxAccountsPerDevice
  // accounts may live on one device; the next one is created blocked.
  const count = await deviceAccountCount(deviceHash);
  if (count <= maxAccountsPerDevice()) return false;
  await User.updateOne({ _id: user._id }, { $set: { blockedAt: new Date(), blockedReason: 'device_abuse', blockedBy: 'auto' } });
  await createAbuseRequest(user._id, { reason: 'device_abuse', deviceHash, accountsOnDevice: count });
  await recordActivity(user._id, 'account_blocked', { meta: { reason: 'device_abuse', deviceAccounts: count } });
  logger.warn({ userId: String(user._id), deviceAccounts: count }, 'account auto-blocked: too many accounts from one device');
  return true;
}

// ---- admin actions -------------------------------------------------------------

/** Blocks any user (never an admin, never the admin themself). */
export async function blockUser(actor, userId, { reason = 'admin' } = {}) {
  const user = await User.findById(userId);
  if (!user) return null;
  if (isAdminUser(user)) throw new AppError(409, 'cannot_block_admin', 'Admin accounts cannot be blocked.');
  if (String(user._id) === String(actor._id)) throw new AppError(409, 'cannot_block_self', 'You cannot block your own account.');
  if (user.blockedAt) return user;
  user.blockedAt = new Date();
  user.blockedReason = reason;
  user.blockedBy = String(actor.googleEmail || actor.email).toLowerCase();
  await user.save();
  await createAbuseRequest(user._id, { reason: 'admin', deviceHash: user.createdDeviceHash ?? null });
  await recordActivity(user._id, 'account_blocked', { meta: { reason: 'admin', by: user.blockedBy } });
  return user;
}

/** Approves (unblocks) a user. Returns null when the user doesn't exist. */
export async function unblockUser(actor, userId) {
  const user = await User.findById(userId);
  if (!user) return null;
  if (!user.blockedAt) return user;
  user.blockedAt = null;
  user.blockedReason = null;
  user.blockedBy = null;
  await user.save();
  await recordActivity(user._id, 'account_unblocked', { meta: { by: String(actor.googleEmail || actor.email).toLowerCase() } });
  return user;
}

/**
 * Bulk-removes same-device accounts (admin only). Never deletes admins, the
 * admin themself, or accounts that don't exist. Each deleted account loses
 * its sessions, settings, permissions and stored data; provider usage events
 * are kept (they feed the platform totals). Returns { deleted, skipped }.
 */
export async function deleteAbuseAccounts(actor, userIds) {
  const { resetData } = await import('./integrations.js');
  const ids = [...new Set((userIds ?? []).map(String))].filter(Boolean);
  let deleted = 0;
  const skipped = [];
  for (const id of ids) {
    const user = await User.findById(id);
    if (!user) { skipped.push({ id, reason: 'not_found' }); continue; }
    if (isAdminUser(user)) { skipped.push({ id, reason: 'admin' }); continue; }
    if (String(user._id) === String(actor._id)) { skipped.push({ id, reason: 'self' }); continue; }
    await resetData(user._id);
    await Promise.all([
      FreeMessageClaim.deleteMany({ userId: user._id }),
      Session.deleteMany({ userId: user._id }),
      Settings.deleteOne({ userId: user._id }),
      Permission.deleteOne({ userId: user._id }),
      AbuseRequest.deleteMany({ userId: user._id }),
      User.deleteOne({ _id: user._id }),
    ]);
    await recordActivity(user._id, 'account_deleted', { meta: { by: String(actor.googleEmail || actor.email).toLowerCase() } });
    deleted += 1;
  }
  return { deleted, skipped };
}
