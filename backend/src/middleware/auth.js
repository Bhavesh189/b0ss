/**
 * Authentication middleware.
 *
 * Access tokens are JWTs (HS256) with { sub: userId, sid: sessionId }. Every
 * request checks that the session still exists and is not revoked, so "sign
 * out" and "sign out other sessions" take effect immediately.
 */
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { config } from '../config/env.js';
import { AppError, errors } from '../lib/errors.js';
import { Session, User } from '../db/models/account.js';

let devSecret = null;
export function jwtSecret() {
  if (config.JWT_SECRET) return config.JWT_SECRET;
  devSecret ??= crypto.randomBytes(48).toString('hex'); // dev/test only, see env.js
  return devSecret;
}

export function signAccessToken(userId, sessionId) {
  return jwt.sign({ sub: String(userId), sid: String(sessionId) }, jwtSecret(), {
    algorithm: 'HS256',
    expiresIn: config.ACCESS_TOKEN_TTL_SECONDS,
    issuer: 'b0ss',
  });
}

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;

/**
 * A stored session row is live only when it is unrevoked and carries a
 * real, future expiry. Anything torn (null/string/object expiresAt,
 * invalid Date) fails closed: comparing junk raw never reads as past,
 * so a torn row used to authenticate forever. Shared with refresh().
 */
export function isLiveSession(session) {
  if (!session || session.revokedAt) return false;
  const expiresAt = session.expiresAt;
  return expiresAt instanceof Date
    && Number.isFinite(expiresAt.getTime())
    && expiresAt.getTime() >= Date.now();
}

// A torn stored row can make Mongoose hydration throw Cast/Validation
// errors; that is a dead session (401), not a server fault (500). Real
// DB failures still propagate.
async function findByIdOr401(model, id, lean = false) {
  try {
    const query = model.findById(id);
    return await (lean ? query.lean() : query);
  } catch (err) {
    if (err?.name === 'CastError' || err?.name === 'ValidationError') throw errors.unauthorized();
    throw err;
  }
}

/** Verifies a token and loads its user + live session. Throws 401 on any problem. */
export async function authenticateToken(token) {
  if (!token || typeof token !== 'string') throw errors.unauthorized();
  let claims;
  try {
    claims = jwt.verify(token, jwtSecret(), { algorithms: ['HS256'], issuer: 'b0ss' });
  } catch {
    throw errors.unauthorized();
  }
  // Junk claims are a clean 401, never a CastError 500 from findById.
  if (!OBJECT_ID_RE.test(claims?.sid || '') || !OBJECT_ID_RE.test(claims?.sub || '')) {
    throw errors.unauthorized();
  }
  // Lean: a torn device/date field must not fail hydration for the row.
  const session = await findByIdOr401(Session, claims.sid, true);
  if (!isLiveSession(session) || String(session.userId) !== claims.sub.toLowerCase()) {
    throw errors.unauthorized();
  }
  const user = await findByIdOr401(User, claims.sub);
  if (!user) throw errors.unauthorized();

  // Touch the session at most once a minute to keep writes cheap. A
  // torn lastActiveAt (null/string/object) just gets repaired by the
  // touch instead of throwing on every request.
  const lastActive = session.lastActiveAt instanceof Date ? session.lastActiveAt.getTime() : NaN;
  if (!Number.isFinite(lastActive) || Date.now() - lastActive > 60_000) {
    Session.updateOne({ _id: session._id }, { lastActiveAt: new Date() }).catch(() => {});
  }
  return { user, session };
}

export function requireAuth() {
  return async (req, _res, next) => {
    try {
      const header = req.get('authorization') || '';
      const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
      const { user, session } = await authenticateToken(token);
      req.user = user;
      req.userId = String(user._id);
      req.session = session;
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * For features that hold real credentials or money (Armory platform tokens,
 * connectors, wallet top-ups). Guests can hunt, but must save their account
 * first — a guest lives in one browser's storage and is easy to lose.
 */
export function requireFullAccount() {
  return (req, _res, next) => {
    if (req.user?.isGuest) return next(new AppError(403, 'guest_restricted', 'Create an account to use this'));
    next();
  };
}
