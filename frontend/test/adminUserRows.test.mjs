import assert from 'node:assert/strict';
import test from 'node:test';
import { adminActivityPage, adminUserDetail, adminUsersPage, blockedNotice } from '../src/features/admin/adminUserRows.js';

const user = {
  id: '000000000000000000000001',
  name: 'Bhavesh Sharma',
  email: 'bhavesh@example.com',
  googleEmail: null,
  avatarUrl: 'https://example.com/a.png',
  type: 'google',
  createdAt: '2026-12-01T00:00:00.000Z',
  lastLoginAt: '2026-12-19T10:00:00.000Z',
  lastActiveAt: '2026-12-19T11:00:00.000Z',
  loginCount: 12,
  messageCount: 340,
  huntCount: 5,
  credits: 125000,
  blocked: false,
  blockedReason: null,
  blockedAt: null,
  blockedBy: null,
  accountsOnDevice: 2,
};

const event = {
  id: '0000000000000000000000aa',
  userName: 'Bhavesh Sharma',
  type: 'settings_changed',
  method: 'google',
  device: 'Chrome on Android',
  meta: { via: 'voice', outcome: 'failed', keys: ['theme'], email: 'bhavesh@example.com', mode: 'test' },
  at: '2026-12-19T11:00:00.000Z',
};

test('real users/activity/detail payloads pass through exact', () => {
  assert.deepEqual(adminUsersPage({ items: [user], page: 1, pages: 3, total: 61 }), {
    items: [{ key: `${user.id}#0`, canOpen: true, ...user }],
    page: 1,
    pages: 3,
    total: 61,
  });
  assert.deepEqual(adminActivityPage({ items: [event], page: 2, pages: 4, total: 151 }), {
    items: [{ key: `${event.id}#0`, ...event }],
    page: 2,
    pages: 4,
    total: 151,
  });
  const detail = adminUserDetail({
    user,
    activity: [event],
    deviceAccounts: [{ id: user.id, name: user.name, email: user.email, createdAt: user.createdAt, blocked: false }],
  });
  assert.deepEqual(detail.user, { key: `${user.id}#0`, canOpen: true, ...user });
  assert.deepEqual(detail.activity, [{ key: `${event.id}#0`, ...event }]);
  assert.deepEqual(detail.deviceAccounts, [
    { key: `${user.id}#0`, canSelect: true, id: user.id, name: user.name, email: user.email, createdAt: user.createdAt, blocked: false },
  ]);
});

test('junk pages render as no data, partial pages never throw', () => {
  for (const data of [null, undefined, 'x', 5, [], true]) {
    assert.equal(adminUsersPage(data), null);
    assert.equal(adminActivityPage(data), null);
    assert.equal(adminUserDetail(data), null);
  }
  assert.deepEqual(adminUsersPage({}), { items: [], page: 1, pages: 1, total: 0 });
  assert.deepEqual(adminUsersPage({ items: 'x', page: {}, pages: '3', total: NaN }), {
    items: [], page: 1, pages: 1, total: 0,
  });
  assert.deepEqual(adminActivityPage({ items: { 0: event } }), { items: [], page: 1, pages: 1, total: 0 });
  // No real user object = no detail actions (block/grant) to offer.
  assert.equal(adminUserDetail({ user: 'x', activity: [], deviceAccounts: [] }), null);
  assert.equal(adminUserDetail({}), null);
  const detail = adminUserDetail({ user: {}, activity: 'x', deviceAccounts: { length: 2 } });
  assert.deepEqual(detail.activity, []);
  assert.deepEqual(detail.deviceAccounts, []);
});

test('user rows: junk never reaches React, routes, or fabricated state', () => {
  const page = adminUsersPage({
    items: [
      null, 'x', [],
      { ...user, id: '../admin', name: { x: 1 }, email: ['a'], type: 'superuser', blocked: 'false',
        loginCount: '12', messageCount: -3, huntCount: 1e20, credits: Infinity,
        createdAt: 'not-a-date', lastLoginAt: {}, accountsOnDevice: '2' },
      user,
      { ...user, name: 'Duplicate row' },
    ],
    page: 99, pages: 2, total: 1e20,
  });
  assert.equal(page.items.length, 2);
  const [junk, real] = page.items;
  assert.equal(junk.id, '');
  assert.equal(junk.canOpen, false);
  assert.equal(junk.name, '');
  assert.equal(junk.email, null);
  assert.equal(junk.type, 'unknown');
  assert.equal(junk.blocked, false);
  assert.equal(junk.loginCount, 0);
  assert.equal(junk.messageCount, 0);
  assert.equal(junk.huntCount, 1_000_000_000);
  assert.equal(junk.credits, 0);
  assert.equal(junk.createdAt, null);
  assert.equal(junk.lastLoginAt, null);
  assert.equal(junk.accountsOnDevice, null);
  assert.equal(real.name, user.name);
  // Pager numbers are real and in range, never objects/NaN.
  assert.deepEqual([page.page, page.pages, page.total], [2, 2, 1_000_000_000]);
});

test('user text is capped and blocked detail fields are closed sets', () => {
  const detail = adminUserDetail({
    user: {
      ...user,
      name: 'n'.repeat(500),
      email: 'e'.repeat(500),
      blocked: true,
      blockedReason: { x: 1 },
      blockedBy: 'b'.repeat(500),
      blockedAt: 'junk',
      avatarUrl: { href: 'x' },
    },
    activity: [],
    deviceAccounts: [
      null,
      { id: '../../etc', name: { x: 1 }, email: 5, blocked: 'yes' },
      { id: user.id, name: 'Same', email: null, blocked: true },
      { id: user.id, name: 'Duplicate', email: null, blocked: false },
    ],
  });
  assert.equal(detail.user.name.length, 60);
  assert.equal(detail.user.email.length, 254);
  assert.equal(detail.user.blockedReason, null);
  assert.equal(detail.user.blockedBy.length, 254);
  assert.equal(detail.user.blockedAt, null);
  assert.equal(detail.user.avatarUrl, null);
  assert.equal(detail.deviceAccounts.length, 2);
  assert.equal(detail.deviceAccounts[0].canSelect, false);
  assert.equal(detail.deviceAccounts[0].id, '');
  assert.equal(detail.deviceAccounts[0].blocked, false);
  assert.equal(detail.deviceAccounts[1].canSelect, true);
});

test('activity rows: junk type/method/meta never crash or fabricate', () => {
  const page = adminActivityPage({
    items: [
      null,
      { ...event, id: 'a/b', type: { x: 1 }, method: 'carrier-pigeon', device: { x: 1 },
        userName: ['x'], at: 'Invalid Date',
        meta: { via: 'voice', outcome: { x: 1 }, keys: 'theme', email: { x: 1 }, mode: 'staging' } },
      { ...event, type: 'payment_approved', meta: { keys: ['ok', 5, null, 'k'.repeat(100)], mode: 'production' } },
      event,
    ],
    page: 1, pages: 1, total: 4,
  });
  // The last row repeats the newer row's id: one event, one row.
  assert.equal(page.items.length, 2);
  const [junk, newer] = page.items;
  assert.equal(junk.id, '');
  assert.equal(junk.type, 'unknown');
  assert.equal(junk.method, null);
  assert.equal(junk.device, null);
  assert.equal(junk.userName, null);
  assert.equal(junk.at, null);
  // Only the real voice marker survives; junk outcome/keys/email/mode drop
  // instead of crashing describeEvent or claiming Production.
  assert.deepEqual(junk.meta, { via: 'voice' });
  // A newer backend event type (plain token) still shows as itself.
  assert.equal(newer.type, 'payment_approved');
  assert.deepEqual(newer.meta, { keys: ['ok', 'k'.repeat(40)], mode: 'production' });
});

test('lists capped at backend limits (100 users, 200 activity, 500 detail)', () => {
  const users = Array.from({ length: 150 }, (_, i) => ({ ...user, id: `user${i}` }));
  assert.equal(adminUsersPage({ items: users }).items.length, 100);
  const events = Array.from({ length: 300 }, (_, i) => ({ ...event, id: `event${i}` }));
  assert.equal(adminActivityPage({ items: events }).items.length, 200);
  const many = Array.from({ length: 600 }, (_, i) => ({ ...event, id: `event${i}` }));
  assert.equal(adminUserDetail({ user, activity: many, deviceAccounts: [] }).activity.length, 500);
});

test('junk fuzz never throws and every field stays render-safe', () => {
  const junk = [null, undefined, 0, -1, 1.5, NaN, Infinity, '', 'x', [], {}, { id: '../x' },
    { type: 'login' }, { meta: { keys: 'x' } }, 42, true];
  let seed = 7;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = () => junk[Math.floor(rand() * junk.length)];
  const rows = () => Array.from({ length: Math.floor(rand() * 6) }, pick);
  for (let trial = 0; trial < 3000; trial += 1) {
    const users = adminUsersPage({ items: rows(), page: pick(), pages: pick(), total: pick() });
    assert.ok(users.page >= 1 && users.page <= users.pages && users.total >= 0);
    assert.equal(new Set(users.items.map((r) => r.key)).size, users.items.length);
    for (const row of users.items) {
      assert.equal(typeof row.name, 'string');
      assert.ok(['guest', 'google', 'email', 'unknown'].includes(row.type));
      assert.equal(typeof row.blocked, 'boolean');
      for (const n of [row.loginCount, row.messageCount, row.huntCount, row.credits]) {
        assert.ok(Number.isInteger(n) && n >= 0 && n <= 1_000_000_000);
      }
      if (!row.canOpen) assert.equal(row.id, '');
    }
    const activity = adminActivityPage({ items: rows(), page: pick(), pages: pick(), total: pick() });
    for (const row of activity.items) {
      assert.match(row.type, /^[a-z_]{1,40}$/);
      assert.ok(row.method === null || ['email', 'google', 'guest'].includes(row.method));
      assert.ok(row.at === null || !Number.isNaN(new Date(row.at).getTime()));
      if (row.meta?.keys) assert.ok(Array.isArray(row.meta.keys));
    }
    const detail = adminUserDetail({ user: pick(), activity: rows(), deviceAccounts: rows() });
    if (detail) {
      for (const row of detail.deviceAccounts) {
        if (!row.canSelect) assert.equal(row.id, '');
      }
    }
  }
});

test('blocked notice never fabricates an admin for a torn/unknown reason', () => {
  const tail = 'The user sees a notice in chat and a restore request is in the Inbox.';
  // Valid payloads keep today's exact copy.
  assert.equal(
    blockedNotice({ blocked: true, blockedReason: 'admin', blockedBy: 'boss@example.com', blockedAt: '2026-12-19T00:00:00.000Z' }, '19 Dec 2026'),
    `Blocked by an admin (boss@example.com) · 19 Dec 2026. ${tail}`,
  );
  assert.equal(
    blockedNotice({ blocked: true, blockedReason: 'device_abuse', blockedBy: 'auto', blockedAt: '2026-12-19T00:00:00.000Z' }, '19 Dec 2026'),
    `Blocked automatically — too many accounts from one device (auto) · 19 Dec 2026. ${tail}`,
  );
  // Torn row: blocked with no/unknown reason must not claim an admin did it,
  // must not name an actor, and must not dangle a separator for a missing date.
  for (const blockedReason of [null, undefined, 'fraud', '', { x: 1 }, 42]) {
    assert.equal(
      blockedNotice({ blocked: true, blockedReason, blockedBy: 'someone@example.com', blockedAt: null }, ''),
      `Blocked. ${tail}`,
    );
  }
  assert.equal(
    blockedNotice({ blocked: true, blockedReason: null, blockedBy: null, blockedAt: '2026-12-19T00:00:00.000Z' }, '19 Dec 2026'),
    `Blocked · 19 Dec 2026. ${tail}`,
  );
  // Not blocked / junk user: no notice at all.
  for (const u of [null, undefined, 'x', {}, { blocked: false }, { blocked: 'true' }]) {
    assert.equal(blockedNotice(u, '19 Dec 2026'), null);
  }
  // Junk actor/date labels never reach the sentence.
  assert.equal(
    blockedNotice({ blocked: true, blockedReason: 'admin', blockedBy: { x: 1 }, blockedAt: 'junk' }, { x: 1 }),
    `Blocked by an admin. ${tail}`,
  );
});

test('blockedReason is a closed set at the edge', () => {
  for (const [raw, want] of [['admin', 'admin'], ['device_abuse', 'device_abuse'],
    ['fraud', null], ['ADMIN', null], [' admin ', null], [null, null], [42, null]]) {
    const page = adminUsersPage({ items: [{ ...user, blocked: true, blockedReason: raw }] });
    assert.equal(page.items[0].blockedReason, want, String(raw));
  }
});
