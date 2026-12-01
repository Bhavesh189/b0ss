/**
 * Accounts: sign up, sign in, sessions, refresh-token rotation, profile.
 */
import { hash, verify } from '@node-rs/argon2';
import { config } from '../config/env.js';
import { errors } from '../lib/errors.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { User, Session, Settings, Permission } from '../db/models/account.js';
import { signAccessToken } from '../middleware/auth.js';
import { publicAvatarUrl } from './files.js';

// OWASP-recommended argon2id parameters (19 MiB, 2 passes).
const ARGON = { memoryCost: 19456, timeCost: 2, parallelism: 1 };
// A real hash of a random string: verifying against it when the email is unknown
// takes the same time as a real check, so response timing doesn't reveal accounts.
let dummyHash = null;

export const hashPassword = (password) => hash(password, ARGON);

export function toUser(user) {
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    avatarUrl: user.avatarKey ? publicAvatarUrl(user) : null,
  };
}

/** "Chrome on Windows" from a User-Agent header. Coarse on purpose. */
export function describeDevice(ua = '') {
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Firefox\//.test(ua)
          ? 'Firefox'
          : /Safari\//.test(ua)
            ? 'Safari'
            : null;
  const os = /iPhone|iPad/.test(ua)
    ? 'iPhone'
    : /Android/.test(ua)
      ? 'Android'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Mac OS X/.test(ua)
          ? 'Mac'
          : /Linux/.test(ua)
            ? 'Linux'
            : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser || os || 'Unknown device';
}

async function createSession(user, req) {
  const refreshToken = randomToken();
  const session = await Session.create({
    userId: user._id,
    device: describeDevice(req.get('user-agent')),
    refreshHash: sha256(refreshToken),
    expiresAt: new Date(Date.now() + config.SESSION_TTL_DAYS * 86400_000),
  });
  return {
    token: signAccessToken(user._id, session._id),
    refreshToken: `${session._id}.${refreshToken}`,
    user: toUser(user),
  };
}

export async function signup({ name, email, password }, req) {
  if (await User.exists({ email: email.toLowerCase() })) throw errors.conflict('That email is already registered', 'email_taken');
  const user = await User.create({ name, email, passwordHash: await hashPassword(password) });
  await Promise.all([Settings.create({ userId: user._id }), Permission.create({ userId: user._id })]);
  return createSession(user, req);
}

export async function login({ email, password }, req) {
  const user = await User.findOne({ email: email.toLowerCase() });
  dummyHash ??= await hashPassword(randomToken());
  const ok = await verify(user?.passwordHash ?? dummyHash, password).catch(() => false);
  if (!user || !ok) throw errors.unauthorized('Email or password is not correct');
  return createSession(user, req);
}

/**
 * Rotating refresh tokens. Presenting a refresh token that was already used means
 * it was copied — we revoke the whole session so the thief and the victim both
 * have to sign in again (the victim can, the thief can't).
 */
export async function refresh(rawToken) {
  const [sessionId, secret] = String(rawToken || '').split('.');
  if (!sessionId || !secret || !/^[a-f0-9]{24}$/.test(sessionId)) throw errors.unauthorized();
  const session = await Session.findById(sessionId);
  if (!session || session.revokedAt || session.expiresAt < new Date()) throw errors.unauthorized();
  const presented = sha256(secret);
  if (session.previousRefreshHashes.includes(presented)) {
    session.revokedAt = new Date();
    await session.save();
    throw errors.unauthorized('This session was signed out for your safety');
  }
  if (presented !== session.refreshHash) throw errors.unauthorized();
  const next = randomToken();
  session.previousRefreshHashes = [...session.previousRefreshHashes.slice(-20), presented];
  session.refreshHash = sha256(next);
  session.lastActiveAt = new Date();
  await session.save();
  const user = await User.findById(session.userId);
  if (!user) throw errors.unauthorized();
  return { token: signAccessToken(user._id, session._id), refreshToken: `${session._id}.${next}`, user: toUser(user) };
}

export async function logout(session) {
  await Session.updateOne({ _id: session._id }, { revokedAt: new Date() });
}

export async function updateProfile(user, { name, email }) {
  if (email && email.toLowerCase() !== user.email) {
    if (await User.exists({ email: email.toLowerCase(), _id: { $ne: user._id } })) {
      throw errors.conflict('That email is already registered', 'email_taken');
    }
    user.email = email;
  }
  if (name) user.name = name;
  await user.save();
  return toUser(user);
}

export async function changePassword(user, currentSession, { currentPassword, newPassword }) {
  const ok = await verify(user.passwordHash, currentPassword).catch(() => false);
  // 403, never 401: a wrong current password must not log the user out.
  if (!ok) throw errors.wrongPassword();
  user.passwordHash = await hashPassword(newPassword);
  await user.save();
  // Changing the password signs out every other device.
  await Session.updateMany({ userId: user._id, _id: { $ne: currentSession._id }, revokedAt: null }, { revokedAt: new Date() });
}

export async function listSessions(userId, currentSessionId) {
  const sessions = await Session.find({ userId, revokedAt: null, expiresAt: { $gt: new Date() } }).sort({ lastActiveAt: -1 });
  return sessions.map((s) => ({
    id: String(s._id),
    device: s.device,
    location: s.location ?? null,
    lastActiveAt: s.lastActiveAt.toISOString(),
    current: String(s._id) === String(currentSessionId),
  }));
}

export async function revokeSession(userId, sessionId) {
  const res = await Session.updateOne({ _id: sessionId, userId, revokedAt: null }, { revokedAt: new Date() });
  if (!res.matchedCount) throw errors.notFound('Session');
}

export async function revokeOtherSessions(userId, currentSessionId) {
  await Session.updateMany({ userId, _id: { $ne: currentSessionId }, revokedAt: null }, { revokedAt: new Date() });
}
