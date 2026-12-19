import assert from 'node:assert/strict';
import test from 'node:test';
import { packRows, regionAllowed, transactionRows, walletView } from '../src/features/wallet/walletRows.js';

const goodPack = { id: 'hunter', name: 'Hunter', badge: 'Popular', tokens: 1_000_000, price: { amount: 49900, currency: 'INR' } };

test('a real wallet payload passes through', () => {
  const view = walletView({
    tokens: 250000, paymentsAvailable: true, platformMode: 'production', topupsOpen: true,
    packs: [goodPack], fx: { rates: { USD: 0.012 } },
  });
  assert.equal(view.tokens, 250000);
  assert.equal(view.paymentsAvailable, true);
  assert.equal(view.testClosed, false);
  assert.equal(view.packs[0].name, 'Hunter');
  assert.equal(view.packs[0].perTokenAmount, 49900);
  assert.deepEqual(view.fx, { rates: { USD: 0.012 } });
});

test('regionAllowed: missing list keeps India default, junk never matches', () => {
  assert.equal(regionAllowed(undefined, 'IN'), true);
  assert.equal(regionAllowed(null, 'US'), false);
  assert.equal(regionAllowed(['IN', 'AE'], 'AE'), true);
  assert.equal(regionAllowed('INDIA', 'IN'), false);
  assert.equal(regionAllowed(5, 'IN'), false);
  assert.equal(regionAllowed([{ toString: () => 'IN' }], 'IN'), false);
  assert.equal(regionAllowed(['IN'], 'in'), false);
  assert.equal(regionAllowed(['IN'], ''), false);
  assert.equal(regionAllowed(['IN'], null), false);
});

test('packRows drops packs that cannot really be bought', () => {
  const rows = packRows([
    null, 'x', [], goodPack,
    { ...goodPack }, // duplicate id
    { id: '../admin', tokens: 10, price: { amount: 100, currency: 'INR' } },
    { id: 'zero', tokens: 0, price: { amount: 100, currency: 'INR' } },
    { id: 'noprice', tokens: 10 },
    { id: 'free', tokens: 10, price: { amount: 0, currency: 'INR' } },
    { id: 'strtokens', tokens: '1000', price: { amount: 100, currency: 'INR' } },
    { id: 'junkname', name: { x: 1 }, badge: ['Popular'], tokens: 500, price: { amount: 9900, currency: 'inr' } },
  ]);
  assert.deepEqual(rows.map((r) => r.id), ['hunter', 'junkname']);
  assert.equal(rows[1].name, 'junkname');
  assert.equal(rows[1].badge, '');
  assert.equal(rows[1].price.currency, 'INR');
  assert.ok(Number.isFinite(rows[1].perTokenAmount));
  assert.deepEqual(packRows('packs'), []);
  assert.deepEqual(packRows(null), []);
  assert.equal(packRows(Array.from({ length: 100 }, (_, i) => ({
    id: `pack${i}`, tokens: 10, price: { amount: 100, currency: 'INR' },
  }))).length, 24);
});

test('transactionRows: junk rows render as zeros/dashes, keys unique', () => {
  const rows = transactionRows([
    null, 'x',
    { id: 'tx1', description: 'Hunter: 1,000,000 tokens', paymentId: 'B0SS123', credits: 1000000, amount: { amount: 49900, currency: 'INR' }, createdAt: '2026-12-18T10:00:00.000Z' },
    { id: 'tx1', description: { x: 1 }, paymentId: 42, credits: '500', amount: '499', createdAt: 'junk' },
    { id: 'row-3', description: 'Admin grant', credits: -200, amount: null, createdAt: '2026-13-40T10:00:00Z' },
    { description: 'No id', credits: Infinity },
  ]);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].credits, 1000000);
  assert.equal(rows[1].description, '');
  assert.equal(rows[1].paymentId, '');
  assert.equal(rows[1].credits, 0);
  assert.equal(rows[1].amount, null);
  assert.equal(rows[1].createdAt, null);
  assert.equal(rows[2].credits, -200);
  assert.equal(rows[3].credits, 0);
  assert.equal(new Set(rows.map((r) => r.key)).size, 4);
  assert.deepEqual(transactionRows('items'), []);
  assert.deepEqual(transactionRows(undefined), []);
});

test('walletView junk reads closed/empty, never throws', () => {
  for (const junk of [null, undefined, 'x', 5, []]) assert.equal(walletView(junk), null);
  const view = walletView({ tokens: '250', credits: 900, paymentsAvailable: 'yes', platformMode: 'test', topupsOpen: false, packs: {}, fx: 'rates' });
  assert.equal(view.tokens, 900);
  assert.equal(view.paymentsAvailable, false);
  assert.equal(view.testClosed, true);
  assert.deepEqual(view.packs, []);
  assert.equal(view.fx, null);
});

test('3000-trial junk fuzz: no throws, invariants hold', () => {
  const junk = [null, undefined, 0, -1, NaN, Infinity, '', 'IN', 'x'.repeat(500), [], {}, { id: 'a' }, true, 1e308];
  let seed = 42;
  const pick = () => junk[(seed = (seed * 1103515245 + 12345) % 2147483648) % junk.length];
  for (let i = 0; i < 3000; i += 1) {
    const packs = packRows(Array.from({ length: 6 }, () => ({
      id: pick(), name: pick(), badge: pick(), tokens: pick(),
      price: { amount: pick(), currency: pick() },
    })));
    assert.equal(new Set(packs.map((r) => r.key)).size, packs.length);
    for (const row of packs) {
      assert.match(row.id, /^[a-z0-9_-]{1,40}$/);
      assert.ok(row.tokens > 0 && row.price.amount > 0 && Number.isFinite(row.perTokenAmount));
      assert.equal(typeof row.name, 'string');
      assert.equal(typeof row.badge, 'string');
    }
    const txs = transactionRows(Array.from({ length: 6 }, () => ({
      id: pick(), description: pick(), paymentId: pick(), credits: pick(),
      amount: pick(), createdAt: pick(),
    })));
    assert.equal(new Set(txs.map((r) => r.key)).size, txs.length);
    for (const row of txs) {
      assert.ok(Number.isFinite(row.credits));
      assert.equal(typeof row.description, 'string');
      assert.equal(typeof row.paymentId, 'string');
    }
    assert.equal(typeof regionAllowed(pick(), pick()), 'boolean');
    walletView({ tokens: pick(), packs: pick(), fx: pick(), paymentsAvailable: pick() });
  }
});
