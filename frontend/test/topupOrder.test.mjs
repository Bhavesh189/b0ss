import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTopupFlight } from '../src/features/wallet/topupOrder.js';

const deferred = () => {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

test('concurrent buys from two cards create one top-up order', async () => {
  const gate = deferred();
  let calls = 0;
  const buy = createTopupFlight(async (args) => { calls += 1; await gate.promise; return { id: 'order-1', ...args }; });
  const first = buy({ packId: 'starter', region: 'IN' });
  const second = buy({ packId: 'pro', region: 'IN' });
  const third = buy({ packId: 'starter', region: 'IN' });
  gate.resolve();
  assert.deepEqual(await first, { id: 'order-1', packId: 'starter', region: 'IN' });
  // Duplicate concurrent taps get no second order and no second dialog.
  assert.equal(await second, null);
  assert.equal(await third, null);
  assert.equal(calls, 1);
});

test('after settle a fresh buy works, failure does not latch', async () => {
  let calls = 0;
  const buy = createTopupFlight(async () => {
    calls += 1;
    if (calls === 1) throw new Error('network');
    return { id: `order-${calls}` };
  });
  await assert.rejects(buy({ packId: 'a' }), /network/);
  assert.deepEqual(await buy({ packId: 'a' }), { id: 'order-2' });
  assert.deepEqual(await buy({ packId: 'b' }), { id: 'order-3' });
});

test('sync throw and junk creator never latch the flight', async () => {
  let calls = 0;
  const buy = createTopupFlight(() => { calls += 1; throw new Error('sync'); });
  await assert.rejects(buy({}), /sync/);
  await assert.rejects(buy({}), /sync/);
  assert.equal(calls, 2);
  const junk = createTopupFlight(null);
  await assert.rejects(junk({}), TypeError);
  await assert.rejects(junk({}), TypeError);
});

test('both buy sites go through the shared flight', () => {
  for (const file of ['../src/features/recharge/RechargeCard.jsx', '../src/features/settings/WalletSection.jsx']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.match(source, /createTopupOnce/, file);
    assert.doesNotMatch(source, /await api\.wallet\.createTopup/, file);
  }
});
