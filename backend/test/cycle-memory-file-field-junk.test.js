/**
 * Non-stop cycle — junk FIELDS in a valid-id row must not brick the
 * memory/file lists or agent retrieval. The previous cycle dropped
 * junk rows at storage; a legacy/imported/torn row that kept a string
 * id but carries a non-string content/name, an object updatedAt, a
 * junk embedding or a null report-language translation still reached
 * callers: listMemories/listFiles search threw on .toLowerCase(),
 * searchMemories threw inside memoryContextBlock — which the agent
 * turn calls uncaught, so one junk memory bricked every reply — and
 * an object updatedAt stringified to "[object Object]|id", sorting
 * ahead of every real date and pinning the junk row on top forever
 * (preferredName picked it too). Junk fields now read as empty, junk
 * dates page last via an epoch-sentinel cursor key, and valid rows keep
 * their exact shapes, order and cursor format.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-field-junk-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore, getStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));
const { listMemories, searchMemories, memoryContextBlock, preferredName, lessonsForTarget, huntLessonsBlock, embedLocal } =
  await import('../src/services/memory.js');
const { listFiles } = await import('../src/services/files.js');

const USER = '0123456789abcdef01234567';

async function seed(name, items) {
  const file = getStore().userPath(USER, `${name}.json`);
  await getStore().ensureDir(path.dirname(file));
  await fsp.writeFile(file, JSON.stringify({ items }));
}

const good = {
  id: 'mem_good', content: 'User prefers dark mode dashboards', source: 'chat_1',
  embedding: embedLocal('User prefers dark mode dashboards'),
  createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
};

test('listMemories search survives junk content; junk date pages last, cursor walks once', async () => {
  await seed('memory/items', [
    { id: 'mem_junkdate', content: 'older fact', updatedAt: { evil: true }, createdAt: 42 },
    good,
    { id: 'mem_junkcontent', content: { nested: 1 }, updatedAt: '2026-12-19T00:00:00.000Z' },
    { id: 'mem_numcontent', content: 12345, source: { x: 1 }, updatedAt: '2026-12-17T00:00:00.000Z' },
  ]);
  const found = await listMemories(USER, { q: 'dark mode' });
  assert.deepEqual(found.items.map((m) => m.id), ['mem_good']);

  const seen = [];
  let cursor;
  do {
    const page = await listMemories(USER, { cursor, limit: '2' });
    seen.push(...page.items.map((m) => m.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, ['mem_junkcontent', 'mem_good', 'mem_numcontent', 'mem_junkdate']);

  const all = await listMemories(USER, { limit: '10' });
  const junk = all.items.find((m) => m.id === 'mem_junkcontent');
  assert.equal(junk.content, '');
  const num = all.items.find((m) => m.id === 'mem_numcontent');
  assert.equal(num.content, '');
  assert.equal(num.source, null);
  const junkDate = all.items.find((m) => m.id === 'mem_junkdate');
  assert.equal(junkDate.updatedAt, null);
  assert.equal(junkDate.createdAt, null);
  assert.equal(all.items.find((m) => m.id === 'mem_good').content, good.content);
});

test('searchMemories/memoryContextBlock survive junk content and embedding', async () => {
  await seed('memory/items', [
    { id: 'mem_junkcontent', content: ['array'], embedding: 'not-a-vector' },
    { id: 'mem_junkemb', content: 'unrelated cooking recipe notes', embedding: Array(256).fill('x') },
    good,
  ]);
  const hits = await searchMemories(USER, 'dark mode dashboards');
  assert.ok(hits.some((m) => m.id === 'mem_good'));
  assert.ok(hits.every((m) => typeof m.content === 'string'));
  const block = await memoryContextBlock(USER, 'dark mode dashboards');
  assert.match(block, /dark mode/);
  assert.doesNotMatch(block, /\[object Object\]/);
});

test('preferredName ignores a junk-dated name row instead of pinning it on top', async () => {
  await seed('memory/items', [
    { id: 'mem_old', content: 'User wants to be called Wrongname.', updatedAt: 'zzzz-not-a-date' },
    { id: 'mem_new', content: 'User wants to be called Rightname.', updatedAt: '2026-12-19T00:00:00.000Z' },
    { id: 'mem_junk', content: 999, updatedAt: '2026-12-20T00:00:00.000Z' },
  ]);
  assert.equal(await preferredName(USER), 'Rightname');
});

test('listFiles search/category/toFile survive junk fields; junk date pages last', async () => {
  await seed('files', [
    { id: 'file_junkdate', name: 'old-report.md', kind: 'doc', mimeType: 'text/markdown', size: 10, updatedAt: ['x'] },
    { id: 'file_good', name: 'hunt-report.md', kind: 'doc', mimeType: 'text/markdown', size: 20, updatedAt: '2026-12-18T00:00:00.000Z' },
    {
      id: 'file_junk', name: { evil: 1 }, kind: 7, mimeType: null, size: 'big', category: 42,
      workspacePath: { p: 1 }, updatedAt: '2026-12-19T00:00:00.000Z',
      reportLanguage: { active: 'hi', translations: [null, 'junk', { code: 'hi', stale: true }] },
    },
  ]);
  const found = await listFiles(USER, { q: 'report' });
  assert.deepEqual(found.items.map((f) => f.id), ['file_good', 'file_junkdate']);
  const byCategory = await listFiles(USER, { category: 'report' });
  assert.ok(byCategory.items.some((f) => f.id === 'file_good'));

  const all = await listFiles(USER, { limit: '10' });
  assert.deepEqual(all.items.map((f) => f.id), ['file_junk', 'file_good', 'file_junkdate']);
  const junk = all.items[0];
  assert.equal(junk.name, '');
  assert.equal(junk.size, 0);
  assert.equal(typeof junk.category, 'string');
  assert.equal(junk.reportLanguage.active, 'hi');
  assert.equal(junk.reportLanguage.stale, true);
  assert.equal(all.items[2].updatedAt, null);
});

test('lessons: junk outcome/technique cannot NaN-sort or reach the prompt', async () => {
  await seed('hunt-lessons', [
    { id: 'les_junk', targetType: 'web-app', technique: { evil: 1 }, outcome: 'worked', createdAt: '2026-12-19T00:00:00.000Z' },
    { id: 'les_badoutcome', targetType: 'web-app', technique: 'try graphql batching', outcome: { x: 1 }, createdAt: '2026-12-19T01:00:00.000Z' },
    { id: 'les_worked', targetType: 'web-app', technique: 'check idor on export', outcome: 'worked', createdAt: '2026-12-18T00:00:00.000Z' },
  ]);
  const lessons = await lessonsForTarget(USER, 'web-app');
  assert.deepEqual(lessons.map((l) => l.id), ['les_worked', 'les_badoutcome']);
  const block = await huntLessonsBlock(USER, { assets: [{ assetType: 'web' }] });
  assert.match(block, /check idor/);
  assert.doesNotMatch(block, /\[object Object\]/);
});

test('fuzz: thousands of junk-field rows never throw in list/search', async () => {
  const junk = [null, 0, '', true, [], {}, ['x'], { nested: [] }];
  const memories = [];
  const files = [];
  for (let i = 0; i < 1500; i += 1) {
    memories.push({ id: `mem_${i}`, content: junk[i % junk.length], updatedAt: junk[(i + 3) % junk.length], embedding: junk[(i + 5) % junk.length] });
    files.push({ id: `file_${i}`, name: junk[i % junk.length], category: junk[(i + 1) % junk.length], updatedAt: junk[(i + 2) % junk.length], reportLanguage: junk[(i + 4) % junk.length] });
  }
  memories.push(good);
  await seed('memory/items', memories);
  await seed('files', files);
  const page = await listMemories(USER, { q: 'dark', limit: '5' });
  assert.deepEqual(page.items.map((m) => m.id), ['mem_good']);
  await searchMemories(USER, 'dark mode');
  const filePage = await listFiles(USER, { q: 'report', limit: '5' });
  assert.ok(Array.isArray(filePage.items));
  const walked = await listFiles(USER, { limit: '100' });
  assert.equal(new Set(walked.items.map((f) => f.id)).size, walked.items.length);
});
