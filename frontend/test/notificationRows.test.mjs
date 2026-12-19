import assert from 'node:assert/strict';
import test from 'node:test';
import { notificationPage, withNotificationsRead } from '../src/layouts/notificationRows.js';

const hunt = {
  id: 'ntf_abc123', type: 'hunt_finished', title: 'Hunt finished: example.com',
  chatId: 'chat_xyz789', read: false, createdAt: '2026-12-19T10:00:00.000Z',
};

test('a real notifications page passes through', () => {
  const page = notificationPage({ items: [hunt, { ...hunt, id: 'ntf_def456', type: 'hunt_failed', read: true }], unreadCount: 7 });
  assert.equal(page.items.length, 2);
  assert.equal(page.items[0].title, 'Hunt finished: example.com');
  assert.equal(page.items[0].chatId, 'chat_xyz789');
  assert.equal(page.items[0].read, false);
  assert.equal(page.items[0].failed, false);
  assert.equal(page.items[1].failed, true);
  assert.equal(page.unreadCount, 7); // server total can exceed the visible page
});

test('junk page and rows render inert, never throw', () => {
  for (const data of [null, undefined, 'x', 5, [], { items: 'x' }, { items: {} }]) {
    assert.deepEqual(notificationPage(data), { items: [], unreadCount: 0 });
  }
  const page = notificationPage({
    items: [
      null, 'x', [], 42,
      { id: '../admin', type: { evil: 1 }, title: { text: 'hi' }, chatId: '../../settings', read: 'false', createdAt: {} },
      { id: 'ntf_ok', type: 'hunt_failed extra', title: '  Real title  ', chatId: 'chat/a', read: 0, createdAt: 'not-a-date' },
      { ...hunt, title: '' },
      hunt,
      { ...hunt, title: 'Duplicate id' },
    ],
    unreadCount: '5',
  });
  // Non-objects, title-less rows and the duplicate id are dropped.
  assert.equal(page.items.length, 2);
  assert.equal(new Set(page.items.map((r) => r.key)).size, 2);
  for (const row of page.items) {
    assert.equal(typeof row.title, 'string');
    assert.ok(row.id === '' || /^[A-Za-z0-9_-]{1,80}$/.test(row.id));
    assert.ok(row.chatId === null || /^[A-Za-z0-9_-]{1,80}$/.test(row.chatId));
    assert.match(row.type, /^[a-z][a-z0-9_]{0,40}$/);
    assert.equal(typeof row.read, 'boolean');
  }
  assert.equal(page.items[0].id, 'ntf_ok');
  assert.equal(page.items[0].title, 'Real title');
  assert.equal(page.items[0].chatId, null); // path-like chat id never reaches the route
  assert.equal(page.items[0].type, 'info'); // junk type never reaches the class name
  assert.equal(page.items[0].read, false); // junk read never reads as read
  assert.equal(page.items[0].createdAt, null);
  assert.equal(page.unreadCount, 2); // junk count derives from visible unread
});

test('unread count is a real bounded count, never below visible unread', () => {
  assert.equal(notificationPage({ items: [hunt], unreadCount: 0 }).unreadCount, 1);
  assert.equal(notificationPage({ items: [], unreadCount: -3 }).unreadCount, 0);
  assert.equal(notificationPage({ items: [], unreadCount: 2.9 }).unreadCount, 2);
  assert.equal(notificationPage({ items: [], unreadCount: Infinity }).unreadCount, 0);
  assert.equal(notificationPage({ items: [], unreadCount: 1e18 }).unreadCount, 100000);
  assert.equal(notificationPage({ items: [{ ...hunt, read: true }] }).unreadCount, 0);
});

test('caps: title and list size are bounded', () => {
  assert.equal(notificationPage({ items: [{ ...hunt, title: 'x'.repeat(100000) }] }).items[0].title.length, 300);
  const many = Array.from({ length: 5000 }, (_, i) => ({ ...hunt, id: `ntf_${i}` }));
  assert.equal(notificationPage({ items: many }).items.length, 100);
});

test('mark-read fold only counts rows that actually transition', () => {
  const page = notificationPage({
    items: [hunt, { ...hunt, id: 'ntf_b', read: true }, { ...hunt, id: 'ntf_c' }],
    unreadCount: 10,
  });
  // Unknown, duplicate and already-read ids must not drain the badge.
  const one = withNotificationsRead(page, ['ntf_abc123', 'ntf_abc123', 'ntf_b', 'ntf_missing', '../admin']);
  assert.equal(one.items[0].read, true);
  assert.equal(one.items[2].read, false);
  assert.equal(one.unreadCount, 9);
  const all = withNotificationsRead(page, 'all');
  assert.ok(all.items.every((r) => r.read));
  assert.equal(all.unreadCount, 0);
  // Junk folds survive and change nothing.
  for (const junk of [null, undefined, 'ntf_abc123', 5, {}]) {
    assert.equal(withNotificationsRead(page, junk).unreadCount, 10);
  }
  assert.deepEqual(withNotificationsRead(null, 'all'), { items: [], unreadCount: 0 });
  assert.deepEqual(withNotificationsRead('junk', ['ntf_abc123']), { items: [], unreadCount: 0 });
});

test('3000-trial junk fuzz: rows stay renderable, routes stay safe', () => {
  const junk = [null, undefined, 0, 1, NaN, 'x', 'ntf_abc123', 'hunt_failed', 'chat_xyz789', true, false, {}, [], hunt, -1, Infinity, '2026-12-19T10:00:00.000Z'];
  let seed = 11;
  const pick = () => junk[(seed = (seed * 1103515245 + 12345) % 2147483648) % junk.length];
  for (let i = 0; i < 3000; i += 1) {
    const page = notificationPage({
      items: Array.from({ length: 3 }, () => ({
        id: pick(), type: pick(), title: pick(), chatId: pick(), read: pick(), createdAt: pick(),
      })),
      unreadCount: pick(),
    });
    assert.ok(Number.isInteger(page.unreadCount) && page.unreadCount >= 0 && page.unreadCount <= 100000);
    assert.equal(new Set(page.items.map((r) => r.key)).size, page.items.length);
    for (const row of page.items) {
      assert.equal(typeof row.title, 'string');
      assert.ok(row.title.length > 0 && row.title.length <= 300);
      assert.ok(row.id === '' || /^[A-Za-z0-9_-]{1,80}$/.test(row.id));
      assert.ok(row.chatId === null || /^[A-Za-z0-9_-]{1,80}$/.test(row.chatId));
      assert.match(row.type, /^[a-z][a-z0-9_]{0,40}$/);
      assert.ok(row.createdAt === null || typeof row.createdAt === 'string');
    }
    withNotificationsRead(page, pick());
    withNotificationsRead(pick(), 'all');
  }
});
