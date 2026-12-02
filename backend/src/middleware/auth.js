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

/** Verifies a token and loads its user + live session. Throws 401 on any problem. */
export async function authenticateToken(token) {
  if (!token) throw errors.unauthorized();
  let claims;
  try {
    claims = jwt.verify(token, jwtSecret(), { algorithms: ['HS256'], issuer: 'b0ss' });
  } catch {
    throw errors.unauthorized();
  }
  const session = await Session.findById(claims.sid);
  if (!session || session.revokedAt || String(session.userId) !== claims.sub || session.expiresAt < new Date()) {
    throw errors.unauthorized();
  }
  const user = await User.findById(claims.sub);
  if (!user) throw errors.unauthorized();

  // Touch the session at most once a minute to keep writes cheap.
  if (Date.now() - session.lastActiveAt.getTime() > 60_000) {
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
