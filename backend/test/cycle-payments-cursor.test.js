/**
 * Payments pagination must reach every row, exactly once.
 *
 * adminListPayments fetched the newest 1000 rows and paged them in
 * memory, so once 1000 newer payments existed an older pending payment
 * was unreachable through the cursor — the admin could never review it
 * from the list. listTransactions loaded the user's whole wallet
 * history into memory to serve one page. Both also sorted without an
 * _id tiebreak while the cursor key carried the id, so rows sharing a
 * timestamp could be skipped or repeated across a page boundary.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { Topup, WalletTransaction } = await import('../src/db/models/ops.js');
const { adminListPayments, listTransactions } = await import('../src/services/payments.js');

const oid = (n) => new mongoose.Types.ObjectId(String(n).padStart(24, '0'));

async function pageThrough(fetchPage) {
  const seen = [];
  let cursor;
  for (let guard = 0; guard < 50; guard += 1) {
    const page = await fetchPage(cursor);
    seen.push(...page.items.map((i) => i.id));
    if (!page.nextCursor) return seen;
    cursor = page.nextCursor;
  }
  throw new Error('pagination never ended');
}

test('admin payments: cursor reaches past the newest 1000 rows', async () => {
  const account = await t.signup('Cursor Payer');
  const base = Date.UTC(2026, 0, 1);
  const rows = Array.from({ length: 1005 }, (_, i) => ({
    _id: oid(i + 1),
    userId: new mongoose.Types.ObjectId(account.user.id),
    packId: 'starter',
    amount: { amount: 199, currency: 'INR' },
    credits: 1000,
    provider: 'manual_upi',
    providerOrderId: `PAY-CURSOR${i}`,
    status: 'pending_review',
    submittedAt: new Date(base + i * 60_000),
    createdAt: new Date(base + i * 60_000),
    updatedAt: new Date(base + i * 60_000),
  }));
  await Topup.collection.insertMany(rows);

  const seen = await pageThrough((cursor) => adminListPayments({ status: 'pending', cursor, limit: '100' }));
  assert.equal(seen.length, 1005, 'every pending payment is reachable');
  assert.equal(new Set(seen).size, 1005, 'no payment repeats across pages');
  assert.equal(seen[0], String(oid(1005)), 'newest first');
  assert.equal(seen.at(-1), String(oid(1)), 'oldest last');
});

test('admin payments: same submittedAt rows page exactly once', async () => {
  await Topup.collection.deleteMany({});
  const account = await t.signup('Tie Payer');
  const at = new Date(Date.UTC(2026, 1, 1));
  // createdAt runs opposite to _id: a sort on (submittedAt, createdAt)
  // disagrees with the cursor key (submittedAt|_id) and skips rows.
  const rows = Array.from({ length: 10 }, (_, i) => ({
    _id: oid(2000 + i),
    userId: new mongoose.Types.ObjectId(account.user.id),
    packId: 'starter',
    amount: { amount: 199, currency: 'INR' },
    credits: 1000,
    provider: 'manual_upi',
    providerOrderId: `PAY-TIE${i}`,
    status: 'pending_review',
    submittedAt: at,
    createdAt: new Date(at.getTime() + (10 - i) * 1000),
    updatedAt: at,
  }));
  await Topup.collection.insertMany(rows);

  const seen = await pageThrough((cursor) => adminListPayments({ status: 'pending', cursor, limit: '3' }));
  assert.equal(seen.length, 10);
  assert.equal(new Set(seen).size, 10, 'no tied row skipped or repeated');
});

test('wallet transactions: same-millisecond rows page exactly once', async () => {
  const account = await t.signup('Wallet Pager');
  const at = new Date(Date.UTC(2026, 2, 1));
  const rows = Array.from({ length: 25 }, (_, i) => ({
    _id: oid(3000 + i),
    userId: new mongoose.Types.ObjectId(account.user.id),
    type: 'topup',
    description: `row ${i}`,
    amount: null,
    credits: i,
    status: 'succeeded',
    topupId: null,
    createdAt: at,
    updatedAt: at,
  }));
  await WalletTransaction.collection.insertMany(rows);

  const seen = await pageThrough((cursor) => listTransactions(account.user.id, { cursor, limit: '4' }));
  assert.equal(seen.length, 25);
  assert.equal(new Set(seen).size, 25, 'no tied row skipped or repeated');
});

test('junk cursor is a validation error, not a silent first page', async () => {
  await assert.rejects(adminListPayments({ status: 'pending', cursor: '!!!not-a-cursor!!!' }), /cursor/i);
  const account = await t.signup('Cursor Junk');
  await assert.rejects(listTransactions(account.user.id, { cursor: Buffer.from('{"x":1}').toString('base64url') }), /cursor/i);
});

test('admin payments: search by user id and legacy null submittedAt still page', async () => {
  await Topup.collection.deleteMany({});
  const account = await t.signup('Legacy Payer');
  const base = Date.UTC(2026, 3, 1);
  const rows = Array.from({ length: 5 }, (_, i) => ({
    _id: oid(4000 + i),
    userId: new mongoose.Types.ObjectId(account.user.id),
    packId: 'starter',
    amount: { amount: 199, currency: 'INR' },
    credits: 1000,
    provider: 'manual_upi',
    providerOrderId: `PAY-LEGACY${i}`,
    status: 'succeeded',
    // Legacy rows can carry no submittedAt; effective date is createdAt.
    submittedAt: i % 2 ? null : new Date(base + i * 60_000),
    createdAt: new Date(base + i * 60_000),
    updatedAt: new Date(base + i * 60_000),
  }));
  await Topup.collection.insertMany(rows);

  const byUser = await pageThrough((cursor) => adminListPayments({ cursor, limit: '2', q: account.user.id }));
  assert.equal(byUser.length, 5, 'search by raw user id finds every row');
  assert.equal(new Set(byUser).size, 5);

  const byRef = await adminListPayments({ q: 'PAY-LEGACY3' });
  assert.deepEqual(byRef.items.map((i) => i.id), [String(oid(4003))]);

  // Exactly-full final page hands out no cursor to an empty page.
  const exact = await adminListPayments({ status: 'approved', limit: '5' });
  assert.equal(exact.items.length, 5);
  assert.equal(exact.nextCursor, null);
});

test('teardown', async () => {
  await t.teardown();
});
