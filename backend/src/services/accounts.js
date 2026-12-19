/**
 * Accounts: sign up, sign in, sessions, refresh-token rotation, profile.
 */
import { hash, verify } from '@node-rs/argon2';
import { config } from '../config/env.js';
import { AppError, errors } from '../lib/errors.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { User, Session, Settings, Permission, GUEST_EMAIL_DOMAIN } from '../db/models/account.js';
import { verifyGoogleIdToken } from '../lib/googleIdToken.js';
import { signAccessToken, isLiveSession } from '../middleware/auth.js';
import { publicAvatarUrl } from './files.js';
import { freeMessagesLeft, accessMode, deviceHashFromReq, rechargedAtOf } from './messageGate.js';
import { isAdminUser } from '../lib/controlToken.js';
import { platformMode, isAdminEmail } from './platformState.js';
import { autoBlockIfAbusive, isBlocked } from './abuse.js';
import { recordActivity, touchLastLogin } from './activity.js';
import { safePictureUrl } from '../lib/pictureUrl.js';

export { safePictureUrl };

// OWASP-recommended argon2id parameters (19 MiB, 2 passes).
const ARGON = { memoryCost: 19456, timeCost: 2, parallelism: 1 };
// A real hash of a random string: verifying against it when the email is unknown
// takes the same time as a real check, so response timing doesn't reveal accounts.
let dummyHash = null;

export const hashPassword = (password) => hash(password, ARGON);

/** Saves / refreshes the Google photo from verified ID-token claims. */
function applyGooglePicture(user, claims) {
  const picture = safePictureUrl(claims?.picture);
  if (picture && user.googlePictureUrl !== picture) user.googlePictureUrl = picture;
}

// The signed-in user coerces at the source (same caps the frontend edge
// enforces): a torn/imported row must never hand clients an object or
// unbounded name/email/language, a truthy-string isGuest must not hide a
// real email, an object passwordHash/googleSub must not fabricate
// hasPassword/googleLinked, and a junk avatarKey must not sign a
// "[object Object]" URL over a valid Google photo. Valid rows exact.
const cleanUserText = (value, max) => (typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max)
  : '');
const hasSecret = (value) => typeof value === 'string' && value.length > 0;
export function toUser(user) {
  const rawId = user?._id;
  const id = typeof rawId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(rawId)
    ? rawId
    : rawId && /^[a-f0-9]{24}$/i.test(String(rawId)) ? String(rawId) : '';
  const isGuest = user?.isGuest === true;
  const email = cleanUserText(user?.email, 254);
  const blocked = isBlocked(user);
  const access = accessMode(user);
  return {
    id,
    name: cleanUserText(user?.name, 60),
    // Guests (and a torn row still carrying the placeholder address)
    // never show an email.
    email: isGuest || !email || email.toLowerCase().endsWith(`@${GUEST_EMAIL_DOMAIN}`) ? null : email,
    // An uploaded avatar wins; otherwise the Google profile photo.
    // publicAvatarUrl fails closed on a junk key/id, so the Google
    // photo shows instead of a signed junk URL.
    avatarUrl: publicAvatarUrl(user) ?? safePictureUrl(user?.googlePictureUrl),
    isGuest,
    // Lets Settings decide whether "Change password" means change or set.
    hasPassword: hasSecret(user?.passwordHash),
    googleLinked: hasSecret(user?.googleSub),
    // Message gate: the one free message, then a recharged wallet (null = unlimited/admin).
    freeMessagesLeft: freeMessagesLeft(user),
    access, // admin | paid | free | blocked
    needsRecharge: access === 'blocked' && !blocked,
    // Real ISO date or null (same source as the gate variant): lets the
    // recharge card pick "balance finished" over "free message used"
    // on a fresh load, when there is no 402 notice to read it from.
    rechargedAt: rechargedAtOf(user),
    // Blocked accounts (too many accounts from one device, or by an admin) see
    // the notice in chat and can reach Support; they cannot send messages.
    blocked,
    // Language detected locally from the user's messages (for zero-token notices).
    language: cleanUserText(user?.language, 16) || null,
    // Owners (ADMIN_EMAILS) and admins granted in the panel, Google-verified only.
    isAdmin: isAdminUser(user),
    // 'test' | 'production' (Admin panel switch). The UI shows the testing notice.
    platformMode: platformMode(),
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

async function createSession(user, req, method = null) {
  const refreshToken = randomToken();
  const device = describeDevice(req.get('user-agent'));
  if (method) await recordActivity(user._id, 'login', { method, device });
  const session = await Session.create({
    userId: user._id,
    device,
    refreshHash: sha256(refreshToken),
    expiresAt: new Date(Date.now() + config.SESSION_TTL_DAYS * 86400_000),
  });
  return {
    token: signAccessToken(user._id, session._id),
    refreshToken: `${session._id}.${refreshToken}`,
    user: toUser(user),
  };
}

/** Every new account (normal, guest or Google) gets its settings and permission rows. */
/**
 * Caps brand-new accounts per network (SIGNUP_MAX_PER_IP_PER_HOUR), on top of the
 * route rate limit. Uses the hashed IP stored on each account, so it holds across
 * restarts and server instances.
 */
async function assertSignupAllowed(ipHash) {
  // Tests sign up many accounts from 127.0.0.1; they get a much bigger bucket.
  const max = config.SIGNUP_MAX_PER_IP_PER_HOUR * (config.isTest ? 100 : 1);
  if (!ipHash || !max) return;
  const recent = await User.countDocuments({ signupIpHash: ipHash, createdAt: { $gte: new Date(Date.now() - 3600_000) } });
  if (recent >= max) throw Object.assign(errors.rateLimited(3600), { message: 'Too many new accounts from this network. Please try again later.' });
}

async function createAccount(fields, { method = null, req = null } = {}) {
  const signupIpHash = req?.ip ? sha256(`ip:${req.ip}`) : undefined;
  if (!fields.isGuest) await assertSignupAllowed(signupIpHash);
  // The browser device id (hashed): backs the many-accounts-from-one-device
  // rule. Guests carry it as guestDeviceHash; everyone else stores it here.
  const createdDeviceHash = deviceHashFromReq(req) ?? (fields.isGuest ? fields.guestDeviceHash : undefined);
  const user = await User.create({ ...fields, ...(signupIpHash && { signupIpHash }), ...(createdDeviceHash && { createdDeviceHash }) });
  const device = req ? describeDevice(req.get('user-agent')) : null;
  await recordActivity(user._id, 'signup', { method, device });
  if (fields.isGuest) await recordActivity(user._id, 'guest_created', { method: 'guest', device });
  await Promise.all([Settings.create({ userId: user._id }), Permission.create({ userId: user._id })]);
  // Too many accounts from this device? The new account is created blocked
  // (admin accounts never count and are never blocked). The restore request
  // is already in the Admin Inbox.
  if (!fields.isGuest && createdDeviceHash && !isAdminEmail(fields.email)) {
    if (await autoBlockIfAbusive(user, createdDeviceHash)) {
      // The update above ran in the database; keep this object in step so the
      // signup response already says blocked.
      user.blockedAt = new Date();
      user.blockedReason = 'device_abuse';
      user.blockedBy = 'auto';
    }
  }
  return user;
}

async function assertEmailFree(email, exceptUserId = null) {
  const filter = { email: email.toLowerCase(), ...(exceptUserId ? { _id: { $ne: exceptUserId } } : {}) };
  if (await User.exists(filter)) throw errors.conflict('That email is already registered', 'email_taken');
}

export async function signup({ name, email, password }, req) {
  await assertEmailFree(email);
  const user = await createAccount({ name, email, passwordHash: await hashPassword(password) }, { method: 'email', req });
  return createSession(user, req, 'email');
}

/* ------------------------------------------------------------------ guests */

/**
 * "Continue as guest". The browser makes a random 128-bit device id once and
 * keeps it in localStorage; we store only its SHA-256. The same device id always
 * returns the same guest account, so one device = one guest.
 *
 * Honest limit: on the web a "device" is really that browser's storage. Clearing
 * site data or using another browser/profile makes a new device id, and so a new
 * guest. True hardware binding isn't possible (or desirable) from a website.
 */
export async function continueAsGuest({ deviceId }, req) {
  const guestDeviceHash = sha256(`device:${deviceId}`);
  const existing = await User.findOne({ guestDeviceHash, isGuest: true });
  if (existing) return createSession(existing, req, 'guest');

  // Cap brand-new guests per IP per day. Stored on the account (hashed IP), so the
  // cap survives restarts and works with more than one server instance.
  const guestIpHash = sha256(`ip:${req.ip}`);
  const since = new Date(Date.now() - 86400_000);
  const recent = await User.countDocuments({ guestIpHash, createdAt: { $gte: since } });
  if (recent >= config.GUEST_MAX_NEW_PER_IP_PER_DAY) {
    throw Object.assign(errors.rateLimited(3600), { message: 'Too many guest accounts from this network today. Please create an account instead.' });
  }

  const tag = guestDeviceHash.slice(0, 4).toUpperCase();
  try {
    const user = await createAccount({
      name: `Guest ${tag}`,
      email: `${randomToken(12).toLowerCase()}@${GUEST_EMAIL_DOMAIN}`,
      isGuest: true,
      guestDeviceHash,
      guestIpHash,
    }, { method: 'guest', req });
    return createSession(user, req, 'guest');
  } catch (err) {
    // Two tabs racing on first visit: the unique index lets one win; reuse it.
    if (err?.code === 11000) {
      const winner = await User.findOne({ guestDeviceHash, isGuest: true });
      if (winner) return createSession(winner, req, 'guest');
    }
    throw err;
  }
}

function assertGuest(user) {
  if (!user.isGuest) throw errors.conflict('This account is already saved', 'not_a_guest');
}

/** Turns the signed-in guest into a full account. Same user id, so every hunt, file and memory stays. */
export async function upgradeGuest(user, { name, email, password }) {
  assertGuest(user);
  await assertEmailFree(email, user._id);
  user.set({ name: name || user.name, email, passwordHash: await hashPassword(password), isGuest: false });
  // Unlink the device: continuing as guest on it later must never open this (now private) account.
  user.set({ guestDeviceHash: undefined, guestIpHash: undefined });
  await user.save();
  await recordActivity(user._id, 'guest_upgraded', { method: 'email' });
  return { user: toUser(user) };
}

/* ------------------------------------------------------------------ google */

function requireGoogle() {
  if (!config.googleSignInConfigured) {
    throw new AppError(503, 'google_not_configured', 'Sign in with Google is not set up on this server yet');
  }
}

/**
 * Sign in with Google. Finds the account by Google id; otherwise links an existing
 * account with the same email — only when Google says the email is verified, or
 * anyone could claim someone else's address — otherwise creates a new account.
 */
export async function signInWithGoogle({ credential }, req) {
  requireGoogle();
  const claims = await verifyGoogleIdToken(credential);
  let user = await User.findOne({ googleSub: claims.sub });

  if (!user && claims.email && claims.email_verified) {
    user = await User.findOne({ email: claims.email.toLowerCase(), isGuest: { $ne: true } });
    if (user) {
      // The existing account's email was never verified, so whoever created it may
      // not own the address (pre-registration hijack). Google just proved the real
      // owner is here: drop the old password and sign out every other session, so
      // only this Google login keeps access.
      const hadPassword = Boolean(user.passwordHash);
      user.googleSub = claims.sub;
      user.googleEmail = claims.email.toLowerCase();
      user.passwordHash = undefined;
      applyGooglePicture(user, claims);
      await user.save();
      if (hadPassword) await Session.updateMany({ userId: user._id, revokedAt: null }, { revokedAt: new Date() });
      await recordActivity(user._id, 'google_linked', { method: 'google', device: describeDevice(req.get('user-agent')) });
    }
  } else if (user) {
    // Returning Google user: keep the profile photo and verified email current.
    applyGooglePicture(user, claims);
    if (claims.email && claims.email_verified) user.googleEmail = claims.email.toLowerCase();
    if (user.isModified('googlePictureUrl') || user.isModified('googleEmail')) await user.save();
  }

  if (!user) {
    if (!claims.email || !claims.email_verified) {
      throw new AppError(422, 'google_email_unverified', 'Your Google account email is not verified');
    }
    await assertEmailFree(claims.email);
    user = await createAccount({
      name: String(claims.name || claims.given_name || claims.email.split('@')[0]).slice(0, 60),
      email: claims.email,
      googleSub: claims.sub,
      googleEmail: claims.email.toLowerCase(),
      googlePictureUrl: safePictureUrl(claims.picture) ?? undefined,
    }, { method: 'google', req });
  }
  return createSession(user, req, 'google');
}

/** Saves a guest by linking a Google account to it (keeps all guest data). */
export async function upgradeGuestWithGoogle(user, { credential }) {
  requireGoogle();
  assertGuest(user);
  const claims = await verifyGoogleIdToken(credential);
  if (!claims.email || !claims.email_verified) {
    throw new AppError(422, 'google_email_unverified', 'Your Google account email is not verified');
  }
  if (await User.exists({ googleSub: claims.sub })) {
    throw errors.conflict('That Google account already has a B0SS account. Sign in with Google instead.', 'google_taken');
  }
  await assertEmailFree(claims.email, user._id);
  user.set({
    name: String(claims.name || user.name).slice(0, 60),
    email: claims.email,
    googleSub: claims.sub,
    googleEmail: claims.email.toLowerCase(),
    isGuest: false,
    guestDeviceHash: undefined,
    guestIpHash: undefined,
  });
  applyGooglePicture(user, claims);
  await user.save();
  await recordActivity(user._id, 'google_linked', { method: 'google', meta: { via: 'guest_upgrade' } });
  return { user: toUser(user) };
}

/**
 * Links a Google account to the signed-in email/password account (the Google
 * message gate's way forward). Same token checks as Sign in with Google. The
 * account keeps its own email and password; Google's email is stored alongside.
 */
export async function linkGoogle(user, { credential }) {
  requireGoogle();
  if (user.isGuest) {
    throw new AppError(400, 'use_guest_upgrade', 'Guests link Google through /auth/guest/upgrade/google');
  }
  const claims = await verifyGoogleIdToken(credential);
  if (!claims.email || !claims.email_verified) {
    throw new AppError(422, 'google_email_unverified', 'Your Google account email is not verified');
  }
  if (user.googleSub && user.googleSub !== claims.sub) {
    throw errors.conflict('A different Google account is already linked to this account.', 'google_already_linked');
  }
  const owner = await User.findOne({ googleSub: claims.sub }, { _id: 1 }).lean();
  if (owner && String(owner._id) !== String(user._id)) {
    throw errors.conflict('That Google account is already linked to another B0SS account.', 'google_taken');
  }
  user.set({ googleSub: claims.sub, googleEmail: claims.email.toLowerCase() });
  applyGooglePicture(user, claims);
  try {
    await user.save();
  } catch (err) {
    // Unique index race: someone linked the same Google account a moment ago.
    if (err?.code === 11000) throw errors.conflict('That Google account is already linked to another B0SS account.', 'google_taken');
    throw err;
  }
  await recordActivity(user._id, 'google_linked', { method: 'google', meta: { via: 'link' } });
  return { user: toUser(user) };
}

export async function login({ email, password }, req) {
  const user = await User.findOne({ email: email.toLowerCase(), isGuest: { $ne: true } });
  dummyHash ??= await hashPassword(randomToken());
  // Google-only accounts have no password: verify against the dummy so they simply fail.
  const ok = await verify(user?.passwordHash ?? dummyHash, password).catch(() => false);
  if (!user?.passwordHash || !ok) throw errors.unauthorized('Email or password is not correct');
  return createSession(user, req, 'email');
}

/**
 * Rotating refresh tokens. Presenting a refresh token that was already used means
 * it was copied — we revoke the whole session so the thief and the victim both
 * have to sign in again (the victim can, the thief can't).
 */
export async function refresh(rawToken) {
  const [sessionId, secret] = String(rawToken || '').split('.');
  if (!sessionId || !secret || !/^[a-f0-9]{24}$/.test(sessionId)) throw errors.unauthorized();
  // Lean + isLiveSession: a torn row (junk expiry/device/date) fails
  // closed with 401 instead of hydrating into a 500 or living forever.
  const session = await Session.findById(sessionId).lean();
  if (!isLiveSession(session)) throw errors.unauthorized();
  const presented = sha256(secret);
  // A torn previous-hash list fails closed; a stored string must never
  // substring-match the presented hash, an object must never throw.
  if (!Array.isArray(session.previousRefreshHashes)) throw errors.unauthorized();
  const previous = session.previousRefreshHashes.filter((h) => typeof h === 'string');
  if (previous.includes(presented)) {
    await Session.updateOne({ _id: session._id }, { revokedAt: new Date() });
    throw errors.unauthorized('This session was signed out for your safety');
  }
  if (typeof session.refreshHash !== 'string' || presented !== session.refreshHash) {
    throw errors.unauthorized();
  }
  if (!/^[a-f0-9]{24}$/i.test(String(session.userId || ''))) throw errors.unauthorized();
  const user = await User.findById(session.userId).catch((err) => {
    if (err?.name === 'CastError' || err?.name === 'ValidationError') throw errors.unauthorized();
    throw err;
  });
  if (!user) throw errors.unauthorized();
  const next = randomToken();
  // Atomic claim on the presented hash: two concurrent refreshes of one
  // secret rotate exactly once; the loser is a clean 401 and does not
  // revoke the winner (sequential replay above still revokes).
  const claimed = await Session.updateOne(
    { _id: session._id, refreshHash: presented, revokedAt: null },
    {
      $set: {
        previousRefreshHashes: [...previous.slice(-20), presented],
        refreshHash: sha256(next),
        lastActiveAt: new Date(),
      },
    },
  );
  if (claimed.matchedCount !== 1) throw errors.unauthorized();
  // A refresh proves the user is still here: keep "Last login" fresh, throttled
  // to once per ~10 min (touchLastLogin never throws).
  await touchLastLogin(user._id);
  return { token: signAccessToken(user._id, session._id), refreshToken: `${session._id}.${next}`, user: toUser(user) };
}

export async function logout(session) {
  await Session.updateOne({ _id: session._id }, { revokedAt: new Date() });
  await recordActivity(session.userId, 'logout', { device: session.device ?? null });
}

export async function updateProfile(user, { name, email, currentPassword }) {
  if (email && user.isGuest) throw errors.forbidden('Save your account to add an email');
  if (email && email.toLowerCase() !== user.email) {
    // Email is the login + Google-link key: changing it needs proof it is
    // really you, not just a held session (lockout + persistence path).
    if (!user.passwordHash) throw errors.forbidden('Your email is managed by Google sign-in and cannot be changed here');
    const ok = await verify(user.passwordHash, currentPassword || '').catch(() => false);
    if (!ok) throw errors.wrongPassword();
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
  if (user.isGuest) throw errors.forbidden('Save your account first to set a password');
  // Accounts created with Google have no password yet; they may set one without a current password.
  const ok = !user.passwordHash || (await verify(user.passwordHash, currentPassword || '').catch(() => false));
  // 403, never 401: a wrong current password must not log the user out.
  if (!ok) throw errors.wrongPassword();
  user.passwordHash = await hashPassword(newPassword);
  await user.save();
  // Changing the password signs out every other device.
  await Session.updateMany({ userId: user._id, _id: { $ne: currentSession._id }, revokedAt: null }, { revokedAt: new Date() });
}

// Session rows read junk-safe at source (same caps/fallback the Security
// panel enforces): device/location have no schema maxlength, and one torn
// row must never 500 the whole list or fabricate "This device".
const SESSION_TEXT_CAP = 120;
const SESSION_LIST_CAP = 200;

function cleanSessionText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, SESSION_TEXT_CAP);
}

export function toSessionRow(s, currentSessionId) {
  const id = s?._id != null ? String(s._id) : '';
  const at = s?.lastActiveAt instanceof Date
    ? s.lastActiveAt
    : (typeof s?.lastActiveAt === 'string' || typeof s?.lastActiveAt === 'number')
      ? new Date(s.lastActiveAt)
      : null;
  return {
    id,
    device: cleanSessionText(s?.device) || 'Unknown device',
    location: cleanSessionText(s?.location) || null,
    lastActiveAt: at && !Number.isNaN(at.getTime()) ? at.toISOString() : null,
    current: Boolean(id) && id === String(currentSessionId ?? ''),
  };
}

export async function listSessions(userId, currentSessionId) {
  const filter = { userId, revokedAt: null, expiresAt: { $gt: new Date() } };
  // Lean: a junk stored value must reach the mapper, not fail hydration
  // for every row. Capped like the panel; the current session is always
  // present so "This device" never falls off a long list.
  const sessions = await Session.find(filter).sort({ lastActiveAt: -1 }).limit(SESSION_LIST_CAP).lean();
  const currentId = currentSessionId != null ? String(currentSessionId) : '';
  if (currentId && !sessions.some((s) => String(s._id) === currentId)) {
    const current = await Session.findOne({ ...filter, _id: currentId }).lean().catch(() => null);
    if (current) sessions.unshift(current);
  }
  return sessions.slice(0, SESSION_LIST_CAP).map((s) => toSessionRow(s, currentId));
}

export async function revokeSession(userId, sessionId) {
  const res = await Session.updateOne({ _id: sessionId, userId, revokedAt: null }, { revokedAt: new Date() });
  if (!res.matchedCount) throw errors.notFound('Session');
}

export async function revokeOtherSessions(userId, currentSessionId) {
  await Session.updateMany({ userId, _id: { $ne: currentSessionId }, revokedAt: null }, { revokedAt: new Date() });
}
