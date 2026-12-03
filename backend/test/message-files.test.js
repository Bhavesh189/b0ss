/**
 * Agent files in chat (file chips + the in-chat file viewer).
 *
 *  - pure helpers: which tool calls produce chips, dedupe + cap;
 *  - a real turn: files B0SS writes become attachments on its reply
 *    ({ path, name, mimeType, kind, size }, workspace-relative, no scratch);
 *  - attachments are built only from safe paths in the caller's own
 *    workspace (no "..", absolute paths, hidden files or symlinks);
 *  - GET /v1/workspace/content: 401 without a session, 404 for another
 *    user's file, 400 for traversal, `limit` reads only the first bytes,
 *    HTML never goes out as text/html.
 * No real AI: the mock LLM answers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup } from './helpers/setup.js';

const t = await setup();
const { request, auth, signup, readStream } = t;
const { filesFromToolCall, addTurnFiles, buildMessageAttachments, MAX_MESSAGE_FILES } = await import('../src/services/messageFiles.js');
const { writeFile, workspaceRoot } = await import('../src/storage/workspace.js');

let alice;
let bob;

test('setup: two users with their own files', async () => {
  alice = await signup('Alice Files');
  bob = await signup('Bob Files');
  await writeFile(alice.user.id, 'reports/alice-secret.md', '# Alice only\n\nPrivate finding.');
  await writeFile(bob.user.id, 'notes/bob.txt', 'bob notes');
});

test('filesFromToolCall: written / shared / report files only, never scratch or failures', () => {
  assert.deepEqual(filesFromToolCall('file_write', { path: 'notes/a.md' }, { path: 'notes/a.md', size: 3 }), ['notes/a.md']);
  assert.deepEqual(filesFromToolCall('file_write', { path: 'tmp/x.txt' }, { ok: true }), []);
  assert.deepEqual(filesFromToolCall('file_write', { path: '.secret' }, { ok: true }), []);
  assert.deepEqual(filesFromToolCall('file_write', { path: 'notes/a.md' }, { ok: false, error: { code: 'x' } }), []);
  assert.deepEqual(filesFromToolCall('share_file', { path: 'tmp/keep.txt' }, { ok: true }), ['tmp/keep.txt']);
  assert.deepEqual(filesFromToolCall('write_report', { title: 'XSS' }, { ok: true, markdownPath: 'reports/xss.md', pdfPath: 'reports/xss.pdf' }), ['reports/xss.md', 'reports/xss.pdf']);
  assert.deepEqual(filesFromToolCall('http_fetch', { url: 'https://x.test' }, { ok: true }), []);
});

test('addTurnFiles: no duplicates (rewrite moves to the end), capped', () => {
  assert.deepEqual(addTurnFiles(['a.md', 'b.md'], ['./a.md']), ['b.md', 'a.md']);
  const many = addTurnFiles([], Array.from({ length: MAX_MESSAGE_FILES + 5 }, (_, i) => `logs/${i}.log`));
  assert.equal(many.length, MAX_MESSAGE_FILES);
  assert.equal(many.at(-1), `logs/${MAX_MESSAGE_FILES + 4}.log`);
});

test('buildMessageAttachments: only real files inside the caller\'s workspace', async () => {
  const id = alice.user.id;
  const bobRoot = workspaceRoot(bob.user.id);
  fs.mkdirSync(bobRoot, { recursive: true });
  fs.symlinkSync(path.join(workspaceRoot(id), 'reports', 'alice-secret.md'), path.join(bobRoot, 'link-to-alice.md'));
  const out = await buildMessageAttachments(bob.user.id, [
    'notes/bob.txt',
    'reports/alice-secret.md', // not in Bob's workspace
    `../${id}/workspace/reports/alice-secret.md`,
    path.join(workspaceRoot(id), 'reports/alice-secret.md'),
    'link-to-alice.md',
    '.hidden',
    'notes/missing.md',
  ]);
  assert.deepEqual(out, [{ path: 'notes/bob.txt', name: 'bob.txt', mimeType: 'text/plain', kind: 'doc', size: 9 }]);
  for (const a of out) assert.ok(!path.isAbsolute(a.path) && !a.path.includes('..'));
});

test('a turn that writes files: the reply carries them as chips (scratch left out)', async () => {
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'Files' });
  let events;
  for (let i = 0; ; i += 1) {
    try {
      events = await readStream(`/v1/chats/${chat.body.id}/messages`, alice.token, { body: { content: 'attach file test please' } });
      break;
    } catch (err) {
      if (i >= 30 || !/409/.test(err.message)) throw err;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  const done = events.find((e) => e.type === 'done');
  assert.ok(done, JSON.stringify(events.map((e) => e.type)));
  assert.deepEqual(done.data.message.attachments, [{ path: 'notes/attach-test.md', name: 'attach-test.md', mimeType: 'text/markdown', kind: 'doc', size: 19 }]);

  // Same on reload, through the public message shape (no signed url, no server path)
  const page = await request.get(`/v1/chats/${chat.body.id}/messages`).set(auth(alice.token)).expect(200);
  const reply = page.body.items.find((m) => m.role === 'assistant');
  assert.deepEqual(reply.attachments, [{ path: 'notes/attach-test.md', name: 'attach-test.md', mimeType: 'text/markdown', kind: 'doc', size: 19 }]);
  assert.ok(!JSON.stringify(reply).includes(workspaceRoot(alice.user.id)));
});

test('GET /v1/workspace/content: own files only, safe headers, limit', async () => {
  await request.get('/v1/workspace/content').query({ path: 'notes/attach-test.md' }).expect(401);

  const own = await request.get('/v1/workspace/content').query({ path: 'notes/attach-test.md' }).set(auth(alice.token)).buffer(true).parse((res, cb) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
  assert.equal(own.status, 200);
  assert.equal(own.body.toString('utf8'), '# Notes\n\nTwo leads.');
  assert.match(own.headers['content-type'], /^text\/markdown/);
  assert.match(own.headers['content-disposition'], /^attachment/);
  assert.equal(own.headers['x-content-type-options'], 'nosniff');

  const head = await request.get('/v1/workspace/content').query({ path: 'notes/attach-test.md', limit: '7' }).set(auth(alice.token)).buffer(true).parse((res, cb) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
  assert.equal(head.body.toString('utf8'), '# Notes');

  // Bob can't reach Alice's files by any spelling
  await request.get('/v1/workspace/content').query({ path: 'reports/alice-secret.md' }).set(auth(bob.token)).expect(404);
  // A symlink out of the workspace is refused (400 from the escape check, or 404)
  const link = await request.get('/v1/workspace/content').query({ path: 'link-to-alice.md' }).set(auth(bob.token));
  assert.ok([400, 404].includes(link.status), String(link.status));
  assert.ok(!String(link.text).includes('Private finding'));
  await request.get('/v1/workspace/content').query({ path: `../${alice.user.id}/workspace/reports/alice-secret.md` }).set(auth(bob.token)).expect(400);
  await request.get('/v1/workspace/content').query({ path: path.join(workspaceRoot(alice.user.id), 'reports/alice-secret.md') }).set(auth(bob.token)).expect(400);
  await request.get('/v1/workspace/content').query({ path: '.hidden' }).set(auth(bob.token)).expect(404);

  // HTML is never served as HTML
  await writeFile(bob.user.id, 'exports/page.html', '<script>alert(1)</script>');
  const html = await request.get('/v1/workspace/content').query({ path: 'exports/page.html' }).set(auth(bob.token)).expect(200);
  assert.match(html.headers['content-type'], /^text\/plain/);
});

test('teardown', async () => {
  await t.teardown();
});
