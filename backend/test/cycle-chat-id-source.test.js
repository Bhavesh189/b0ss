/**
 * Non-stop cycle — chat id verified at the source. cleanItems keeps any
 * non-empty string id, so a legacy/imported/torn row with a path-like or
 * oversized id reached clients raw through toChat (the frontend now drops
 * such rows, but the API still emitted them), embedded itself in the
 * listChats pagination cursor (an oversized id made nextCursor exceed the
 * decode cap, so page 2 threw), and searchMessages handed the agent a raw
 * chatId/title. A hunt row is a link: only a safe-segment id (the same
 * shape the route param and the frontend accept) may leave the backend.
 * Junk-id rows are filtered before paging; valid rows keep exact shape,
 * order and cursor format.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-chat-id-source-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore, getStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));
const { toChat, listChats, searchMessages, touchChat, renameChat } = await import('../src/services/chats.js');

const USER = '0123456789abcdef01234567';
const NEW = '2026-12-19T00:00:00.000Z';
const OLD = '2026-12-17T00:00:00.000Z';
const JUNK_IDS = ['../../etc', 'a/b', '..', 'chat id', 'chat%2fid', 'x'.repeat(81), 'x'.repeat(5000), '', 42, null, undefined, { x: 1 }, ['c'], 'chat\nid'];

async function seed(name, items) {
  const file = getStore().userPath(USER, `${name}.json`);
  await getStore().ensureDir(path.dirname(file));
  await fsp.writeFile(file, JSON.stringify({ items }));
}

test('toChat: only a safe-segment id keeps its row, valid row exact', () => {
  for (const id of JUNK_IDS) {
    assert.equal(toChat({ id, title: 't', preview: 'p', createdAt: NEW, updatedAt: NEW }), null, `id=${String(id).slice(0, 30)}`);
  }
  assert.deepEqual(
    toChat({ id: 'chat_AbC-123_x', title: 'Hunt', preview: 'hi', createdAt: NEW, updatedAt: OLD }),
    { id: 'chat_AbC-123_x', title: 'Hunt', preview: 'hi', createdAt: NEW, updatedAt: OLD },
  );
});

test('listChats: junk-id rows filtered before paging, cursor walk intact', async () => {
  await seed('chats', [
    { id: 'x'.repeat(5000), title: 'huge', preview: '', createdAt: NEW, updatedAt: NEW },
    { id: '../../etc', title: 'path', preview: '', createdAt: NEW, updatedAt: NEW },
    { id: 'chat_new', title: 'new', preview: '', createdAt: NEW, updatedAt: NEW },
    { id: 'chat_old', title: 'old', preview: '', createdAt: OLD, updatedAt: OLD },
    { id: 'chat_mid', title: 'mid', preview: '', createdAt: OLD, updatedAt: '2026-12-18T00:00:00.000Z' },
  ]);
  const seen = [];
  let cursor;
  do {
    const page = await listChats(USER, { cursor, limit: '2' });
    seen.push(...page.items.map((i) => i.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, ['chat_new', 'chat_mid', 'chat_old']);
});

test('searchMessages: junk-id hunt skipped, title capped string', async () => {
  await seed('chats', [
    { id: '../../etc', title: { x: 1 }, preview: '', createdAt: NEW, updatedAt: NEW },
    { id: 'chat_ok', title: 'T'.repeat(500), preview: '', createdAt: NEW, updatedAt: NEW },
  ]);
  await seed('hunts/chat_ok/messages', [
    { id: 'msg_1', role: 'user', content: 'find the needle here', createdAt: NEW },
  ]);
  const hits = await searchMessages(USER, { query: 'needle' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].chatId, 'chat_ok');
  assert.equal(hits[0].chatTitle, 'T'.repeat(200));
});

test('touchChat/renameChat: junk-id row never emitted', async () => {
  await seed('chats', [
    { id: 'a/b', title: 'path', preview: '', createdAt: NEW, updatedAt: NEW },
    { id: 'chat_ok', title: 'ok', preview: '', createdAt: NEW, updatedAt: NEW },
  ]);
  assert.equal(await touchChat(USER, 'a/b', { preview: 'x' }), null);
  await assert.rejects(() => renameChat(USER, 'a/b', 'new title'), /not found/i);
  const ok = await touchChat(USER, 'chat_ok', { preview: 'x' });
  assert.equal(ok.id, 'chat_ok');
  assert.equal((await renameChat(USER, 'chat_ok', 'renamed')).title, 'renamed');
});
