/**
 * File-based agent memory (gap 3).
 * Filesystem-level only: no LLM, no Mongo, no HTTP. The store is pointed
 * at a temp dir so nothing touches real user data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-agent-memory-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const {
  agentHomeDir,
  targetSlug,
  skillSlug,
  appendMemory,
  appendDailyNote,
  upsertTargetNote,
  upsertSkill,
  readAgentMemory,
  agentMemoryBlock,
  postHuntPersist,
  listAgentFiles,
  readTargetNote,
  MAX_MEMORY_BYTES,
  READ_BLOCK_MAX_CHARS,
} = await import('../src/services/agentMemory.js');
const { listWorkspace, workspaceDownloadUrl, previewWorkspaceText } = await import('../src/services/workspaceBrowser.js');

// FsStore requires a 24-hex user id.
const USER = '0123456789abcdef01234567';
const TARGET = 'https://api.example.com';

test('agent home lives inside the workspace (visible in Library All files)', async () => {
  const home = agentHomeDir(USER);
  assert.ok(home.endsWith(path.join('workspace', 'agent')));
  await appendMemory(USER, 'api.example.com rate-limits after 20 requests');
  await upsertTargetNote(USER, TARGET, 'Recon: login form posts to /auth/login');
  const listing = await listWorkspace(USER, { path: 'agent' });
  assert.deepEqual(
    listing.items.map((i) => i.name).sort(),
    ['MEMORY.md', 'targets'],
  );
  const targets = await listWorkspace(USER, { path: 'agent/targets' });
  assert.equal(targets.items[0].name, 'https-api-example-com.md');
  assert.equal(targets.items[0].kind, 'doc');
  assert.equal(targets.items[0].previewable, true);
  // .md files download + preview through the existing workspace routes.
  const dl = await workspaceDownloadUrl(USER, 'agent/targets/https-api-example-com.md');
  assert.ok(dl.url.includes('/workspace-files/'));
  const preview = await previewWorkspaceText(USER, 'agent/targets/https-api-example-com.md');
  assert.match(preview.text, /login form/);
  const files = await listAgentFiles(USER);
  assert.ok(files.includes('agent/MEMORY.md'));
  assert.ok(files.includes('agent/targets/https-api-example-com.md'));
});

test('MEMORY.md round-trip: append, read back, no duplicates', async () => {
  await appendMemory(USER, 'prefers IDOR checks before auth bypass', { date: '2026-12-07' });
  await appendMemory(USER, 'prefers IDOR checks before auth bypass', { date: '2026-12-07' });
  const mem = await readAgentMemory(USER, {});
  assert.match(mem.memory, /prefers IDOR checks before auth bypass/);
  assert.equal(mem.memory.match(/prefers IDOR checks/g).length, 1);
});

test('daily notes: date handling and read-back', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  await appendDailyNote(USER, 'started recon on api.example.com', { date: yesterday });
  await appendDailyNote(USER, 'found /admin returns 403', { date: today });
  const mem = await readAgentMemory(USER, {});
  assert.match(mem.todayNote, /found \/admin returns 403/);
  assert.doesNotMatch(mem.todayNote, /started recon/);
});

test('target notes: write/read round-trip per target', async () => {
  await upsertTargetNote(USER, TARGET, 'Endpoints tried: /api/users, /api/orders');
  await upsertTargetNote(USER, 'example.org', 'Different target entirely');
  const note = await readTargetNote(USER, TARGET);
  assert.match(note, /\/api\/users/);
  assert.doesNotMatch(note, /Different target/);
  const mem = await readAgentMemory(USER, { target: TARGET });
  assert.match(mem.targetNote, /\/api\/users/);
  assert.equal(mem.target, 'https-api-example-com');
});

test('skills: write/read round-trip', async () => {
  await upsertSkill(USER, 'IDOR probing', '1. Find an id param\n2. Swap it for another user id\n3. Compare responses');
  const mem = await readAgentMemory(USER, {});
  assert.equal(mem.skills.length, 1);
  assert.equal(mem.skills[0].name, 'idor-probing');
  assert.match(mem.skills[0].text, /Swap it for another user id/);
});

test('target slug refuses path traversal', () => {
  assert.equal(targetSlug('../../etc/passwd'), 'etc-passwd');
  assert.equal(targetSlug('/absolute/path'), 'absolute-path');
  assert.equal(targetSlug('https://example.com/a?b=c&d=e'), 'https-example-com-a-b-c-d-e');
  assert.throws(() => targetSlug(''), /empty/);
  assert.throws(() => targetSlug('...'), /empty/);
  assert.throws(() => skillSlug('///'), /empty/);
});

test('target slug keeps distinct targets distinct', () => {
  assert.notEqual(targetSlug('api.example.com'), targetSlug('www.example.com'));
  assert.notEqual(targetSlug('example.com'), targetSlug('example.org'));
});

test('MEMORY.md size cap trims oldest entries', async () => {
  const user = '0123456789abcdef01234568';
  for (let i = 0; i < 400; i += 1) {
    await appendMemory(user, `lesson number ${i} — ${'x'.repeat(120)}`, { date: '2026-12-07' });
  }
  const mem = await readAgentMemory(user, {});
  assert.ok(Buffer.byteLength(mem.memory, 'utf8') <= MAX_MEMORY_BYTES);
  assert.doesNotMatch(mem.memory, /lesson number 0 /);
  assert.match(mem.memory, /lesson number 399/);
});

test('read block stays under its cap', async () => {
  const user = '0123456789abcdef01234569';
  for (let i = 0; i < 60; i += 1) await appendMemory(user, `memory ${i} — ${'y'.repeat(150)}`, { date: '2026-12-07' });
  await upsertTargetNote(user, TARGET, `target notes — ${'z'.repeat(3000)}`);
  await upsertSkill(user, 'big skill', 's'.repeat(5000));
  const block = await agentMemoryBlock(user, TARGET);
  assert.ok(block.length <= READ_BLOCK_MAX_CHARS, `block was ${block.length} chars`);
  assert.match(block, /memory 59/);
});

test('empty memory yields an empty block (zero tokens for a fresh user)', async () => {
  const block = await agentMemoryBlock('0123456789abcdef0123456a', TARGET);
  assert.equal(block, '');
});

test('postHuntPersist appends to MEMORY.md + daily note + target note', async () => {
  const user = '0123456789abcdef0123456b';
  const out = await postHuntPersist(user, {
    target: TARGET,
    outcome: 'completed — scope exhausted',
    findings: ['P3 IDOR on /api/orders/123'],
    lessons: ['always check /api/orders after login'],
  });
  assert.equal(out.memoryAppended, 3);
  assert.equal(out.noteAppended, 3);
  assert.equal(out.targetUpdated, true);
  const mem = await readAgentMemory(user, { target: TARGET });
  assert.match(mem.memory, /P3 IDOR on \/api\/orders\/123/);
  assert.match(mem.todayNote, /always check \/api\/orders after login/);
  assert.match(mem.targetNote, /Outcome: completed/);
});

test('postHuntPersist does not duplicate on a second identical call', async () => {
  const user = '0123456789abcdef0123456c';
  const summary = { target: TARGET, outcome: 'completed', findings: ['P3 IDOR'], lessons: ['check orders'] };
  await postHuntPersist(user, summary);
  const second = await postHuntPersist(user, summary);
  assert.equal(second.memoryAppended, 0);
  assert.equal(second.noteAppended, 0);
  const mem = await readAgentMemory(user, { target: TARGET });
  assert.equal(mem.memory.match(/P3 IDOR/g).length, 1);
});

test('postHuntPersist without a target still saves memory + note', async () => {
  const user = '0123456789abcdef0123456d';
  const out = await postHuntPersist(user, { outcome: 'budget ended', lessons: ['stop early on 403s'] });
  assert.equal(out.memoryAppended, 2);
  assert.equal(out.targetUpdated, false);
});

test('appendMemory rejects empty text', async () => {
  assert.equal(await appendMemory(USER, '   '), false);
  assert.equal(await appendDailyNote(USER, ''), false);
  assert.equal(await upsertTargetNote(USER, TARGET, '  \n '), false);
  assert.equal(await upsertSkill(USER, 'x', ''), false);
});

test('teardown removes temp dir', () => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  assert.ok(!fs.existsSync(tmpDir));
});
