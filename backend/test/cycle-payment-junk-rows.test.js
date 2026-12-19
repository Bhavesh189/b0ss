/**
 * Non-stop cycle — backend payment rows must read junk-safe at source.
 * The admin Payments tab and wallet history coerce before render, but
 * toPurchase / listTransactions passed the stored row raw: object
 * status/amount/utr reached clients as stored, a junk date threw in
 * iso() and 500'd the whole money screen, unbounded reviewedBy /
 * reviewNote / user name bloated every page, and a junk createdAt on
 * a page boundary threw building nextCursor. Mapper now applies the
 * same caps/tokens the frontend rows enforce; valid rows exact.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { User } = await import('../src/db/models/account.js');
const { Topup, WalletTransaction } = await import('../src/db/models/ops.js');
const { toPurchase, adminListPayments, listTransactions } = await import('../src/services/payments.js');

const ID = '0123456789abcdef01234567';
const AT = new Date('2026-12-19T10:00:00.000Z');
const valid = {
  _id: new mongoose.Types.ObjectId(ID),
  providerOrderId: 'PAY-7KQ2MX',
  status: 'pending_review',
  credits: 1000,
  amount: { amount: 19900, currency: 'INR' },
  packId: 'starter',
  provider: 'manual_upi',
  utr: '123456789012',
  submittedAt: AT,
  reviewedAt: null,
  createdAt: AT,
};

test('toPurchase: valid row exact, junk fields coerce like the payment rows', () => {
  assert.deepEqual(toPurchase(valid), {
    id: ID, topupId: ID, orderRef: 'PAY-7KQ2MX', paymentId: 'PAY-7KQ2MX',
    status: 'pending_review', tokens: 1000,
    amount: { amount: 19900, currency: 'INR' },
    packId: 'starter', provider: 'manual_upi', utr: '123456789012',
    submittedAt: AT.toISOString(), reviewedAt: null, createdAt: AT.toISOString(),
  });
  // Legacy gateway rows keep their read-only shape.
  assert.equal(toPurchase({ ...valid, status: 'failed', provider: 'razorpay', utr: undefined }).status, 'failed');
  assert.equal(toPurchase({ ...valid, utr: undefined }).utr, null);

  const junk = toPurchase({
    _id: '../etc', providerOrderId: { x: 1 }, status: 'pending_review ',
    credits: '1000', amount: { amount: '199', currency: 'rupees!' },
    packId: 'Bad Pack!', provider: { p: 1 }, utr: 'not-a-utr',
    submittedAt: 'junk', reviewedAt: { d: 1 }, createdAt: 'zzzz',
  });
  assert.deepEqual(junk, {
    id: '', topupId: '', orderRef: null, paymentId: null, status: 'unknown',
    tokens: 0, amount: null, packId: null, provider: null, utr: null,
    submittedAt: null, reviewedAt: null, createdAt: null,
  });
  assert.equal(toPurchase(null).status, 'unknown');
  assert.equal(toPurchase('junk').tokens, 0);
  // A junk status must never read as decidable or approved.
  for (const s of ['PENDING_REVIEW', 'succeeded ', { s: 1 }, 1, null]) {
    assert.equal(toPurchase({ ...valid, status: s }).status, 'unknown');
  }
});

test('adminListPayments + listTransactions: torn rows never 500 or leak raw', async () => {
  const account = await t.signup('Junk Payer');
  const userId = new mongoose.Types.ObjectId(account.user.id);
  await User.collection.updateOne(
    { _id: userId },
    { $set: { name: { evil: true }, googleEmail: 'j'.repeat(5000) } },
  );
  await Topup.collection.insertOne({
    _id: new mongoose.Types.ObjectId('aaaaaaaaaaaaaaaaaaaaaaaa'),
    userId, packId: { p: 1 }, amount: { amount: { a: 1 }, currency: 7 },
    credits: { c: 1 }, provider: 'manual_upi', providerOrderId: ['PAY-X'],
    status: 'pending_review', utr: { u: 1 },
    submittedAt: AT, createdAt: 'junk', updatedAt: AT,
    reviewedBy: { r: 1 }, reviewNote: 'n'.repeat(5000),
  });
  const searched = await adminListPayments({ status: 'pending', q: 'x'.repeat(5000) });
  assert.equal(searched.query.length, 100);
  const page = await adminListPayments({ status: 'pending' });
  const row = page.items.find((i) => i.id === 'aaaaaaaaaaaaaaaaaaaaaaaa');
  assert.ok(row, 'junk row still listed, not a 500');
  assert.equal(row.amount, null);
  assert.equal(row.tokens, 0);
  assert.equal(row.paymentId, null);
  assert.equal(row.utr, null);
  assert.equal(row.createdAt, null);
  assert.equal(row.reviewedBy, null);
  assert.equal(row.reviewNote.length, 300);
  assert.equal(row.user.name, null);
  assert.equal(row.user.email.length, 254);

  await WalletTransaction.collection.insertMany([
    {
      _id: new mongoose.Types.ObjectId('bbbbbbbbbbbbbbbbbbbbbbbb'), userId,
      type: { t: 1 }, description: 'd'.repeat(5000),
      amount: { amount: NaN, currency: 'INR' }, credits: '50',
      status: { s: 1 }, topupId: new mongoose.Types.ObjectId('aaaaaaaaaaaaaaaaaaaaaaaa'),
      createdAt: AT, updatedAt: AT,
    },
    {
      _id: new mongoose.Types.ObjectId('cccccccccccccccccccccccc'), userId,
      type: 'topup', description: 'Starter: 1,000 tokens',
      amount: { amount: 19900, currency: 'INR' }, credits: 1000,
      status: 'succeeded', topupId: null,
      createdAt: new Date(AT.getTime() - 60_000), updatedAt: AT,
    },
  ]);
  const tx = await listTransactions(account.user.id, { limit: '1' });
  assert.equal(tx.items.length, 1);
  assert.equal(tx.items[0].type, 'unknown');
  assert.equal(tx.items[0].description.length, 200);
  assert.equal(tx.items[0].amount, null);
  assert.equal(tx.items[0].credits, 0);
  assert.equal(tx.items[0].status, 'unknown');
  assert.equal(tx.items[0].paymentId, null); // junk providerOrderId never echoed
  assert.ok(tx.nextCursor, 'real boundary date still pages');
  const tx2 = await listTransactions(account.user.id, { limit: '1', cursor: tx.nextCursor });
  assert.deepEqual(tx2.items[0], {
    id: 'cccccccccccccccccccccccc', type: 'topup',
    description: 'Starter: 1,000 tokens',
    amount: { amount: 19900, currency: 'INR' }, credits: 1000, tokens: 1000,
    status: 'succeeded', paymentId: null,
    createdAt: new Date(AT.getTime() - 60_000).toISOString(),
  });
});

test('toPurchase: junk fuzz never throws, output always payment-shaped', () => {
  const junk = [null, undefined, 0, 'x', [], {}, { x: 1 }, true, NaN, () => {}];
  let seed = 42;
  const pick = () => junk[(seed = (seed * 1103515245 + 12345) % 2147483648) % junk.length];
  for (let i = 0; i < 3000; i += 1) {
    const out = toPurchase({
      _id: pick(), providerOrderId: pick(), status: pick(), credits: pick(),
      amount: pick(), packId: pick(), provider: pick(), utr: pick(),
      submittedAt: pick(), reviewedAt: pick(), createdAt: pick(),
    });
    assert.match(out.id, /^[A-Za-z0-9_-]{0,80}$/);
    assert.ok(['awaiting_payment', 'pending_review', 'succeeded', 'rejected', 'pending', 'failed', 'unknown'].includes(out.status));
    assert.ok(Number.isInteger(out.tokens) && out.tokens >= 0);
    assert.ok(out.amount === null || (Number.isInteger(out.amount.amount) && /^[A-Z]{3}$/.test(out.amount.currency)));
    assert.ok(out.utr === null || /^\d{12}$/.test(out.utr));
    for (const d of [out.submittedAt, out.reviewedAt, out.createdAt]) {
      assert.ok(d === null || !Number.isNaN(Date.parse(d)));
    }
  }
});

test('teardown', async () => {
  await t.teardown();
});
