/**
 * Who counts as an admin.
 *
 * There used to be a separate "control token" JWT here for a laptop server
 * controller (start/stop the B0SS containers from the Admin page). The route
 * that minted it was removed (admin.test.js asserts it 404s), but the signer
 * stayed behind as dead code — and it was a trap: it had no admin check of
 * its own and carried the plain, unverified account email, so wiring it up
 * behind any weaker gate would have minted a 14-day server-control token
 * naming the owner's address for a squatter account that merely registered
 * with that email. Dead credential-minting code is pure risk, so the signer
 * is gone; if a controller ever returns, it must mint from googleEmail
 * behind isAdminUser, never from the plain email.
 */
import { isAdminEmail } from '../services/platformState.js';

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
  // Exact shapes only: a torn truthy-string isGuest must not strip a
  // real owner, and a junk googleSub/googleEmail (an array String()-
  // matches an owner address) must never fabricate admin.
  if (!user || user.isGuest === true) return false;
  if (typeof user.googleSub !== 'string' || !user.googleSub) return false;
  if (typeof user.googleEmail !== 'string' || !user.googleEmail) return false;
  return isAdminEmail(user.googleEmail);
}
