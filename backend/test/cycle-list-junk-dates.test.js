/**
 * Non-stop cycle — junk dates in the remaining paged lists must page
 * last, never pin on top. Memory/files got epoch-sentinel cursor keys
 * last cycle; chats, feed, approvals, notifications (and the findings
 * route) still built sort keys as `${date}|${id}` straight from the
 * stored row, so a legacy/imported/torn row with an object/string-junk
 * date stringified ahead of every real ISO date ("[object Object]|id"
 * > "2026-…|id") and sat at the top of the list forever, and its junk
 * date reached the client as-is. Junk dates now use the sentinel key
 * (chats fall back to a real createdAt), exposed dates read null, and
 * valid rows keep exact order, shapes and cursor format.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-list-junk-dates-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore, getStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));
const { listChats } = await import('../src/services/chats.js');
const { listFeed } = await import('../src/services/content.js');
const { listApprovals, listNotifications } = await import('../src/services/agentCore.js');

const USER = '0123456789abcdef01234567';
const NEW = '2026-12-19T00:00:00.000Z';
const OLD = '2026-12-17T00:00:00.000Z';

async function seed(name, items) {
  const file = getStore().userPath(USER, `${name}.json`);
  await getStore().ensureDir(path.dirname(file));
  await fsp.writeFile(file, JSON.stringify({ items }));
}

async function walk(list, args = {}) {
  const seen = [];
  let cursor;
  do {
    const page = await list(USER, { ...args, cursor, limit: '2' });
    seen.push(...page.items.map((i) => i.id));
    cursor = page.nextCursor;
  } while (cursor);
  return seen;
}

test('listChats: junk updatedAt falls back to createdAt, fully junk pages last', async () => {
  await seed('chats', [
    { id: 'chat_junk', title: 'junk', createdAt: { x: 1 }, updatedAt: 'zzzz' },
    { id: 'chat_old', title: 'old', createdAt: OLD, updatedAt: OLD },
    { id: 'chat_fallback', title: 'fb', createdAt: NEW, updatedAt: { evil: true } },
    { id: 'chat_mid', title: 'mid', createdAt: OLD, updatedAt: '2026-12-18T00:00:00.000Z' },
  ]);
  assert.deepEqual(await walk(listChats), ['chat_fallback', 'chat_mid', 'chat_old', 'chat_junk']);
  const all = await listChats(USER, { limit: '10' });
  const junk = all.items.find((c) => c.id === 'chat_junk');
  assert.equal(junk.createdAt, null);
  assert.equal(junk.updatedAt, null);
  assert.equal(all.items.find((c) => c.id === 'chat_old').updatedAt, OLD);
});

test('listFeed: junk publishedAt pages last, exposed as null', async () => {
  await seed('feed', [
    { id: 'post_junk', tag: 't', title: 'j', body: 'b', readMinutes: 1, publishedAt: ['x'] },
    { id: 'post_old', tag: 't', title: 'o', body: 'b', readMinutes: 1, publishedAt: OLD },
    { id: 'post_new', tag: 't', title: 'n', body: 'b', readMinutes: 1, publishedAt: NEW },
  ]);
  assert.deepEqual(await walk(listFeed), ['post_new', 'post_old', 'post_junk']);
  const all = await listFeed(USER, { limit: '10' });
  assert.equal(all.items.find((p) => p.id === 'post_junk').publishedAt, null);
  assert.equal(all.items.find((p) => p.id === 'post_new').publishedAt, NEW);
});

test('listApprovals: junk createdAt pages last, junk decidedAt reads null', async () => {
  await seed('approvals', [
    { id: 'apr_junk', chatId: 'c1', title: 'j', status: 'pending', createdAt: 9999999999999, decidedAt: { x: 1 } },
    { id: 'apr_old', chatId: 'c1', title: 'o', status: 'pending', createdAt: OLD, decidedAt: null },
    { id: 'apr_new', chatId: 'c1', title: 'n', status: 'pending', createdAt: NEW, decidedAt: NEW },
  ]);
  assert.deepEqual(await walk(listApprovals), ['apr_new', 'apr_old', 'apr_junk']);
  const all = await listApprovals(USER, { limit: '10' });
  const junk = all.items.find((a) => a.id === 'apr_junk');
  assert.equal(junk.createdAt, null);
  assert.equal(junk.decidedAt, null);
  assert.equal(all.items.find((a) => a.id === 'apr_new').decidedAt, NEW);
});

test('listNotifications: junk createdAt pages last, unread count intact', async () => {
  await seed('notifications', [
    { id: 'ntf_junk', type: 'info', title: 'j', read: false, createdAt: 'not-a-date' },
    { id: 'ntf_old', type: 'info', title: 'o', read: true, createdAt: OLD },
    { id: 'ntf_new', type: 'info', title: 'n', read: false, createdAt: NEW },
  ]);
  assert.deepEqual(await walk(listNotifications), ['ntf_new', 'ntf_old', 'ntf_junk']);
  const all = await listNotifications(USER, { limit: '10' });
  assert.equal(all.unreadCount, 2);
  assert.equal(all.items.find((n) => n.id === 'ntf_junk').createdAt, null);
});

test('junk-date fuzz: no junk date ever outranks a real one', async () => {
  const junks = [{}, [], 0, 9999999999999, true, null, undefined, '', 'zzzz', '9999-99-99', '2026-13-45T99:99:99Z', '[object Object]'];
  const items = junks.map((d, i) => ({ id: `ntf_j${i}`, type: 'info', title: 'j', read: true, createdAt: d }));
  items.push({ id: 'ntf_real', type: 'info', title: 'r', read: true, createdAt: OLD });
  await seed('notifications', items);
  const all = await listNotifications(USER, { limit: '50' });
  assert.equal(all.items[0].id, 'ntf_real');
  assert.equal(all.items.length, items.length);
  for (const item of all.items.slice(1)) assert.equal(item.createdAt, null);
});
