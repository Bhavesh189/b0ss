/**
 * Non-stop cycle — GET /wallet must read junk-safe at source.
 * getWallet passed the stored user row raw: Math.max(0, credits)
 * turns a string/object credit balance into NaN (JSON null, and
 * formatTokens upstream of any coercion), Infinity/huge/fractional
 * credits posed as a real balance, and balanceMinor reached clients
 * exactly as stored. Purchase/transaction rows already coerce at the
 * source in payments.js; the wallet summary now applies the same
 * caps. Valid balances keep exact values. Zero confirmed bugs; no
 * hunt run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
const { getWallet } = await import('../src/services/payments.js');

test('valid wallet passes exact', async () => {
  const w = await getWallet({ credits: 123_456, balanceMinor: 49_900 });
  assert.equal(w.tokens, 123_456);
  assert.equal(w.credits, 123_456);
  assert.equal(w.balance.amount, 49_900);
  assert.match(w.balance.currency, /^[A-Z]{3}$/);
  assert.ok(Array.isArray(w.packs) && w.packs.length > 0);
  assert.equal(typeof w.paymentsAvailable, 'boolean');
});

test('junk credits never read as a balance', async () => {
  for (const credits of ['5000', {}, [], NaN, Infinity, -Infinity, -5, null, undefined, true]) {
    const w = await getWallet({ credits, balanceMinor: 0 });
    assert.equal(w.tokens, 0, `credits=${String(credits)}`);
    assert.equal(w.credits, 0, `credits=${String(credits)}`);
  }
  assert.equal((await getWallet({ credits: 12.9 })).tokens, 12);
  assert.equal((await getWallet({ credits: 1e15 })).tokens, 1_000_000_000);
});

test('junk balanceMinor never poses as paid money', async () => {
  for (const balanceMinor of ['49900', {}, [], NaN, Infinity, -100, null, undefined]) {
    const w = await getWallet({ credits: 0, balanceMinor });
    assert.equal(w.balance.amount, 0, `balanceMinor=${String(balanceMinor)}`);
  }
  assert.equal((await getWallet({ balanceMinor: 499.9 })).balance.amount, 499);
  assert.equal((await getWallet({ balanceMinor: 1e15 })).balance.amount, 1_000_000_000);
});

test('torn user row still returns a finite wallet', async () => {
  for (const user of [null, undefined, 'junk', 42, []]) {
    const w = await getWallet(user);
    assert.equal(w.tokens, 0);
    assert.equal(w.balance.amount, 0);
    assert.ok(Number.isFinite(JSON.parse(JSON.stringify(w)).tokens));
  }
});
