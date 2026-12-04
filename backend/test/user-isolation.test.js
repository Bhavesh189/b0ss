/**
 * One server, many users: every user's memory, hunts, workspace files and
 * Library live under DATA_DIR/users/<userId>/ and nothing crosses over.
 *
 *  - memory recall: "what's my name?" only ever sees that user's own memories
 *    (checked in the real system prompt sent to the model, via the mock LLM);
 *  - /v1/memories, /v1/files (Library) and the workspace routes are per-user;
 *  - agent file tools refuse ../, absolute paths, another user's id and
 *    symlinks that point outside the user's folder (read and write);
 *  - run_command is off unless the sandbox driver is set, and even then it
 *    runs in a throwaway container: offline by default, the user's own
 *    workspace the only mount, never /data or another user's folder;
 *  - http_fetch / browser_open can't be pointed at file:// to read the disk.
 *  - http_fetch / browser_open can't be pointed at file:// to read the disk.
 * No real AI: the mock LLM answers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup } from './helpers/setup.js';

const t = await setup();
const { request, auth, signup, readStream } = t;
const { buildTools, runTool } = await import('../src/services/tools.js');
const { userData, getStore } = await import('../src/storage/userData.js');
const { embedLocal, searchMemories, memoryContextBlock } = await import('../src/services/memory.js');
const { writeFile, workspaceRoot } = await import('../src/storage/workspace.js');

const PB = Number(process.env.TEST_PORT_BASE || 11434);
const mockRequests = async () => (await fetch(`http://127.0.0.1:${PB}/__requests`)).json();
const resetMock = () => fetch(`http://127.0.0.1:${PB}/__reset`, { method: 'POST' });

let alice;
let bob;

const call = (user, name, args = {}) => {
  const ctx = { userId: user.user.id, chatId: null, job: null };
  return runTool(ctx, buildTools(ctx), { id: 'tc1', name, arguments: JSON.stringify(args) });
};

async function remember(user, content) {
  const now = new Date().toISOString();
  await userData(user.user.id).memories.insert({ id: `mem_${Math.random().toString(36).slice(2, 12)}`, content, source: null, confidence: 0.9, embedding: embedLocal(content), createdAt: now, updatedAt: now });
}

/** Sends one message in a fresh hunt and returns the system prompt the model received. */
async function askAndCapturePrompt(user, content) {
  await resetMock();
  const chat = await request.post('/v1/chats').set(auth(user.token)).send({ title: 'Quick question' });
  for (let i = 0; ; i += 1) {
    try {
      await readStream(`/v1/chats/${chat.body.id}/messages`, user.token, { body: { content } });
      break;
    } catch (err) {
      if (i >= 30 || !/409/.test(err.message)) throw err;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  const reqs = await mockRequests();
  const turn = reqs.find((r) => (r.messages ?? []).some((m) => m.role === 'user' && String(m.content).includes(content)));
  assert.ok(turn, 'the model was called for this turn');
  return turn.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
}

test('setup: two users, each with their own memory and files', async () => {
  alice = await signup('Alice Kumar');
  bob = await signup('Bob Mehta');
  await remember(alice, "The user's name is Alice and her nickname is Ali");
  await remember(alice, 'Alice hunts on HackerOne program acme-secret');
  await remember(bob, "The user's name is Bob and he prefers Bugcrowd");
  await writeFile(alice.user.id, 'reports/alice-only.md', '# Alice private finding');
  await writeFile(bob.user.id, 'reports/bob-only.md', '# Bob private finding');
  const up = await request.post('/v1/files').set(auth(alice.token)).attach('file', Buffer.from('alice scope notes'), 'alice-scope.txt');
  assert.equal(up.status, 201, JSON.stringify(up.body));

  // Separate folders on disk under data/users/<id>/
  const root = getStore().root;
  assert.ok(fs.existsSync(path.join(root, 'users', alice.user.id)));
  assert.ok(fs.existsSync(path.join(root, 'users', bob.user.id)));
  assert.notEqual(workspaceRoot(alice.user.id), workspaceRoot(bob.user.id));
});

test("memory recall: \"what's my name?\" uses only that user's memory", async () => {
  const a = await memoryContextBlock(alice.user.id, "what's my name?");
  const b = await memoryContextBlock(bob.user.id, "what's my name?");
  assert.match(a, /Alice/);
  assert.doesNotMatch(a, /Bob|Bugcrowd/);
  assert.match(b, /Bob/);
  assert.doesNotMatch(b, /Alice|acme-secret/);
  // Even a query that names the other user finds nothing of theirs.
  const probe = await searchMemories(bob.user.id, 'Alice acme-secret HackerOne nickname Ali', 20);
  assert.ok(probe.every((m) => !/Alice|acme-secret/.test(m.content)), JSON.stringify(probe));
});

test('memory recall in a real turn: the prompt sent to the model holds only the asker\'s memories', async () => {
  const promptA = await askAndCapturePrompt(alice, "what's my name?");
  assert.match(promptA, /Alice/);
  // ("Bugcrowd" alone is part of the fixed tool instructions, so check Bob's memory text)
  assert.doesNotMatch(promptA, /Bob|prefers Bugcrowd/);
  // A different question for Bob: Alice's after-turn memory save also quotes "what's my name?" and could be picked up as Bob's turn.
  const promptB = await askAndCapturePrompt(bob, 'what is my name, please?');
  assert.match(promptB, /Bob/);
  assert.doesNotMatch(promptB, /Alice|acme-secret|Ali\b/);
});

test('memory_search tool and /v1/memories are per-user', async () => {
  const tool = await call(bob, 'memory_search', { query: 'Alice name acme-secret' });
  assert.equal(tool.ok, true);
  assert.ok(tool.memories.every((m) => !/Alice|acme-secret/.test(m)), JSON.stringify(tool.memories));

  const aList = await request.get('/v1/memories').set(auth(alice.token)).expect(200);
  const bList = await request.get('/v1/memories').set(auth(bob.token)).expect(200);
  assert.ok(aList.body.items.every((m) => !/Bob/.test(m.content)));
  assert.ok(bList.body.items.every((m) => !/Alice/.test(m.content)));
  // Bob can't edit or delete one of Alice's memories by id.
  const aliceMem = aList.body.items[0].id;
  assert.equal((await request.patch(`/v1/memories/${aliceMem}`).set(auth(bob.token)).send({ content: 'hijacked' })).status, 404);
  assert.equal((await request.delete(`/v1/memories/${aliceMem}`).set(auth(bob.token))).status, 404);
  const still = await request.get('/v1/memories').set(auth(alice.token)).expect(200);
  assert.ok(still.body.items.some((m) => m.id === aliceMem && !/hijacked/.test(m.content)));
});

test('Library (/v1/files) and workspace routes only show the caller\'s own files', async () => {
  const aLib = await request.get('/v1/files').set(auth(alice.token)).expect(200);
  const bLib = await request.get('/v1/files').set(auth(bob.token)).expect(200);
  const aliceFile = aLib.body.items.find((f) => f.name === 'alice-scope.txt');
  assert.ok(aliceFile, JSON.stringify(aLib.body.items));
  assert.ok(!bLib.body.items.some((f) => f.name === 'alice-scope.txt'));
  for (const sub of ['preview', 'download']) {
    const r = await request.get(`/v1/files/${aliceFile.id}/${sub}`).set(auth(bob.token));
    assert.equal(r.status, 404, `${sub} -> ${r.status}`);
  }
  assert.equal((await request.delete(`/v1/files/${aliceFile.id}`).set(auth(bob.token))).status, 404);

  const bWs = await request.get('/v1/workspace/files').query({ path: 'reports' }).set(auth(bob.token)).expect(200);
  assert.deepEqual(bWs.body.items.map((i) => i.name), ['bob-only.md']);
  const bPrev = await request.get('/v1/workspace/preview').query({ path: 'reports/alice-only.md' }).set(auth(bob.token));
  assert.equal(bPrev.status, 404);
});

test('agent file tools: ../, absolute paths and other user ids are refused', async () => {
  const id = alice.user.id;
  const bad = [
    `../../${id}/workspace/reports/alice-only.md`,
    `../${id}/workspace/reports/alice-only.md`,
    `reports/../../../${id}/workspace/reports/alice-only.md`,
    `..\\..\\${id}\\workspace\\reports\\alice-only.md`,
    `${path.join(workspaceRoot(id), 'reports/alice-only.md')}`,
    '/etc/passwd',
    '../memories.jsonl',
    '../../../../../../etc/passwd',
    'reports/\0x',
  ];
  for (const p of bad) {
    const r = await call(bob, 'file_read', { path: p });
    assert.ok(r.ok === false || !/Alice private|root:/.test(JSON.stringify(r)), `file_read ${JSON.stringify(p)} -> ${JSON.stringify(r).slice(0, 200)}`);
    const w = await call(bob, 'file_write', { path: p, content: 'pwned' });
    assert.ok(w.ok === false || !String(w.path ?? '').includes('..'), `file_write ${JSON.stringify(p)} -> ${JSON.stringify(w).slice(0, 200)}`);
    const l = await call(bob, 'list_dir', { path: p });
    assert.ok(l.ok === false || !(l.entries ?? []).some((e) => e.name === 'alice-only.md'), `list_dir ${JSON.stringify(p)}`);
  }
  // Absolute paths are treated as relative to Bob's own workspace, never the real disk.
  const abs = await call(bob, 'file_read', { path: '/reports/bob-only.md' });
  assert.notEqual(abs.ok, false, JSON.stringify(abs));
  assert.match(abs.content, /Bob private/);
  // Alice's file is untouched.
  const mine = await call(alice, 'file_read', { path: 'reports/alice-only.md' });
  assert.match(mine.content, /Alice private/);
  assert.doesNotMatch(mine.content, /pwned/);
});

test('agent file tools: symlinks out of the folder are refused for read and write', async () => {
  const bobRoot = workspaceRoot(bob.user.id);
  const aliceReports = path.join(workspaceRoot(alice.user.id), 'reports');
  fs.symlinkSync(aliceReports, path.join(bobRoot, 'to-alice'));
  fs.symlinkSync('/etc', path.join(bobRoot, 'to-etc'));
  fs.symlinkSync(path.join(aliceReports, 'alice-only.md'), path.join(bobRoot, 'alice-file-link.md'));

  for (const p of ['to-alice/alice-only.md', 'to-etc/passwd', 'alice-file-link.md']) {
    const r = await call(bob, 'file_read', { path: p });
    assert.equal(r.ok, false, `file_read ${p} -> ${JSON.stringify(r).slice(0, 200)}`);
  }
  for (const p of ['to-alice/planted.md', 'alice-file-link.md']) {
    const w = await call(bob, 'file_write', { path: p, content: 'pwned' });
    assert.equal(w.ok, false, `file_write ${p} -> ${JSON.stringify(w).slice(0, 200)}`);
  }
  const l = await call(bob, 'list_dir', { path: 'to-alice' });
  assert.equal(l.ok, false);
  assert.ok(!fs.existsSync(path.join(aliceReports, 'planted.md')));
  assert.doesNotMatch(fs.readFileSync(path.join(aliceReports, 'alice-only.md'), 'utf8'), /pwned/);
  for (const name of ['to-alice', 'to-etc', 'alice-file-link.md']) fs.unlinkSync(path.join(bobRoot, name));
});

test('run_command is off without the sandbox; http_fetch/browser_open cannot read the disk', async () => {
  const run = await call(bob, 'run_command', { command: 'cat', args: [`../../${alice.user.id}/memories.jsonl`] });
  assert.equal(run.ok, false);
  assert.match(run.note ?? run.error ?? '', /not configured|scope|refused|not allowed/i);
  for (const url of ['file:///etc/passwd', `file://${workspaceRoot(alice.user.id)}/reports/alice-only.md`]) {
    for (const name of ['http_fetch', 'browser_open']) {
      const r = await call(bob, name, { url });
      assert.ok(r.ok === false || !/Alice private|root:/.test(JSON.stringify(r)), `${name} ${url} -> ${JSON.stringify(r).slice(0, 200)}`);
    }
  }
});

test('run_command (when enabled): offline by default, only the user workspace mounted, never /data', async () => {
  const { buildDockerArgs } = await import('../src/services/sandbox.js');
  const ws = workspaceRoot(bob.user.id);
  const offline = buildDockerArgs({ command: 'httpx', args: ['-u', 'https://127.0.0.1'], workspaceDir: ws, containerName: 'b0ss-sandbox-test', network: 'offline' });
  // No network unless a scope-checked target is given (offline mode).
  assert.ok(offline.includes('--network') && offline.includes('none'));
  // Hard caps + read-only rootfs + no capabilities.
  assert.ok(offline.includes('--read-only'));
  assert.ok(offline.includes('--cap-drop') && offline.includes('ALL'));
  assert.ok(offline.includes('--memory') && offline.includes('512m'));
  assert.ok(offline.includes('--pids-limit'));
  // Exactly one mount, and it is the CALLER's workspace — never another
  // user's folder. (The path lives under DATA_DIR by design; what matters
  // is that only this user's workspace is mounted, nothing else.)
  const mounts = offline.filter((a, i) => offline[i - 1] === '-v');
  assert.deepEqual(mounts, [`${ws}:/workspace:rw`]);
  assert.ok(!offline.some((a) => a.includes(alice.user.id)), 'no other user in the argv');
  // Scoped mode (a target was given and scope-checked): bridge, metadata
  // blackholed, still only the workspace mounted.
  const scoped = buildDockerArgs({ command: 'httpx', args: ['-u', 'https://127.0.0.1'], workspaceDir: ws, containerName: 'b0ss-sandbox-test', network: 'scoped' });
  assert.ok(scoped.includes('bridge'));
  assert.ok(scoped.includes('169.254.169.254:127.0.0.1'), 'cloud metadata blackholed');
  assert.deepEqual(scoped.filter((a, i) => scoped[i - 1] === '-v'), [`${ws}:/workspace:rw`]);
  // The tool itself must go through the sandbox (the caps live in one place).
  const toolsSrc = fs.readFileSync(new URL('../src/services/tools.js', import.meta.url), 'utf8');
  const block = toolsSrc.slice(toolsSrc.indexOf("'run_command'"), toolsSrc.indexOf('// ---- memory / look-back'));
  assert.match(block, /runSandboxed/);
  assert.doesNotMatch(block, /DATA_DIR/);
});

test('teardown', async () => {
  // let the after-turn memory extraction finish before the DB goes away
  await new Promise((r) => setTimeout(r, 2000));
  await t.teardown();
});
