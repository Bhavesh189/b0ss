/**
 * Non-stop cycle — token packs + price table must be junk-safe at
 * source. TOKEN_PACKS / AI_PRICE_TABLE are operator env JSON: a typo
 * (extra zeros, duplicate id, junk currency, negative price) must
 * never sell a pack that grants unbounded tokens, wedges a paid
 * order as payment_damaged, or prices AI calls below zero. Valid
 * packs/prices keep exact values. Zero confirmed bugs; no hunt run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
const { config } = await import('../src/config/env.js');
const { tokenPacks, findPrice, costUsd } = await import('../src/config/pricing.js');

const withEnv = (packs, currency, fn) => {
  const oldPacks = config.TOKEN_PACKS;
  const oldCurrency = config.WALLET_CURRENCY;
  config.TOKEN_PACKS = packs === null ? '' : JSON.stringify(packs);
  if (currency !== undefined) config.WALLET_CURRENCY = currency;
  try { return fn(); } finally {
    config.TOKEN_PACKS = oldPacks;
    config.WALLET_CURRENCY = oldCurrency;
  }
};

test('default packs exact, currency validated', () => {
  withEnv(null, 'INR', () => {
    assert.deepEqual(tokenPacks().map((p) => [p.id, p.name, p.tokens, p.price.amount, p.price.currency]), [
      ['starter', 'Starter', 200_000, 9900, 'INR'],
      ['hunter', 'Hunter', 1_000_000, 49900, 'INR'],
      ['pro', 'Pro', 3_000_000, 149900, 'INR'],
      ['elite', 'Elite', 9_000_000, 399900, 'INR'],
    ]);
  });
  // Junk currency must not reach a pack: topupValue would refuse the
  // paid order as damaged. Same rule as payments walletCurrency().
  for (const bad of ['inr ', '₹', 'RUPEES', '', 'IN', 123, null]) {
    withEnv(null, bad, () => {
      for (const p of tokenPacks()) assert.match(p.price.currency, /^[A-Z]{3}$/, String(bad));
    });
  }
  withEnv(null, 'usd', () => assert.equal(tokenPacks()[0].price.currency, 'USD'));
});

test('unbounded tokens/price packs never sell', () => {
  withEnv([
    { id: 'ok', name: 'OK', tokens: 1000, price: 100 },
    { id: 'huge-tokens', name: 'Huge', tokens: 9_000_000_000_000, price: 100 },
    { id: 'unsafe', name: 'Unsafe', tokens: 1e20, price: 100 },
    { id: 'huge-price', name: 'Pricey', tokens: 1000, price: 1e15 },
    { id: 'at-cap', name: 'Cap', tokens: 1_000_000_000, price: 1_000_000_000 },
  ], 'INR', () => {
    assert.deepEqual(tokenPacks().map((p) => p.id), ['ok', 'at-cap']);
  });
});

test('duplicate ids sell once, list bounded, junk rows dropped', () => {
  const many = Array.from({ length: 50 }, (_, i) => ({ id: `pack-${i}`, name: `P${i}`, tokens: 100, price: 100 }));
  withEnv([
    { id: 'dup', name: 'First', tokens: 100, price: 100 },
    { id: 'dup', name: 'Second', tokens: 999_999, price: 100 },
    { id: 123, name: 'Numeric id', tokens: 100, price: 100 },
    null, 'junk', { id: 'no-tokens', price: 100 },
    ...many,
  ], 'INR', () => {
    const packs = tokenPacks();
    const dups = packs.filter((p) => p.id === 'dup');
    assert.equal(dups.length, 1);
    assert.equal(dups[0].name, 'First'); // buy lookup finds the shown one
    assert.ok(!packs.some((p) => p.id === '123'));
    assert.ok(packs.length <= 20, `packs=${packs.length}`);
  });
});

test('name/badge never render junk', () => {
  withEnv([
    { id: 'a', name: { x: 1 }, tokens: 100, price: 100, badge: { y: 2 } },
    { id: 'b', name: '   ', tokens: 100, price: 100, badge: '  ' },
    { id: 'c', name: '  Spaced  ', tokens: 100, price: 100, badge: ' Hot ' },
    { id: 'd', tokens: 100, price: 100 },
  ], 'INR', () => {
    const [a, b, c, d] = tokenPacks();
    assert.equal(a.name, 'a');
    assert.equal(a.badge, undefined);
    assert.equal(b.name, 'b');
    assert.equal(b.badge, undefined);
    assert.equal(c.name, 'Spaced');
    assert.equal(c.badge, 'Hot');
    assert.equal(d.name, 'd');
  });
});

test('env price table cannot price below zero or absurd', () => {
  const old = config.AI_PRICE_TABLE;
  try {
    config.AI_PRICE_TABLE = JSON.stringify({
      'neg-model': [-5, -5],
      'huge-model': [1e308, 1e308],
      'free-model': [0, 0],
      'ok-model': [2, 8, 0.5],
    });
    assert.equal(findPrice('neg-model').known, false);
    assert.equal(findPrice('huge-model').known, false);
    assert.equal(findPrice('free-model').known, true);
    assert.equal(costUsd('neg-model', 1_000_000, 1_000_000), costUsd('unknown-xyz', 1_000_000, 1_000_000));
    assert.ok(costUsd('neg-model', 1_000_000, 1_000_000) > 0);
    assert.equal(costUsd('ok-model', 1_000_000, 0), 2);
    assert.ok(Number.isFinite(costUsd('ok-model', Infinity, NaN)));
    assert.equal(costUsd('ok-model', Infinity, NaN), 0);
  } finally {
    config.AI_PRICE_TABLE = old;
  }
});
