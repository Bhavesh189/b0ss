import assert from 'node:assert/strict';
import test from 'node:test';
import { appendPaymentPage, paymentPage } from '../src/features/admin/paymentRows.js';

const pending = {
  id: '66f1a2b3c4d5e6f7a8b9c0d1',
  paymentId: 'PAY-20261219-AB12',
  orderRef: 'PAY-20261219-AB12',
  status: 'pending_review',
  utr: '123456789012',
  amount: { amount: 49900, currency: 'INR' },
  tokens: 50000,
  packName: 'Pro pack',
  submittedAt: '2026-12-19T10:00:00.000Z',
  reviewedBy: null,
  reviewedAt: null,
  user: { id: '66f1a2b3c4d5e6f7a8b9c0d2', name: 'Bhavesh Sharma', email: 'b@example.com', avatarUrl: 'https://example.com/a.png' },
};

test('a real payments page passes through with exact shapes', () => {
  const page = paymentPage({
    items: [pending, { ...pending, id: '66f1a2b3c4d5e6f7a8b9c0d3', status: 'succeeded', reviewedBy: 'admin@example.com', reviewedAt: '2026-12-19T11:00:00.000Z' }],
    nextCursor: 'eyJhdCI6MX0',
    counts: { pending: 3, approved: 10, rejected: 1 },
  });
  assert.equal(page.items.length, 2);
  const [row, done] = page.items;
  assert.equal(row.id, pending.id);
  assert.equal(row.status, 'pending_review');
  assert.equal(row.label, 'Pending');
  assert.equal(row.canDecide, true);
  assert.equal(row.paymentId, 'PAY-20261219-AB12');
  assert.equal(row.utr, '123456789012');
  assert.deepEqual(row.amount, { amount: 49900, currency: 'INR' });
  assert.equal(row.tokens, 50000);
  assert.equal(row.packName, 'Pro pack');
  assert.equal(row.submittedAt, pending.submittedAt);
  assert.deepEqual(row.user, pending.user);
  assert.equal(done.label, 'Approved');
  assert.equal(done.canDecide, false);
  assert.equal(done.reviewedBy, 'admin@example.com');
  assert.equal(page.nextCursor, 'eyJhdCI6MX0');
  assert.deepEqual(page.counts, { pending: 3, approved: 10, rejected: 1 });
});

test('junk page and rows render inert, never throw, never decidable', () => {
  for (const data of [null, undefined, 'x', 5, [], { items: 'x' }, { items: {} }]) {
    assert.deepEqual(paymentPage(data), { items: [], nextCursor: null, counts: null });
  }
  const page = paymentPage({
    items: [
      null, 'x', [], 42,
      {
        id: '../../admin/payments/x/approve', status: { evil: 1 }, paymentId: { id: 1 }, orderRef: ['PAY'],
        utr: { n: 1 }, amount: { amount: 'lots', currency: { c: 1 } }, tokens: 'many',
        packName: { name: 'Pro' }, submittedAt: 'not-a-date', reviewedBy: { by: 1 }, reviewedAt: {},
        user: { id: '../x', name: { first: 'B' }, email: ['b@example.com'], avatarUrl: { url: 1 } },
      },
      { ...pending, status: 'pending_review extra-class', id: '66f1a2b3c4d5e6f7a8b9c0d9' },
      pending,
      { ...pending, utr: '999999999999' }, // duplicate id: one payment, one row
    ],
    nextCursor: { cursor: 1 },
    counts: { pending: { n: 1 }, approved: '10', rejected: -2 },
  });
  assert.equal(page.items.length, 3);
  assert.equal(new Set(page.items.map((r) => r.key)).size, 3);
  const [junk, junkStatus, real] = page.items;
  assert.equal(junk.id, '');
  assert.equal(junk.canDecide, false); // path-like id never reaches approve/reject
  assert.equal(junk.status, 'unknown');
  assert.equal(junk.label, 'Unknown');
  assert.equal(junk.paymentId, '');
  assert.equal(junk.utr, '');
  assert.equal(junk.amount, null);
  assert.equal(junk.tokens, 0);
  assert.equal(junk.packName, '');
  assert.equal(junk.submittedAt, null);
  assert.equal(junk.reviewedBy, '');
  assert.equal(junk.reviewedAt, null);
  assert.deepEqual(junk.user, { id: '', name: '', email: '', avatarUrl: null });
  assert.equal(junkStatus.status, 'unknown'); // junk status never reaches the class name
  assert.equal(junkStatus.canDecide, false); // …and never offers Approve
  assert.equal(real.canDecide, true);
  assert.equal(page.nextCursor, null);
  assert.deepEqual(page.counts, { pending: null, approved: null, rejected: null });
});

test('text is capped, counts and cursor are bounded real values', () => {
  const page = paymentPage({
    items: [{ ...pending, packName: 'p'.repeat(5000), user: { ...pending.user, name: 'n'.repeat(5000), email: 'e'.repeat(5000) } }],
    nextCursor: 'a'.repeat(5000),
    counts: { pending: 2.9, approved: 1e18, rejected: Infinity },
  });
  assert.ok(page.items[0].packName.length <= 80);
  assert.ok(page.items[0].user.name.length <= 120);
  assert.ok(page.items[0].user.email.length <= 254);
  assert.equal(page.nextCursor, null);
  assert.deepEqual(page.counts, { pending: 2, approved: 1000000, rejected: null });
  assert.equal(paymentPage({ items: [], counts: 'x' }).counts, null);
  assert.equal(paymentPage({ items: [], nextCursor: 'has spaces!' }).nextCursor, null);
});

test('appending a page dedupes overlap and survives junk state', () => {
  const first = paymentPage({ items: [pending], nextCursor: 'cur1', counts: { pending: 2, approved: 0, rejected: 0 } });
  const merged = appendPaymentPage(first.items, {
    items: [pending, { ...pending, id: '66f1a2b3c4d5e6f7a8b9c0d4' }],
    nextCursor: null,
    counts: null,
  });
  assert.equal(merged.items.length, 2);
  assert.equal(merged.nextCursor, null);
  assert.equal(merged.counts, null);
  for (const junk of [null, 'x', [null, 42, { id: {} }]]) {
    const out = appendPaymentPage(junk, { items: [pending] });
    assert.equal(out.items.length, 1);
    assert.equal(out.items[0].canDecide, true);
  }
});

test('junk fuzz: every field stays a renderable primitive', () => {
  const junk = [null, undefined, 0, -1, NaN, Infinity, '', 'x'.repeat(3000), [], {}, { toString: () => 'PAY-1' }, true, Symbol.iterator];
  for (const v of junk) {
    const page = paymentPage({
      items: [{ id: v, status: v, paymentId: v, orderRef: v, utr: v, amount: v, tokens: v, packName: v, submittedAt: v, reviewedBy: v, reviewedAt: v, user: v }],
      nextCursor: v,
      counts: v,
    });
    assert.equal(page.items.length, 1);
    const row = page.items[0];
    for (const field of ['key', 'id', 'status', 'label', 'paymentId', 'utr', 'packName', 'reviewedBy']) {
      assert.equal(typeof row[field], 'string', field);
    }
    assert.match(row.status, /^(pending_review|succeeded|rejected|unknown)$/);
    assert.equal(typeof row.canDecide, 'boolean');
    if (row.canDecide) assert.match(row.id, /^[A-Za-z0-9_-]{1,80}$/);
    assert.ok(row.amount === null || (Number.isFinite(row.amount.amount) && /^[A-Z]{3}$/.test(row.amount.currency)));
    assert.ok(Number.isFinite(row.tokens) && row.tokens >= 0);
    assert.ok(row.user === null || typeof row.user.name === 'string');
    assert.ok(page.nextCursor === null || /^[A-Za-z0-9_-]{1,1024}$/.test(page.nextCursor));
  }
});
