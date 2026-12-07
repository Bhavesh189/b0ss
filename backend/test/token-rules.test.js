/**
 * Token rules (Bhavesh, voice call 2026-12-07 ~14:26 IST — replaces the
 * per-account daily-cap plan):
 *   1. Admin (Google-verified): unlimited, no caps of any kind.
 *   2. Guest / no Google login: 20,000 tokens total free (lifetime), then
 *      the Google-signup card.
 *   3. Google-login user, not paid: 50,000 tokens total free (lifetime),
 *      then the recharge card. Per-message 25,000 cap unchanged.
 *   4. Anyone with a bought or admin-granted balance: may use their whole
 *      balance — NO daily token cap at all.
 *
 * Fails on the old code: the old server-wide USER_DAILY_TOKEN_CAP (3,000,000)
 * blocks a 10M-balance user at 3M/day, and the old guest default (15,000)
 * blocks a guest at 15,000 free tokens.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const ADMIN_EMAIL = `rules-admin-${Date.now()}@example.com`;
process.env.ADMIN_EMAILS = ADMIN_EMAIL;
process.env.TEST_SIGNUP_CREDITS = '0';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signup } = t;
const { User } = await import('../src/db/models/account.js');
const { UsageCounter } = await import('../src/db/models/billing.js');
const { dayKey, assertWithinBudget, getTokenUsage } = await import('../src/services/metering.js');
const { assertTokenCap, tokenCapFor } = await import('../src/services/abuse.js');

const OLD_DAILY_CAP = 3_000_000;
const GUEST_CAP = 20_000;
const FREE_CAP = 50_000;

let admin;
let paid;
let guest;
let freeUser;

const seedToday = (userId, tokens) => UsageCounter.updateOne({ userId, period: dayKey() }, { $set: { tokens } }, { upsert: true });
const seedFreeTokens = (userId, tokens) => UsageCounter.updateOne({ userId, period: 'all' }, { $set: { freeTokens: tokens } }, { upsert: true });
const freshUser = (id) => User.findById(id).lean();

test('setup users', async () => {
  admin = await t.signupAdmin('Admin', ADMIN_EMAIL);
  paid = await signup('Paid Pat');
  await User.updateOne({ _id: paid.user.id }, { $set: { credits: 10_000_000 } });
  const g = await request.post('/v1/auth/guest').send({ deviceId: crypto.randomBytes(16).toString('hex') });
  assert.equal(g.status, 200, JSON.stringify(g.body));
  guest = g.body.user;
  freeUser = await signup('Free Fran');
});

test('a bought/admin-granted balance may be used in full in one day — no daily cap', async () => {
  // Past the old 3M/day cap: the old code throws budget_exceeded/daily_cap.
  await seedToday(paid.user.id, OLD_DAILY_CAP + 500_000);
  await assertWithinBudget(paid.user.id);
  // Usage no longer reports any daily cap.
  const usage = await getTokenUsage(paid.user.id);
  assert.equal(usage.dailyCap, undefined);
  assert.equal(usage.balance, 10_000_000);
  assert.equal(usage.unlimited, false);
  // The removed per-account route is gone.
  const res = await request
    .put(`/v1/admin/users/${paid.user.id}/daily-token-cap`)
    .set(auth(admin.token))
    .send({ dailyTokenCap: 5_000_000 });
  assert.equal(res.status, 404);
});

test('guest stops at 20,000 lifetime free tokens, not 15,000', async () => {
  assert.equal(tokenCapFor(await freshUser(guest.id)), GUEST_CAP);
  await seedFreeTokens(guest.id, GUEST_CAP - 1);
  await assertTokenCap(await freshUser(guest.id)); // old code: blocked at 15K
  await seedFreeTokens(guest.id, GUEST_CAP);
  await assert.rejects(
    assertTokenCap(await freshUser(guest.id)),
    (e) => e.code === 'recharge_required' && e.details?.variant === 'google_required' && e.details?.action === 'google_login',
  );
});

test('Google-login free user stops at 50,000 lifetime free tokens', async () => {
  assert.equal(tokenCapFor(await freshUser(freeUser.user.id)), FREE_CAP);
  await seedFreeTokens(freeUser.user.id, FREE_CAP - 1);
  await assertTokenCap(await freshUser(freeUser.user.id));
  await seedFreeTokens(freeUser.user.id, FREE_CAP);
  await assert.rejects(
    assertTokenCap(await freshUser(freeUser.user.id)),
    (e) => e.code === 'recharge_required' && e.details?.variant === 'free' && e.details?.action === 'recharge',
  );
});

test('admin is unlimited: no cap of any kind, even with huge daily usage', async () => {
  await seedToday(admin.user.id, 99_000_000);
  await seedFreeTokens(admin.user.id, 99_000_000);
  await assertWithinBudget(admin.user.id);
  await assertTokenCap(await freshUser(admin.user.id));
  const usage = await getTokenUsage(admin.user.id);
  assert.equal(usage.unlimited, true);
  assert.deepEqual(usage.caps, { lifetime: null, perMessage: null });
});

test('teardown', async () => {
  await t.teardown();
});
