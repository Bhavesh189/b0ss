import assert from 'node:assert/strict';
import test from 'node:test';
import { adminUsageView } from '../src/features/admin/adminUsageRows.js';

const good = {
  budget: { usd: 100, remainingUsd: 62.5, percentUsed: 37.5 },
  revenue: {
    thisMonth: [{ currency: 'INR', amount: 49900, tokensSold: 100000, purchases: 1 }],
    packs: [{ packId: 'starter', purchases: 1, amount: 49900 }],
  },
  daily: [
    { date: '2026-12-18', tokens: 1200, costUsd: 0.0123, revenueMinor: 0 },
    { date: '2026-12-19', tokens: 900, costUsd: 0.01, revenueMinor: 49900 },
  ],
  models: [{ model: 'muse-spark', calls: 12, promptTokens: 5000, cachedTokens: 1000, completionTokens: 800, costUsd: 0.02 }],
  totals: {
    today: { tokens: 900, costUsd: 0.01, calls: 3 },
    month: { tokens: 2100, costUsd: 0.0223, calls: 12 },
    allTime: { tokens: 50000, costUsd: 0.5, calls: 300 },
    unreportedCalls: 2,
  },
  profit: {
    inrPerUsd: 84.72,
    month: { revenueInr: 499, costInr: 1.89, profitInr: 497.11, marginPercent: 99.6 },
    window: { revenueInr: 499, costInr: 1.89, profitInr: 497.11, marginPercent: 99.6 },
    allTime: { revenueInr: 998, costInr: 42.36, profitInr: 955.64, marginPercent: 95.8 },
    note: 'Cost converted from USD at the current rate.',
  },
  users: [{
    userId: 'abc123', name: 'Bhavesh', email: 'b@example.com', isAdmin: true,
    calls: 12, unreportedCalls: 1, promptTokens: 5000, cachedTokens: 1000,
    completionTokens: 800, reasoningTokens: 200, costUsd: 0.02,
    revenueMinor: 49900, profitInr: 497.31,
  }],
  topUsers: [{ userId: 'abc123', name: 'Bhavesh', email: 'b@example.com', tokens: 5800, costUsd: 0.02 }],
};

test('a real payload passes through exact', () => {
  assert.deepEqual(adminUsageView(good), good);
});

test('junk payload reads as null, never throws', () => {
  for (const junk of [null, undefined, 'x', 5, [], true]) {
    assert.equal(adminUsageView(junk), null);
  }
});

test('missing sections never crash the tab', () => {
  const view = adminUsageView({});
  assert.deepEqual(view.budget, { usd: null, remainingUsd: null, percentUsed: null });
  assert.deepEqual(view.revenue, { thisMonth: [], packs: [] });
  assert.deepEqual(view.daily, []);
  assert.deepEqual(view.models, []);
  assert.deepEqual(view.users, []);
  assert.deepEqual(view.topUsers, []);
  assert.equal(view.totals, null);
  assert.equal(view.profit, null);
});

test('junk numbers never pose as money, counts or percent', () => {
  const view = adminUsageView({
    budget: { usd: '100', remainingUsd: NaN, percentUsed: 9999 },
    totals: { today: { tokens: -5, costUsd: Infinity, calls: 'x' }, unreportedCalls: -1 },
    profit: { inrPerUsd: 'x', month: { revenueInr: {}, costInr: null, profitInr: 'y', marginPercent: {} }, note: { x: 1 } },
  });
  assert.equal(view.budget.usd, null);
  assert.equal(view.budget.remainingUsd, null);
  assert.equal(view.budget.percentUsed, 100);
  assert.deepEqual(view.totals.today, { tokens: 0, costUsd: 0, calls: 0 });
  assert.deepEqual(view.totals.month, { tokens: 0, costUsd: 0, calls: 0 });
  assert.equal(view.totals.unreportedCalls, 0);
  assert.equal(view.profit.inrPerUsd, null);
  assert.deepEqual(view.profit.month, { revenueInr: 0, costInr: 0, profitInr: 0, marginPercent: null });
  assert.equal(view.profit.note, '');
});

test('object text never reaches React, duplicates render once', () => {
  const view = adminUsageView({
    revenue: {
      thisMonth: [
        { currency: { x: 1 }, amount: 100, tokensSold: 5, purchases: 1 },
        { currency: 'INR', amount: 200, tokensSold: 5, purchases: 1 },
        { currency: 'INR', amount: 300, tokensSold: 5, purchases: 1 },
        null,
      ],
      packs: [{ packId: { x: 1 }, purchases: 2 }, { packId: 'a', purchases: 1 }, { packId: 'a', purchases: 9 }],
    },
    daily: [
      { date: '2026-12-19', tokens: 1, costUsd: 0.1, revenueMinor: 0 },
      { date: '2026-12-19', tokens: 2, costUsd: 0.2, revenueMinor: 0 },
      { date: 'not-a-date', tokens: 3, costUsd: 0.3, revenueMinor: 0 },
      null,
    ],
    models: [{ model: { x: 1 }, calls: 1 }, { model: 'm', calls: 1 }, { model: 'm', calls: 2 }],
    users: [
      { userId: 'u1', name: { x: 1 }, email: { x: 1 }, isAdmin: 'yes', calls: 1, profitInr: -12.5 },
      { userId: 'u1', name: 'dupe', calls: 9 },
      { userId: '../etc', name: 'path', calls: 1 },
      null,
    ],
    topUsers: [{ userId: 'u1', name: { x: 1 }, tokens: 5 }, { userId: 'u1', name: 'dupe', tokens: 9 }],
  });
  assert.equal(view.revenue.thisMonth.length, 2);
  assert.equal(view.revenue.thisMonth[0].currency, '');
  assert.equal(view.revenue.packs.length, 2);
  assert.equal(view.revenue.packs[0].packId, '');
  assert.deepEqual(view.daily.map((d) => d.date), ['2026-12-19']);
  assert.equal(view.models.length, 2);
  assert.equal(view.models[0].model, 'unknown');
  assert.equal(view.users.length, 2);
  assert.equal(view.users[0].name, '');
  assert.equal(view.users[0].email, null);
  assert.equal(view.users[0].isAdmin, false);
  assert.equal(view.users[0].profitInr, -12.5);
  assert.equal(view.users[1].userId, '');
  assert.equal(view.topUsers.length, 1);
});

test('lists are bounded at backend limits', () => {
  const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));
  const view = adminUsageView({
    daily: many(5000, (i) => ({ date: `20${10 + Math.floor(i / 365)}-01-${String((i % 28) + 1).padStart(2, '0')}`, tokens: 1, costUsd: 0, revenueMinor: 0 })),
    users: many(5000, (i) => ({ userId: `u${i}`, name: 'x', calls: 1 })),
    models: many(5000, (i) => ({ model: `m${i}`, calls: 1 })),
    topUsers: many(5000, (i) => ({ userId: `u${i}`, name: 'x', tokens: 1 })),
  });
  assert.ok(view.daily.length <= 366);
  assert.ok(view.users.length <= 500);
  assert.ok(view.models.length <= 100);
  assert.ok(view.topUsers.length <= 50);
});

test('junk fuzz never throws and keeps types renderable', () => {
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const junk = () => {
    const pool = [null, undefined, NaN, Infinity, -1, 0, 1e30, 'x', '', {}, [], { a: 1 }, [1], true, '2026-12-19', 3.5];
    return pool[Math.floor(rand() * pool.length)];
  };
  const row = () => Object.fromEntries(['userId', 'name', 'email', 'model', 'date', 'currency', 'packId', 'calls', 'tokens', 'costUsd', 'amount', 'purchases', 'isAdmin', 'profitInr', 'revenueMinor'].map((k) => [k, junk()]));
  for (let i = 0; i < 3000; i += 1) {
    const view = adminUsageView({
      budget: row(), revenue: { thisMonth: [row(), row()], packs: [row()] },
      daily: [row(), row()], models: [row()], users: [row(), row()], topUsers: [row()],
      totals: { today: row(), month: row(), allTime: row(), unreportedCalls: junk() },
      profit: { inrPerUsd: junk(), month: row(), window: row(), allTime: row(), note: junk() },
    });
    for (const u of view.users) {
      assert.equal(typeof u.name, 'string');
      assert.ok(u.email === null || typeof u.email === 'string');
      assert.equal(typeof u.isAdmin, 'boolean');
      assert.ok(Number.isFinite(u.costUsd) && u.costUsd >= 0);
    }
    for (const d of view.daily) assert.match(d.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(view.budget.percentUsed === null || (view.budget.percentUsed >= 0 && view.budget.percentUsed <= 100));
  }
});
