/**
 * Non-stop cycle — junk fields in the remaining exposed rows (tasks,
 * goals, spaces, feed posts, chat title/preview) and the last raw-date
 * list sorts. Paged lists got epoch-sentinel keys and isoOrNull dates,
 * but listTasks/listGoals/listSpaces still sorted on the raw stored
 * createdAt (an object/string-junk date stringified ahead of every real
 * ISO date and pinned the row on top forever), and toTask/toGoal/
 * toSpace/toPost/toChat passed stored fields straight to the client —
 * an object title/label reached React as a child, junk progress/
 * readMinutes reached aria/bars, junk dates reached the client as-is.
 * Junk now reads as empty/zero/null/safe-default, junk dates sort last,
 * valid rows keep exact shapes and order.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-row-field-junk-2-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore, getStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));
const { listTasks, toTask } = await import('../src/services/memory.js');
const { listGoals, toGoal } = await import('../src/services/goals.js');
const { listSpaces, listFeed } = await import('../src/services/content.js');
const { toChat } = await import('../src/services/chats.js');

const USER = '0123456789abcdef01234567';
const NEW = '2026-12-19T00:00:00.000Z';
const OLD = '2026-12-17T00:00:00.000Z';
const JUNK = [{ x: 1 }, ['a'], 42, true, 'zzzz', null, undefined, NaN];

async function seed(name, items) {
  const file = getStore().userPath(USER, `${name}.json`);
  await getStore().ensureDir(path.dirname(file));
  await fsp.writeFile(file, JSON.stringify({ items }));
}

test('listTasks: junk createdAt sorts last, junk fields read safe', async () => {
  await seed('tasks', [
    { id: 'task_junk', title: { x: 1 }, status: { x: 1 }, chatId: ['c'], createdAt: { x: 1 }, updatedAt: 'zzzz' },
    { id: 'task_old', title: 'old', status: 'done', chatId: 'chat_1', createdAt: OLD, updatedAt: OLD },
    { id: 'task_new', title: 'new', status: 'open', chatId: null, createdAt: NEW, updatedAt: NEW },
  ]);
  const all = await listTasks(USER);
  assert.deepEqual(all.map((t) => t.id), ['task_new', 'task_old', 'task_junk']);
  const junk = all[2];
  assert.equal(junk.title, '');
  assert.equal(junk.status, 'open');
  assert.equal(junk.chatId, null);
  assert.equal(junk.createdAt, null);
  assert.equal(junk.updatedAt, null);
  // Exposed status and the status filter agree.
  assert.deepEqual((await listTasks(USER, { status: 'open' })).map((t) => t.id), ['task_new', 'task_junk']);
  assert.deepEqual((await listTasks(USER, { status: 'done' })).map((t) => t.id), ['task_old']);
  assert.equal(toTask({ id: 't', title: 'x'.repeat(500), status: 'blocked', createdAt: NEW, updatedAt: NEW }).title.length, 200);
});

test('listGoals: junk createdAt sorts last, junk fields read safe', async () => {
  await seed('goals', [
    { id: 'goal_junk', title: ['x'], reason: { x: 1 }, target: 9, nextStep: true, status: { x: 1 }, progress: 'lots', dueDate: 'zzzz', runAt: {}, chatId: [], outcome: { x: 1 }, createdBy: { kind: { x: 1 }, label: { x: 1 } }, lastRunAt: 'nope', runCount: -3, createdAt: { x: 1 }, updatedAt: 'zzzz', completedAt: [] },
    { id: 'goal_old', title: 'old', status: 'done', progress: 100, createdAt: OLD, updatedAt: OLD },
    { id: 'goal_new', title: 'new', status: 'open', progress: 250, createdAt: NEW, updatedAt: NEW, createdBy: { kind: 'agent', label: 'B0SS' } },
  ]);
  const { items } = await listGoals(USER);
  assert.deepEqual(items.map((g) => g.id), ['goal_new', 'goal_old', 'goal_junk']);
  const junk = items[2];
  assert.equal(junk.title, '');
  assert.equal(junk.reason, '');
  assert.equal(junk.status, 'open');
  assert.equal(junk.progress, 0);
  assert.equal(junk.dueDate, null);
  assert.equal(junk.runAt, null);
  assert.equal(junk.chatId, null);
  assert.equal(junk.createdBy.label, 'You');
  assert.equal(junk.lastRunAt, null);
  assert.equal(junk.runCount, 0);
  assert.equal(junk.createdAt, null);
  assert.equal(junk.updatedAt, null);
  assert.equal(junk.completedAt, null);
  assert.equal(items[0].progress, 100); // clamped, not 250
  assert.equal(items[0].createdBy.label, 'B0SS');
  // Legacy + unknown string statuses still pass through (existing contract).
  assert.equal(toGoal({ id: 'g', status: 'on-track' }).status, 'open');
  assert.equal(toGoal({ id: 'g', status: 'constructor' }).status, 'constructor');
});

test('listSpaces/listFeed: junk dates sort last, junk fields read safe', async () => {
  await seed('spaces', [
    { id: 'space_junk', name: { x: 1 }, description: ['d'], accent: 'expression(evil)', url: { x: 1 }, createdAt: 'zzzz' },
    { id: 'space_old', name: 'old', description: 'd', accent: '#4f8cff', url: null, createdAt: OLD },
    { id: 'space_new', name: 'new', description: '', accent: '#22c55e', url: null, createdAt: NEW },
  ]);
  const spaces = (await listSpaces(USER)).items;
  assert.deepEqual(spaces.map((s) => s.id), ['space_new', 'space_old', 'space_junk']);
  assert.equal(spaces[2].name, '');
  assert.equal(spaces[2].description, '');
  assert.ok(/^#[0-9a-f]{6}$/i.test(spaces[2].accent));
  assert.equal(spaces[2].url, null);
  assert.equal(spaces[2].createdAt, null);
  assert.equal(spaces[0].accent, '#22c55e');

  await seed('feed', [
    { id: 'post_junk', tag: { x: 1 }, title: ['t'], body: { x: 1 }, readMinutes: 'many', publishedAt: NEW },
    { id: 'post_ok', tag: 'News', title: 'ok', body: 'hello', readMinutes: 3, publishedAt: OLD },
  ]);
  const feed = (await listFeed(USER, { limit: '10' })).items;
  const junkPost = feed.find((p) => p.id === 'post_junk');
  assert.equal(typeof junkPost.tag, 'string');
  assert.equal(junkPost.title, '');
  assert.equal(junkPost.body, '');
  assert.equal(junkPost.readMinutes, 1);
  assert.equal(feed.find((p) => p.id === 'post_ok').readMinutes, 3);
});

test('toChat: junk title/preview read as capped strings', () => {
  for (const junk of JUNK) {
    const c = toChat({ id: 'c1', title: junk, preview: junk, createdAt: NEW, updatedAt: NEW });
    assert.equal(typeof c.title, 'string');
    assert.equal(typeof c.preview, 'string');
  }
  const long = toChat({ id: 'c1', title: 'x'.repeat(500), preview: 'y'.repeat(500), createdAt: NEW, updatedAt: NEW });
  assert.equal(long.title.length, 200);
  assert.equal(long.preview.length, 120);
  const ok = toChat({ id: 'c1', title: 'Hunt', preview: 'hi', createdAt: NEW, updatedAt: OLD });
  assert.deepEqual(ok, { id: 'c1', title: 'Hunt', preview: 'hi', createdAt: NEW, updatedAt: OLD });
});

test('fuzz: junk rows never throw and never expose non-string text', async () => {
  let seedN = 7;
  const rnd = () => { seedN = (seedN * 1103515245 + 12345) % 2147483648; return seedN / 2147483648; };
  const pick = () => JUNK[Math.floor(rnd() * JUNK.length)];
  for (let i = 0; i < 3000; i += 1) {
    const t = toTask({ id: 't', title: pick(), status: pick(), chatId: pick(), createdAt: pick(), updatedAt: pick() });
    assert.equal(typeof t.title, 'string');
    assert.ok(['open', 'in_progress', 'done', 'blocked'].includes(t.status));
    const g = toGoal({ id: 'g', title: pick(), reason: pick(), target: pick(), nextStep: pick(), status: pick(), progress: pick(), dueDate: pick(), runAt: pick(), chatId: pick(), outcome: pick(), createdBy: pick(), lastRunAt: pick(), runCount: pick(), createdAt: pick(), updatedAt: pick(), completedAt: pick() });
    assert.equal(typeof g.title, 'string');
    assert.equal(typeof g.createdBy.label, 'string');
    assert.ok(g.progress >= 0 && g.progress <= 100);
    assert.ok(g.runCount >= 0);
  }
});
