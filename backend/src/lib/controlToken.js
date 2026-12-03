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
import { isAdminEmail } from '../services/platformState.js';

export const CONTROL_AUDIENCE = 'b0ss-control';

export function controlSigningKey(secret = jwtSecret()) {
  return crypto.createHmac('sha256', secret).update('b0ss-control-token-v1').digest();
}

/**
 * Admin = the account's *Google-verified* email is an owner (ADMIN_EMAILS) or
 * an admin granted from the Admin panel (services/platformState.js).
 * The plain account email is never trusted for this: email/password sign-up and
 * profile edits do not prove anyone owns an address, so without this check anyone
 * could register (or rename their account to) the admin's email and get the admin
 * panel, every user's data and the server switch. Google sign-in, linking Google,
 * and saving a guest with Google record the verified address in googleEmail.
 */
export function isAdminUser(user) {
  if (!user || user.isGuest || !user.googleSub || !user.googleEmail) return false;
  return isAdminEmail(user.googleEmail);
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
