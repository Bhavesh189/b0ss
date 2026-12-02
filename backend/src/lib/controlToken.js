/**
 * Control tokens for the laptop server controller (Admin page).
 *
 * The controller on Bhavesh's laptop can start/stop the B0SS containers, so it
 * must not accept normal access tokens. Admins get a separate JWT:
 *   - signed with a key DERIVED from JWT_SECRET (HMAC "b0ss-control-token-v1"),
 *     so an access token can never pass as a control token and vice versa
 *   - iss "b0ss", aud "b0ss-control", typ "control", carries the admin email
 * The controller re-checks the email against its own ADMIN_EMAILS list.
 */
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config/env.js';
import { jwtSecret } from '../middleware/auth.js';

export const CONTROL_AUDIENCE = 'b0ss-control';

export function controlSigningKey(secret = jwtSecret()) {
  return crypto.createHmac('sha256', secret).update('b0ss-control-token-v1').digest();
}

/** True only for a saved (non-guest) account whose email is in ADMIN_EMAILS. */
export function isAdminUser(user) {
  if (!user || user.isGuest || !user.email) return false;
  return config.adminEmails.includes(String(user.email).toLowerCase());
}

export function signControlToken(user) {
  const ttl = config.CONTROL_TOKEN_TTL_SECONDS;
  const token = jwt.sign({ sub: String(user._id), email: String(user.email).toLowerCase(), typ: 'control' }, controlSigningKey(), {
    algorithm: 'HS256',
    expiresIn: ttl,
    issuer: 'b0ss',
    audience: CONTROL_AUDIENCE,
  });
  return { token, expiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
}
