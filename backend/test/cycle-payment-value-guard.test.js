/**
 * Non-stop cycle — a torn top-up row must never move money or wedge.
 * reviewPayment claimed pending_review -> succeeded/rejected FIRST and
 * only then touched claimed.credits.toLocaleString / claimed.amount.amount:
 * junk credits threw after the claim (payment stuck succeeded with no
 * tokens, or stuck rejected), negative/huge credits would $inc straight
 * into the balance, and submitPayment flipped to pending_review before
 * the same throw. Value is now validated before any state change:
 * approve/submit refuse a damaged row leaving it untouched, reject
 * always works, valid rows credit exactly once as before.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { User } = await import('../src/db/models/account.js');
const { Topup, WalletTransaction } = await import('../src/db/models/ops.js');
const { reviewPayment, submitPayment, topupValue } = await import('../src/services/payments.js');

const account = await t.signup('Value Guard');
const userId = new mongoose.Types.ObjectId(account.user.id);
const admin = { _id: userId, email: 'admin@example.com' };
let seq = 0;

async function seed(overrides = {}) {
  seq += 1;
  const _id = new mongoose.Types.ObjectId();
  await Topup.collection.insertOne({
    _id, userId, packId: 'starter',
    amount: { amount: 9900, currency: 'INR' }, credits: 200_000,
    provider: 'manual_upi', providerOrderId: `PAY-VG${seq}`,
    status: 'pending_review', utr: String(100_000_000_000 + seq),
    submittedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
    ...overrides,
  });
  return _id;
}
const statusOf = async (id) => (await Topup.collection.findOne({ _id: id })).status;
const balance = async () => (await User.collection.findOne({ _id: userId })).credits;

test('topupValue: only a real positive pack value passes', () => {
  assert.deepEqual(
    topupValue({ credits: 200_000, amount: { amount: 9900, currency: 'INR' } }),
    { credits: 200_000, amount: { amount: 9900, currency: 'INR' } },
  );
  const bad = [
    null, 'x', {}, { credits: '200000', amount: { amount: 9900, currency: 'INR' } },
    { credits: { c: 1 }, amount: { amount: 9900, currency: 'INR' } },
    { credits: -5, amount: { amount: 9900, currency: 'INR' } },
    { credits: 0, amount: { amount: 9900, currency: 'INR' } },
    { credits: 1.5, amount: { amount: 9900, currency: 'INR' } },
    { credits: NaN, amount: { amount: 9900, currency: 'INR' } },
    { credits: Number.MAX_SAFE_INTEGER + 1, amount: { amount: 9900, currency: 'INR' } },
    { credits: 200_000, amount: null },
    { credits: 200_000, amount: { amount: '9900', currency: 'INR' } },
    { credits: 200_000, amount: { amount: -9900, currency: 'INR' } },
    { credits: 200_000, amount: { amount: 99.5, currency: 'INR' } },
    { credits: 200_000, amount: { amount: 9900, currency: 'rupees!' } },
  ];
  for (const row of bad) assert.equal(topupValue(row), null, JSON.stringify(row));
});

test('approve of a damaged row refuses before claiming; reject still works', async () => {
  for (const overrides of [
    { credits: { c: 1 } }, { credits: '200000' }, { credits: -200_000 },
    { credits: 0 }, { amount: { amount: { a: 1 }, currency: 'INR' } },
    { amount: null },
  ]) {
    const id = await seed(overrides);
    const before = await balance();
    await assert.rejects(
      reviewPayment(admin, id, { decision: 'approve' }),
      (err) => err.code === 'payment_damaged',
    );
    assert.equal(await statusOf(id), 'pending_review', 'row untouched, not wedged succeeded');
    assert.equal(await balance(), before, 'no tokens moved');
    const rejected = await reviewPayment(admin, id, { decision: 'reject' });
    assert.equal(rejected.status, 'rejected');
    assert.equal(await balance(), before);
  }
});

test('valid approve credits exactly once; second review conflicts', async () => {
  const id = await seed();
  const before = await balance();
  const out = await reviewPayment(admin, id, { decision: 'approve' });
  assert.equal(out.status, 'succeeded');
  assert.equal(out.tokens, 200_000);
  assert.equal(await balance(), before + 200_000);
  await assert.rejects(
    reviewPayment(admin, id, { decision: 'approve' }),
    (err) => err.code === 'already_reviewed',
  );
  assert.equal(await balance(), before + 200_000);
});

test('submit of a damaged row refuses before flipping to pending_review', async () => {
  const id = await seed({ status: 'awaiting_payment', credits: { c: 1 }, utr: null });
  await assert.rejects(
    submitPayment(account.user.id, id, { utr: '999988887777' }),
    (err) => err.code === 'payment_damaged',
  );
  assert.equal(await statusOf(id), 'awaiting_payment');
  assert.equal(await WalletTransaction.countDocuments({ topupId: id }), 0);

  const okId = await seed({ status: 'awaiting_payment', utr: null });
  const out = await submitPayment(account.user.id, okId, { utr: '999988887776' });
  assert.equal(out.status, 'pending_review');
  assert.equal(out.tokens, 200_000);
});

test('teardown', async () => {
  await t.teardown();
});
