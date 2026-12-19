/**
 * Non-stop cycle — recharge card balance fallback was dead. On a fresh
 * load there is no 402 notice, so RechargeCard falls back to
 * user.rechargedAt to choose "balance finished" over "free message
 * used" — but toUser never sent rechargedAt, so a paid user whose
 * balance ran out always saw the free-message copy. The gate's own
 * variant check also trusted raw shapes: a junk truthy rechargedAt or
 * a string balanceMinor read as "balance". One junk-safe source now
 * feeds both: toUser sends a real ISO date or null, and the gate
 * variant uses the same check. Valid rows stay exact.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.PLATFORM_MODE_DEFAULT = 'production';
process.env.GUEST_MESSAGE_LIMIT = '1';

const { toUser } = await import('../src/services/accounts.js');
const { rechargeRequiredError } = await import('../src/services/messageGate.js');

const ID = '0123456789abcdef01234567';
const base = {
  _id: ID,
  name: 'Bhavesh Sharma',
  email: 'bhavesh@example.com',
  isGuest: false,
  googleSub: 'google-sub-1',
  credits: 0,
  freeMessagesUsed: 1,
  blockedAt: null,
  language: 'en',
};
const WHEN = new Date('2026-12-01T10:30:00.000Z');

test('toUser sends a real rechargedAt so the card fallback can fire', () => {
  assert.equal(toUser({ ...base, rechargedAt: WHEN }).rechargedAt, WHEN.toISOString());
  assert.equal(toUser({ ...base, rechargedAt: WHEN.toISOString() }).rechargedAt, WHEN.toISOString());
});

test('toUser sends null, never junk, when there is no real recharge', () => {
  for (const junk of [undefined, null, {}, [], 'junk', '2026-13-99', 1764585000000, true, new Date('nope')]) {
    assert.equal(toUser({ ...base, rechargedAt: junk }).rechargedAt, null, String(junk));
  }
});

test('gate variant agrees with what toUser sends', () => {
  const variant = (user) => rechargeRequiredError(user).details.variant;
  assert.equal(variant({ ...base, rechargedAt: WHEN }), 'balance');
  assert.equal(variant({ ...base, rechargedAt: WHEN.toISOString() }), 'balance');
  assert.equal(variant({ ...base, rechargedAt: null, balanceMinor: 500 }), 'balance');
  assert.equal(variant({ ...base, rechargedAt: null, balanceMinor: 0 }), 'free');
  // Junk must not fabricate a paid history.
  assert.equal(variant({ ...base, rechargedAt: 'junk' }), 'free');
  assert.equal(variant({ ...base, rechargedAt: {} }), 'free');
  assert.equal(variant({ ...base, rechargedAt: null, balanceMinor: '500' }), 'free');
  assert.equal(variant({ ...base, rechargedAt: null, balanceMinor: NaN }), 'free');
});
