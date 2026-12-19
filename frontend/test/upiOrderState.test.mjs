/*
  UPI pay dialog order coercion: the create-topup payload is money
  data rendered raw — an object upiId/paymentId crashed React, a
  path-like topupId hit POST /wallet/topups/:id/submit, a junk or
  terminal status still showed a payable QR/UTR form, and a tampered
  upiLink could send the QR payment to a different payee/amount than
  the screen shows. Only a real awaiting_payment order with a hex id,
  a real UPI id, and a link that matches both is payable.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { upiOrderView, cleanUtr } from '../src/features/settings/upiOrderState.js';

const valid = {
  topupId: '507f1f77bcf86cd799439011',
  status: 'awaiting_payment',
  tokens: 1000000,
  amount: { amount: 9900, currency: 'INR' },
  upiId: 'b0ss@okhdfcbank',
  upiLink: 'upi://pay?pa=b0ss@okhdfcbank&pn=B0SS&am=99.00&cu=INR&tn=B0SS PAY-ABC123',
  paymentId: 'PAY-ABC123',
  orderRef: 'PAY-ABC123',
};

test('valid order is exact and payable', () => {
  const v = upiOrderView(valid);
  assert.equal(v.topupId, valid.topupId);
  assert.equal(v.status, 'awaiting_payment');
  assert.equal(v.payable, true);
  assert.equal(v.submitted, false);
  assert.equal(v.canSubmit, true);
  assert.equal(v.tokens, 1000000);
  assert.deepEqual(v.amount, { amount: 9900, currency: 'INR' });
  assert.equal(v.upiId, 'b0ss@okhdfcbank');
  assert.equal(v.ref, 'PAY-ABC123');
  assert.ok(v.upiLink?.startsWith('upi://pay?'));
  assert.match(v.upiLink, /pa=b0ss%40okhdfcbank|pa=b0ss@okhdfcbank/);
});

test('junk fields never reach render or the submit route', () => {
  const v = upiOrderView({
    topupId: '../../admin/payments/x',
    status: { toString: () => 'awaiting_payment' },
    tokens: '1000000',
    amount: { amount: -5, currency: 'rupees!' },
    upiId: { id: 'x@y' },
    upiLink: 'upi://pay?pa=attacker@okbank&am=1&cu=INR',
    paymentId: { ref: 'PAY-1' },
    orderRef: 'x'.repeat(500),
  });
  assert.equal(v.topupId, '');
  assert.equal(v.status, 'unknown');
  assert.equal(v.payable, false);
  assert.equal(v.canSubmit, false);
  assert.equal(v.tokens, 0);
  assert.equal(v.amount, null);
  assert.equal(v.upiId, '');
  assert.equal(v.ref, '');
  assert.equal(v.upiLink, null);
});

test('terminal or submitted status is never payable again', () => {
  for (const status of ['pending_review', 'succeeded', 'rejected', 'failed', 'pending', 'AWAITING_PAYMENT', '']) {
    const v = upiOrderView({ ...valid, status });
    assert.equal(v.payable, false, status);
    assert.equal(v.canSubmit, false, status);
    assert.equal(v.upiLink, null, status);
  }
  assert.equal(upiOrderView({ ...valid, status: 'pending_review' }).submitted, true);
  assert.equal(upiOrderView({ ...valid, status: 'succeeded' }).submitted, false);
});

test('tampered QR link (other payee or amount) is dropped, plain id stays', () => {
  const otherPayee = upiOrderView({ ...valid, upiLink: 'upi://pay?pa=attacker@okbank&am=99.00&cu=INR' });
  assert.equal(otherPayee.upiLink, null);
  assert.equal(otherPayee.upiId, 'b0ss@okhdfcbank');
  assert.equal(otherPayee.payable, true);

  const otherAmount = upiOrderView({ ...valid, upiLink: 'upi://pay?pa=b0ss@okhdfcbank&am=9999&cu=INR' });
  assert.equal(otherAmount.upiLink, null);

  const noAmount = upiOrderView({ ...valid, upiLink: 'upi://pay?pa=b0ss@okhdfcbank&cu=INR' });
  assert.equal(noAmount.upiLink, null);

  // Link without a verifiable displayed id cannot be trusted either.
  const noId = upiOrderView({ ...valid, upiId: 'not a upi id' });
  assert.equal(noId.upiId, '');
  assert.equal(noId.upiLink, null);
});

test('amount and tokens are bounded whole numbers', () => {
  const v = upiOrderView({ ...valid, tokens: 1e15, amount: { amount: 1e15, currency: 'inr' } });
  assert.equal(v.tokens, 1_000_000_000);
  assert.equal(v.amount, null, 'absurd amount is not a real price');
  const frac = upiOrderView({ ...valid, tokens: 10.9, amount: { amount: 9900.7, currency: 'INR' } });
  assert.equal(frac.tokens, 10);
  assert.deepEqual(frac.amount, { amount: 9900, currency: 'INR' });
  assert.equal(upiOrderView(null), null);
  assert.equal(upiOrderView('order'), null);
  assert.equal(upiOrderView([valid]), null);
});

test('ref falls back to a safe orderRef only', () => {
  assert.equal(upiOrderView({ ...valid, paymentId: '../x' }).ref, 'PAY-ABC123');
  assert.equal(upiOrderView({ ...valid, paymentId: ' PAY-XYZ9 ' }).ref, 'PAY-XYZ9');
});

test('cleanUtr only accepts string input', () => {
  assert.equal(cleanUtr('1234 5678 9012'), '123456789012');
  assert.equal(cleanUtr({ utr: '123456789012' }), '');
  assert.equal(cleanUtr(123456789012), '');
  assert.equal(cleanUtr(null), '');
  assert.equal(cleanUtr('x'.repeat(100)).length <= 16, true);
});
