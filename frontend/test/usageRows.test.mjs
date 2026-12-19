import assert from 'node:assert/strict';
import test from 'node:test';
import { dailyRows, huntRows, meterView, usagePanelView, usageView } from '../src/features/usage/usageRows.js';

const good = {
  percentUsed: 42, usedThisMonth: 21000, available: 29000, balance: 5000,
  free: { remaining: 24000, monthly: 50000 }, unlimited: false,
  daily: [{ date: '2026-12-18', tokens: 1200, costUsd: 0.01 }],
  hunts: [{ chatId: 'abc123', title: 'SEEK hunt', lastAt: '2026-12-18T10:00:00.000Z', tokens: 900, costUsd: 0.02 }],
  caps: { lifetime: { used: 26000, cap: 100000 } }, costThisMonth: 0.35,
};

test('a real payload passes through unchanged in shape', () => {
  const view = usageView(good);
  assert.equal(view.percentUsed, 42);
  assert.equal(view.usedThisMonth, 21000);
  assert.deepEqual(view.free, { remaining: 24000, monthly: 50000 });
  assert.deepEqual(view.capsLifetime, { used: 26000, cap: 100000 });
  assert.equal(view.daily[0].tokens, 1200);
  assert.equal(view.hunts[0].chatId, 'abc123');
  assert.equal(view.hunts[0].title, 'SEEK hunt');
});

test('junk tokens payload reads as no usage, never throws', () => {
  for (const junk of [null, undefined, 'x', 5, [], { free: null }, { free: 'x', caps: 'y', daily: {}, hunts: {} }]) {
    const view = usageView(junk);
    if (view === null) continue;
    assert.equal(view.free.remaining, 0);
    assert.deepEqual(view.daily, []);
    assert.deepEqual(view.hunts, []);
    assert.equal(view.capsLifetime, null);
  }
  assert.equal(usageView(null), null);
  assert.equal(usageView('tokens'), null);
});

test('percent and counts are clamped finite numbers', () => {
  assert.equal(usageView({ percentUsed: 250 }).percentUsed, 100);
  assert.equal(usageView({ percentUsed: -3 }).percentUsed, 0);
  assert.equal(usageView({ percentUsed: NaN }).percentUsed, 0);
  assert.equal(usageView({ percentUsed: '90' }).percentUsed, 0);
  assert.equal(usageView({ usedThisMonth: -5, balance: Infinity, costThisMonth: 'x' }).usedThisMonth, 0);
  assert.equal(usageView({ balance: Infinity }).balance, 0);
  assert.equal(usageView({ unlimited: 'yes' }).unlimited, false);
  assert.equal(usageView({ unlimited: true }).unlimited, true);
});

test('daily rows drop junk, keep unique keys, cap the list', () => {
  const rows = dailyRows([
    null, 'x', { date: 'not-a-date', tokens: 5 }, { date: '2026-13-40', tokens: 5 },
    { date: '2026-12-18', tokens: '1200', costUsd: -1 },
    { date: '2026-12-18', tokens: 300, costUsd: 0.5 },
    { date: '2026-12-19', tokens: 700.9 },
  ]);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].tokens, 0);
  assert.equal(rows[0].costUsd, 0);
  assert.equal(new Set(rows.map((r) => r.key)).size, 3);
  assert.equal(rows[2].tokens, 700);
  assert.equal(dailyRows(Array.from({ length: 500 }, (_, i) => ({ date: '2026-12-18', tokens: i }))).length <= 92, true);
  assert.deepEqual(dailyRows('junk'), []);
});

test('hunt rows: junk chatId is not a route, object title never renders', () => {
  const rows = huntRows([
    null,
    { chatId: '../admin', title: { x: 1 }, lastAt: 'junk', tokens: -1, costUsd: NaN },
    { chatId: 'abc123', title: 'Real', lastAt: '2026-12-18T10:00:00.000Z', tokens: 10, costUsd: 0.1 },
    { chatId: 'abc123', title: 'Dupe id', tokens: 20 },
    { title: 'No id', tokens: 30 },
  ]);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].chatId, '');
  assert.equal(rows[0].title, '');
  assert.equal(rows[0].lastAt, null);
  assert.equal(rows[1].chatId, 'abc123');
  assert.equal(rows[2].chatId, '');
  assert.equal(new Set(rows.map((r) => r.key)).size, 4);
  assert.deepEqual(huntRows({}), []);
});

test('meter and panel views coerce junk meters', () => {
  assert.deepEqual(meterView(-5, 10), { used: 0, limit: 10, percent: 0 });
  assert.deepEqual(meterView(250, 100), { used: 250, limit: 100, percent: 100 });
  assert.deepEqual(meterView('x', 'y'), { used: 0, limit: null, percent: 0 });
  assert.deepEqual(meterView(5, 0), { used: 5, limit: null, percent: 0 });
  assert.equal(usagePanelView(null), null);
  assert.equal(usagePanelView('x'), null);
  const panel = usagePanelView({ tokens: good, hunts: null, messages: { used: 3, limit: 10 }, storage: 'junk' });
  assert.equal(panel.tokens.percentUsed, 42);
  assert.deepEqual(panel.hunts, { used: 0, limit: null, percent: 0 });
  assert.deepEqual(panel.messages, { used: 3, limit: 10, percent: 30 });
  assert.deepEqual(panel.storage, { used: 0, limit: null, percent: 0 });
  assert.equal(usagePanelView({}).tokens, null);
});

test('junk fuzz: never throws, invariants hold', () => {
  const junk = [null, undefined, 0, -1, NaN, Infinity, 'x', '', [], {}, { a: 1 }, true, '2026-12-18'];
  let seed = 42;
  const pick = () => junk[(seed = (seed * 1103515245 + 12345) % 2147483648) % junk.length];
  for (let i = 0; i < 3000; i += 1) {
    const payload = {
      percentUsed: pick(), usedThisMonth: pick(), available: pick(), balance: pick(),
      free: pick(), unlimited: pick(), caps: pick(), costThisMonth: pick(),
      daily: Array.from({ length: 4 }, () => ({ date: pick(), tokens: pick(), costUsd: pick() })),
      hunts: Array.from({ length: 4 }, () => ({ chatId: pick(), title: pick(), lastAt: pick(), tokens: pick(), costUsd: pick() })),
    };
    const view = usageView(payload);
    assert.ok(view.percentUsed >= 0 && view.percentUsed <= 100);
    for (const n of [view.usedThisMonth, view.available, view.balance, view.costThisMonth, view.free.remaining, view.free.monthly]) {
      assert.ok(Number.isFinite(n) && n >= 0);
    }
    assert.equal(new Set(view.daily.map((r) => r.key)).size, view.daily.length);
    assert.equal(new Set(view.hunts.map((r) => r.key)).size, view.hunts.length);
    for (const h of view.hunts) assert.ok(h.chatId === '' || /^[A-Za-z0-9_-]{1,80}$/.test(h.chatId));
    for (const d of view.daily) assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(d.date) && Number.isFinite(d.tokens));
    const panel = usagePanelView({ tokens: payload, hunts: pick(), messages: pick(), storage: pick() });
    for (const m of [panel.hunts, panel.messages, panel.storage]) assert.ok(m.percent >= 0 && m.percent <= 100);
  }
});
