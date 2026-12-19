/**
 * Cron cycle 2026-12-19 (backend): the laptop-controller route that minted
 * "control tokens" was removed (admin.test.js asserts 404), but its signer
 * stayed in lib/controlToken.js as dead code with no admin check of its own,
 * carrying the plain unverified account email. Proven before the fix: a
 * squatter whose plain email was the owner's address (Google-verified as
 * someone else, isAdminUser false) still got a 14-day server-control JWT
 * naming the owner — one careless re-wire away from handing out the server
 * switch. The signer, its key derivation and its TTL config are deleted;
 * isAdminUser (Google-verified email only) is all that remains.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ADMIN_EMAILS = 'owner@example.com';
const mod = await import('../src/lib/controlToken.js');
const { isAdminUser } = mod;

test('no control-token signer survives to be re-wired', () => {
  assert.equal(mod.signControlToken, undefined);
  assert.equal(mod.controlSigningKey, undefined);
  assert.equal(mod.CONTROL_AUDIENCE, undefined);
});

test('admin is the Google-verified address, never the plain email', () => {
  // Real owner: Google-verified as the owner address.
  assert.equal(isAdminUser({ email: 'whatever@example.com', googleSub: 'g1', googleEmail: 'owner@example.com' }), true);
  assert.equal(isAdminUser({ googleSub: 'g1', googleEmail: 'Owner@Example.COM' }), true);
  // Squatter: plain email is the owner's, Google says someone else.
  assert.equal(isAdminUser({ email: 'owner@example.com', googleSub: 'g2', googleEmail: 'attacker@gmail.com' }), false);
  // Squatter: plain email only, no Google at all.
  assert.equal(isAdminUser({ email: 'owner@example.com' }), false);
  // Verified address present but no Google subject / guest account.
  assert.equal(isAdminUser({ email: 'owner@example.com', googleEmail: 'owner@example.com' }), false);
  assert.equal(isAdminUser({ isGuest: true, googleSub: 'g3', googleEmail: 'owner@example.com' }), false);
  assert.equal(isAdminUser(null), false);
  assert.equal(isAdminUser(undefined), false);
  assert.equal(isAdminUser({}), false);
});
