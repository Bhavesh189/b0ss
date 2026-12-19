import assert from 'node:assert/strict';
import test from 'node:test';
import { adminOverview } from '../src/features/admin/adminOverviewRows.js';

const real = {
  totals: { users: 120, guests: 30, google: 80, emailOnly: 10 },
  newUsers: { today: 2, week: 9, month: 25 },
  active: { last24h: 5, last7d: 40, last30d: 90 },
  daily: [
    { date: '2026-12-18', signups: 1, logins: 3 },
    { date: '2026-12-19', signups: 2, logins: 4 },
  ],
  monthly: [
    { month: '2026-11', signups: 20, guests: 5 },
    { month: '2026-12', signups: 25, guests: 7 },
  ],
  inboxOpen: 3,
};

test('real overview payload passes through exact', () => {
  assert.deepEqual(adminOverview(real), real);
});

test('junk page renders as no data, partial page never throws', () => {
  for (const data of [null, undefined, 'x', 5, [], true]) {
    assert.equal(adminOverview(data), null);
  }
  const view = adminOverview({});
  assert.deepEqual(view.totals, { users: null, guests: null, google: null, emailOnly: null });
  assert.deepEqual(view.newUsers, { today: null, week: null, month: null });
  assert.deepEqual(view.active, { last24h: null, last7d: null, last30d: null });
  assert.deepEqual(view.daily, []);
  assert.deepEqual(view.monthly, []);
  assert.equal(view.inboxOpen, null);
});

test('junk counts read unknown, never NaN, negative, or fabricated zero', () => {
  const view = adminOverview({
    totals: { users: '120', guests: -1, google: Number.NaN, emailOnly: { n: 1 } },
    newUsers: { today: 1.5, week: Infinity, month: null },
    active: 'x',
    inboxOpen: '3',
  });
  assert.deepEqual(view.totals, { users: null, guests: null, google: null, emailOnly: null });
  assert.deepEqual(view.newUsers, { today: null, week: null, month: null });
  assert.deepEqual(view.active, { last24h: null, last7d: null, last30d: null });
  assert.equal(view.inboxOpen, null);
  // A real zero is a real count and stays zero.
  assert.equal(adminOverview({ totals: { users: 0 } }).totals.users, 0);
});

test('chart rows: junk dates drop, duplicates keep first, counts bounded', () => {
  const view = adminOverview({
    daily: [
      null, 'x', [],
      { date: '2026-02-30', signups: 9, logins: 9 },
      { date: 'not-a-date', signups: 9, logins: 9 },
      { date: '2026-12-19', signups: '2', logins: -3 },
      { date: '2026-12-19', signups: 99, logins: 99 },
      { date: '2026-12-18', signups: 1.9, logins: 1e20 },
    ],
    monthly: [
      { month: '2026-13', signups: 9, guests: 9 },
      { month: '2026-12', signups: 25, guests: null },
      { month: '2026-12', signups: 99, guests: 99 },
      { month: 'junk', signups: 1, guests: 1 },
    ],
  });
  assert.deepEqual(view.daily, [
    { date: '2026-12-18', signups: 1, logins: 1_000_000_000 },
    { date: '2026-12-19', signups: 0, logins: 0 },
  ]);
  assert.deepEqual(view.monthly, [{ month: '2026-12', signups: 25, guests: 0 }]);
});

test('chart lists capped at backend spans (90 days, 12 months)', () => {
  const daily = Array.from({ length: 200 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
    signups: 1,
    logins: 1,
  }));
  const monthly = Array.from({ length: 30 }, (_, i) => ({
    month: new Date(Date.UTC(2024, i, 1)).toISOString().slice(0, 7),
    signups: 1,
    guests: 0,
  }));
  const view = adminOverview({ daily, monthly });
  assert.equal(view.daily.length, 90);
  assert.equal(view.monthly.length, 12);
});

test('junk fuzz never throws and every count is null or a bounded integer', () => {
  const junk = [null, undefined, 0, -1, 1.5, NaN, Infinity, '', 'x', [], {}, { users: [] },
    { date: '2026-12-19' }, { month: '2026-12' }, { signups: 'x' }, 42];
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = () => junk[Math.floor(rand() * junk.length)];
  for (let trial = 0; trial < 3000; trial += 1) {
    const view = adminOverview({
      totals: pick(), newUsers: pick(), active: pick(), inboxOpen: pick(),
      daily: Array.from({ length: Math.floor(rand() * 6) }, pick),
      monthly: Array.from({ length: Math.floor(rand() * 6) }, pick),
    });
    assert.ok(view);
    for (const group of [view.totals, view.newUsers, view.active]) {
      for (const value of Object.values(group)) {
        assert.ok(value === null || (Number.isInteger(value) && value >= 0 && value <= 1_000_000_000));
      }
    }
    assert.ok(view.inboxOpen === null || Number.isInteger(view.inboxOpen));
    assert.equal(new Set(view.daily.map((r) => r.date)).size, view.daily.length);
    assert.equal(new Set(view.monthly.map((r) => r.month)).size, view.monthly.length);
    for (const row of [...view.daily, ...view.monthly]) {
      assert.ok(Number.isInteger(row.signups) && row.signups >= 0);
    }
  }
});
