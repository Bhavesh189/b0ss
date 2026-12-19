/**
 * Non-stop cycle — backend notification rows must read junk-safe, not
 * just the bell. The frontend bell coerces GET /notifications before
 * render, but toNotification still passed the stored row raw: an
 * object type/title/chatId reached the client as stored, a path-like
 * chatId went into the chat route, an unbounded title (hunt/schedule
 * titles are interpolated into notify()) bloated every poll, and a
 * junk `read` like the string "false" counted as read in unreadCount
 * while the bell showed the row unread — badge and rows disagreed.
 * A title-less junk row also counted toward unreadCount while the
 * bell drops it, so the badge could never drain. Rows now coerce at
 * the mapper (same caps/tokens the bell enforces), notify() coerces
 * on write, and valid rows keep exact shapes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-notification-junk-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore, getStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));
const { toNotification, notify, listNotifications, markNotificationsRead } =
  await import('../src/services/agentCore.js');

const USER = '0123456789abcdef01234567';
const OLD = '2026-12-17T00:00:00.000Z';

async function seed(items) {
  const file = getStore().userPath(USER, 'notifications.json');
  await getStore().ensureDir(path.dirname(file));
  await fsp.writeFile(file, JSON.stringify({ items }));
}

const valid = {
  id: 'ntf_ok', type: 'hunt_finished', title: 'Hunt finished: demo',
  chatId: 'chat_1', read: false, createdAt: OLD,
};

test('toNotification: valid row exact, junk fields coerce like the bell', () => {
  assert.deepEqual(toNotification(valid), valid);
  assert.deepEqual(
    toNotification({ id: 'ntf_j', type: { x: 1 }, title: { evil: true }, chatId: '../etc', read: 'false', createdAt: OLD }),
    { id: 'ntf_j', type: 'info', title: '', chatId: null, read: false, createdAt: OLD },
  );
  const long = toNotification({ ...valid, title: 't'.repeat(5000), type: 'Bad Type!', chatId: { c: 1 }, read: 1 });
  assert.equal(long.title.length, 300);
  assert.equal(long.type, 'info');
  assert.equal(long.chatId, null);
  assert.equal(long.read, false);
  assert.equal(toNotification({ ...valid, id: 'a/b' }).id, '');
  assert.equal(toNotification({ ...valid, read: true }).read, true);
});

test('listNotifications: unreadCount matches visible rows, junk read/title never skews badge', async () => {
  await seed([
    valid,
    { id: 'ntf_read', type: 'payment', title: 'Paid', chatId: null, read: true, createdAt: OLD },
    { id: 'ntf_junkread', type: 'info', title: 'Still unread', chatId: null, read: 'false', createdAt: OLD },
    { id: 'ntf_notitle', type: 'info', title: { evil: true }, chatId: null, read: false, createdAt: OLD },
    { id: 'ntf_blank', type: 'info', title: '   ', chatId: null, read: false, createdAt: OLD },
  ]);
  const page = await listNotifications(USER, { limit: '10' });
  // valid + junk-read are the only visible unread rows.
  assert.equal(page.unreadCount, 2);
  for (const item of page.items) {
    assert.equal(typeof item.title, 'string');
    assert.ok(item.title.length <= 300);
    assert.equal(typeof item.read, 'boolean');
    assert.match(item.type, /^[a-z][a-z0-9_]{0,40}$/);
  }
});

test('notify: junk/unbounded input coerces on write, blank title stores nothing', async () => {
  await seed([]);
  const made = await notify(USER, { type: 'Bad Type!', title: 'x'.repeat(5000), chatId: '../etc' });
  assert.equal(made.type, 'info');
  assert.equal(made.title.length, 300);
  assert.equal(made.chatId, null);
  assert.equal(made.read, false);
  const blank = await notify(USER, { type: 'info', title: { evil: true }, chatId: 'chat_1' });
  assert.equal(blank.title, '');
  const page = await listNotifications(USER, { limit: '10' });
  assert.equal(page.items.length, 1);
  assert.equal(page.unreadCount, 1);
});

test('markNotificationsRead: junk ids harmless, real id still drains', async () => {
  await seed([valid, { ...valid, id: 'ntf_2', title: 'two' }]);
  await markNotificationsRead(USER, { ids: [{ evil: true }, 42, null, 'ntf_ok', 'ntf_ok'] });
  const page = await listNotifications(USER, { limit: '10' });
  assert.equal(page.unreadCount, 1);
  assert.equal(page.items.find((i) => i.id === 'ntf_ok').read, true);
});

test('toNotification junk fuzz: never throws, output always bell-safe', () => {
  const junk = [null, undefined, 0, 1, 'x', '', [], {}, { toString: () => 'ntf_fake' }, true, NaN, 'a'.repeat(9000)];
  let seedN = 42;
  const rand = () => { seedN = (seedN * 1103515245 + 12345) % 2147483648; return seedN / 2147483648; };
  const pick = () => junk[Math.floor(rand() * junk.length)];
  for (let i = 0; i < 3000; i += 1) {
    const out = toNotification({ id: pick(), type: pick(), title: pick(), chatId: pick(), read: pick(), createdAt: pick() });
    assert.match(out.id, /^[A-Za-z0-9_-]{0,80}$/);
    assert.match(out.type, /^[a-z][a-z0-9_]{0,40}$/);
    assert.equal(typeof out.title, 'string');
    assert.ok(out.title.length <= 300);
    assert.ok(out.chatId === null || /^[A-Za-z0-9_-]{1,80}$/.test(out.chatId));
    assert.equal(typeof out.read, 'boolean');
    assert.ok(out.createdAt === null || typeof out.createdAt === 'string');
  }
});
