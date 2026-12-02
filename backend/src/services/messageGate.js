/**
 * Google message gate.
 *
 * Any account WITHOUT a linked Google identity (guests and email/password
 * accounts alike) may send GUEST_MESSAGE_LIMIT messages in its lifetime
 * (default 1: one message, one reply). After that it must link Google to keep
 * chatting. Accounts with Google linked are never limited.
 *
 * The counter lives on the Mongo account document and is bumped atomically,
 * so two tabs racing cannot both slip past the limit.
 */
import { config } from '../config/env.js';
import { AppError } from '../lib/errors.js';
import { User } from '../db/models/account.js';

export const GOOGLE_REQUIRED_CODE = 'google_login_required';

export const googleRequiredError = () =>
  new AppError(403, GOOGLE_REQUIRED_CODE, 'Sign in with Google to keep chatting.');

const limit = () => Math.max(0, Number(config.GUEST_MESSAGE_LIMIT ?? 1));

/** Messages left before Google is needed; null means unlimited (Google linked). */
export function freeMessagesLeft(user) {
  if (user.googleSub) return null;
  return Math.max(0, limit() - (user.freeMessagesUsed ?? 0));
}

/**
 * Uses one free message for a new user message. Throws 403
 * google_login_required when none are left. No-op for Google-linked accounts.
 */
export async function consumeMessage(userId) {
  const user = await User.findById(userId, { googleSub: 1, freeMessagesUsed: 1 }).lean();
  if (!user) throw googleRequiredError();
  if (user.googleSub) return;
  const updated = await User.findOneAndUpdate(
    { _id: userId, googleSub: null, freeMessagesUsed: { $not: { $gte: limit() } } },
    { $inc: { freeMessagesUsed: 1 } },
    { returnDocument: 'after', projection: { _id: 1 } },
  );
  if (updated) return;
  // Lost the race against a Google link? Then it is fine to continue.
  const again = await User.findById(userId, { googleSub: 1 }).lean();
  if (!again?.googleSub) throw googleRequiredError();
}

/**
 * Re-running a reply (regenerate) does not add a user message, but it is
 * another reply: allowed only while free messages are left or Google is linked.
 */
export async function assertCanReply(userId) {
  const user = await User.findById(userId, { googleSub: 1, freeMessagesUsed: 1 }).lean();
  if (!user) throw googleRequiredError();
  if (user.googleSub) return;
  if ((user.freeMessagesUsed ?? 0) >= limit()) throw googleRequiredError();
}
