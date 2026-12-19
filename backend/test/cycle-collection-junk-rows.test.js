/**
 * Non-stop cycle — one junk row must not brick a whole per-user
 * collection. Collection files are { items: [...] } where every row is
 * an object with a string id; a legacy/imported/torn row that is null,
 * a primitive, an array, or missing a string id used to reach every
 * caller, so list/get/patch/remove all threw on `row.id` and the whole
 * chats/memory/files list 500'd until manual file surgery. Junk rows
 * are dropped at the storage layer, valid rows keep their order,
 * duplicate ids keep the first row (the one get/patch already saw),
 * and the next write persists the cleaned document.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-collection-junk-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore, getStore, userData } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const USER = '0123456789abcdef01234567';
let seq = 0;

async function seedJunk(items) {
  const name = `junk-${++seq}`;
  const file = getStore().userPath(USER, `${name}.json`);
  await getStore().ensureDir(path.dirname(file));
  await fsp.writeFile(file, JSON.stringify({ items }));
  const { Collection } = await import('../src/storage/userData.js');
  return { col: new Collection(USER, name), file };
}

test('all() drops junk rows, keeps valid rows in order', async () => {
  const { col } = await seedJunk([
    { id: 'a', title: 'first' },
    null,
    'oops',
    42,
    ['array', 'row'],
    { title: 'no id' },
    { id: 7, title: 'numeric id' },
    { id: '', title: 'empty id' },
    { id: null, title: 'null id' },
    { id: 'b', title: 'second' },
  ]);
  assert.deepEqual((await col.all()).map((x) => x.id), ['a', 'b']);
});

test('duplicate ids keep the first row get/patch already saw', async () => {
  const { col } = await seedJunk([
    { id: 'a', title: 'live' },
    { id: 'a', title: 'shadow' },
    { id: 'b', title: 'other' },
  ]);
  assert.deepEqual((await col.all()).map((x) => x.title), ['live', 'other']);
  assert.equal((await col.get('a')).title, 'live');
});

test('get/patch/remove work with junk rows present', async () => {
  const { col } = await seedJunk([null, { id: 'a', title: 'old' }, 'junk']);
  assert.equal((await col.get('a')).title, 'old');
  assert.equal((await col.patch('a', { title: 'new' })).title, 'new');
  assert.equal(await col.remove('a'), true);
  assert.deepEqual(await col.all(), []);
  assert.equal(await col.get('missing'), null);
  assert.equal(await col.patch('missing', { title: 'x' }), null);
  assert.equal(await col.remove('missing'), false);
});

test('next write persists the cleaned document (self-healing)', async () => {
  const { col, file } = await seedJunk([null, { id: 'a', title: 'keep' }, { id: 'a', title: 'dup' }]);
  await col.insert({ id: 'b', title: 'added' });
  const onDisk = JSON.parse(await fsp.readFile(file, 'utf8'));
  assert.deepEqual(onDisk.items.map((x) => x.id), ['a', 'b']);
  assert.equal(onDisk.items[0].title, 'keep');
});

test('insert refuses a row without a string id instead of storing junk', async () => {
  const { col } = await seedJunk([]);
  await assert.rejects(col.insert(null));
  await assert.rejects(col.insert({ title: 'no id' }));
  await assert.rejects(col.insert({ id: 9 }));
  await assert.rejects(col.insert({ id: '' }));
  assert.deepEqual(await col.all(), []);
  await col.insert({ id: 'ok', title: 'fine' });
  assert.deepEqual((await col.all()).map((x) => x.id), ['ok']);
});

test('fuzz: thousands of junk rows never throw, ids stay unique strings', async () => {
  const junk = [null, undefined, 0, '', 'x', true, [], {}, { id: 1 }, { id: '' }, { id: {} }, { id: ['a'] }];
  const items = [];
  for (let i = 0; i < 3000; i += 1) {
    items.push(junk[i % junk.length]);
    if (i % 500 === 0) items.push({ id: `keep_${i}`, n: i });
    if (i % 700 === 0) items.push({ id: 'keep_0', n: -1 }); // duplicate shadow
  }
  const { col } = await seedJunk(items);
  const all = await col.all();
  assert.deepEqual(all.map((x) => x.id), ['keep_0', 'keep_500', 'keep_1000', 'keep_1500', 'keep_2000', 'keep_2500']);
  assert.equal(all[0].n, 0);
  // A mutator that pushes junk cannot persist it either.
  await col.update((rows) => { rows.push(null, { id: 5 }, { id: 'keep_new' }); });
  assert.deepEqual((await col.all()).map((x) => x.id).at(-1), 'keep_new');
});

test('a real list (chats) survives junk rows in its file', async () => {
  const file = getStore().userPath(USER, 'chats.json');
  await getStore().ensureDir(path.dirname(file));
  await fsp.writeFile(file, JSON.stringify({
    items: [
      null,
      { id: 'chat_1', title: 'Hunt', preview: '', createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T01:00:00.000Z' },
      { nope: true },
    ],
  }));
  const { listChats } = await import('../src/services/chats.js');
  const page = await listChats(USER, {});
  assert.deepEqual(page.items.map((c) => c.id), ['chat_1']);
  assert.equal(page.nextCursor, null);
  // userData accessor sees the same cleaned rows.
  assert.deepEqual((await userData(USER).chats.all()).map((c) => c.id), ['chat_1']);
});
