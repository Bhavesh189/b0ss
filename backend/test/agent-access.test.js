/**
 * "The agent has access to everything of that user, nothing predefined":
 *  - look-back tools over hunts, Library, workspace, Armory, Feed and settings
 *    answer from the user's live data;
 *  - device voices: the browser reports its voices, the agent lists them and
 *    saves a pick with set_voice (validated: only voices the device has);
 *  - Library -> All files: the workspace tree over HTTP, with traversal,
 *    hidden-file, symlink and signature checks;
 *  - strict isolation: Bob's agent / session never reaches Alice's data.
 * Real tool handlers and routes; no LLM involved.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { buildTools, runTool } = await import('../src/services/tools.js');
const { addMessage } = await import('../src/services/chats.js');
const { writeFile, workspaceRoot } = await import('../src/storage/workspace.js');
const { request, auth, signup } = t;

let alice;
let bob;
let aliceHunt;
const DEVICE_A = 'a'.repeat(32);
const DEVICE_B = 'b'.repeat(32);

const call = (user, chatId, name, args = {}) => {
  const ctx = { userId: user.user.id, chatId, job: null };
  return runTool(ctx, buildTools(ctx), { id: 'tc1', name, arguments: JSON.stringify(args) });
};

test('setup: Alice has a hunt, workspace files and a Library upload', async () => {
  alice = await signup('Alice');
  bob = await signup('Bob');
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'Recon of acme' });
  aliceHunt = chat.body.id;
  await addMessage(alice.user.id, aliceHunt, { role: 'user', content: 'look at acme staging' });
  await addMessage(alice.user.id, aliceHunt, { role: 'assistant', content: 'Found a debug endpoint on staging.acme.test' });
  await writeFile(alice.user.id, 'reports/acme-debug.md', '# Debug endpoint\nDetails');
  await writeFile(alice.user.id, 'downloads/js/app.js', 'console.log(1)');
  await writeFile(alice.user.id, '.internal-state.json', '{"x":1}');
  const up = await request.post('/v1/files').set(auth(alice.token)).attach('file', Buffer.from('scope notes'), 'scope.txt');
  assert.equal(up.status, 201, JSON.stringify(up.body));
});

// ---- look-back tools ----------------------------------------------------

test('list_hunts + read_hunt read Alice\'s own past hunt', async () => {
  const hunts = await call(alice, null, 'list_hunts', {});
  assert.equal(hunts.ok, true);
  assert.ok(hunts.hunts.some((h) => h.id === aliceHunt && h.title === 'Recon of acme'), JSON.stringify(hunts));
  const read = await call(alice, null, 'read_hunt', { chatId: aliceHunt });
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.ok(read.messages.some((m) => /debug endpoint/.test(m.content)));
});

test('list_library and list_dir show her files; hidden bookkeeping stays hidden', async () => {
  const lib = await call(alice, null, 'list_library', {});
  assert.equal(lib.ok, true);
  assert.ok(lib.files.some((f) => f.name === 'scope.txt'), JSON.stringify(lib));
  const root = await call(alice, null, 'list_dir', {});
  assert.equal(root.ok, true, JSON.stringify(root));
  const names = root.entries.map((e) => e.name);
  assert.ok(names.includes('reports') && names.includes('downloads') && names.includes('files'), names.join(','));
  assert.ok(!names.some((n) => n.startsWith('.')), 'dotfiles are not listed');
  const nested = await call(alice, null, 'list_dir', { path: 'downloads/js' });
  assert.deepEqual(nested.entries.map((e) => e.name), ['app.js']);
  const upl = await call(alice, null, 'list_dir', { path: 'files' });
  assert.ok(upl.entries.some((e) => e.libraryName === 'scope.txt'), 'uploads carry their Library name');
});

test('armory_status lists platforms without any token material', async () => {
  const out = await call(alice, null, 'armory_status', {});
  assert.equal(out.ok, true);
  assert.ok(out.platforms.length >= 1);
  assert.ok(out.platforms.every((p) => p.status === 'disconnected'));
  assert.doesNotMatch(JSON.stringify(out), /maskedKey|token"|apiKey/i);
});

test('list_feed and get_my_settings answer from live data', async () => {
  const feed = await call(alice, null, 'list_feed', {});
  assert.equal(feed.ok, true, JSON.stringify(feed));
  assert.ok(Array.isArray(feed.posts) && Array.isArray(feed.myDisclosed) && typeof feed.awaitingDisclosure === 'number');
  await request.patch('/v1/settings').set(auth(alice.token)).send({ colorTheme: 'blue', replyLanguage: 'hinglish' }).expect(200);
  const s = await call(alice, null, 'get_my_settings', {});
  assert.equal(s.ok, true);
  assert.equal(s.settings.colorTheme, 'blue');
  assert.equal(s.settings.replyLanguage, 'hinglish');
});

// ---- device voices -------------------------------------------------------

test('device voices: reported list -> list_device_voices -> set_voice', async () => {
  const voices = [
    { name: 'Microsoft Mark - English (United States)', lang: 'en-US', voiceURI: 'Microsoft Mark - English (United States)', localService: true },
    { name: 'Microsoft Madhur Online (Natural) - Hindi (India)', lang: 'hi-IN', voiceURI: 'Microsoft Madhur Online (Natural) - Hindi (India)', localService: false },
    { name: 'Google UK English Male', lang: 'en-GB', voiceURI: 'Google UK English Male' },
  ];
  const put = await request.put('/v1/voice/device-voices').set(auth(alice.token)).send({ deviceId: DEVICE_A, label: 'Chrome on Windows', voices });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal(put.body.count, 3);

  const list = await call(alice, null, 'list_device_voices', {});
  assert.equal(list.ok, true);
  assert.equal(list.devices[0].device, 'Chrome on Windows');
  assert.equal(list.devices[0].voices.length, 3);
  const hindi = await call(alice, null, 'list_device_voices', { lang: 'hi' });
  assert.deepEqual(hindi.devices[0].voices.map((v) => v.name), ['Microsoft Madhur Online (Natural) - Hindi (India)']);

  const ambiguous = await call(alice, null, 'set_voice', { voice: 'Microsoft' });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.candidates.length, 2);
  const missing = await call(alice, null, 'set_voice', { voice: 'Siri Voice 4' });
  assert.equal(missing.ok, false);

  const set = await call(alice, null, 'set_voice', { voice: 'madhur' });
  assert.equal(set.ok, true, JSON.stringify(set));
  const settings = await request.get('/v1/settings').set(auth(alice.token)).expect(200);
  assert.equal(settings.body.voiceId, 'device:Microsoft Madhur Online (Natural) - Hindi (India)');
  const mine = await call(alice, null, 'get_my_settings', {});
  assert.equal(mine.settings.voice.name, 'Microsoft Madhur Online (Natural) - Hindi (India)');
});

test('device voices: capped at 60 and validated', async () => {
  const many = Array.from({ length: 61 }, (_, i) => ({ name: `Voice ${i}`, lang: 'en-US' }));
  const tooMany = await request.put('/v1/voice/device-voices').set(auth(alice.token)).send({ deviceId: DEVICE_B, voices: many });
  assert.equal(tooMany.status, 400);
  const badId = await request.put('/v1/voice/device-voices').set(auth(alice.token)).send({ deviceId: '../x', voices: [] });
  assert.equal(badId.status, 400);
});

// ---- isolation -----------------------------------------------------------

test("isolation: Bob's agent cannot read Alice's hunts, files, voices or settings", async () => {
  const read = await call(bob, null, 'read_hunt', { chatId: aliceHunt });
  assert.equal(read.ok, false);
  const hunts = await call(bob, null, 'list_hunts', {});
  assert.ok(!hunts.hunts.some((h) => h.id === aliceHunt));
  const lib = await call(bob, null, 'list_library', {});
  assert.equal(lib.files.length, 0);
  const dir = await call(bob, null, 'list_dir', {});
  assert.equal(dir.entries.length, 0);
  const voices = await call(bob, null, 'list_device_voices', {});
  assert.equal(voices.devices.length, 0);
  // Bob can't pick one of Alice's device voices either.
  const set = await call(bob, null, 'set_voice', { voice: 'Microsoft Mark - English (United States)' });
  assert.equal(set.ok, false);
  const s = await call(bob, null, 'get_my_settings', {});
  assert.notEqual(s.settings.colorTheme, 'blue');
  // A model-supplied path can't climb into another user's folder.
  const climb = await call(bob, null, 'list_dir', { path: `../../${alice.user.id}/workspace` });
  assert.equal(climb.ok, false);
  const climbRead = await call(bob, null, 'file_read', { path: `../../${alice.user.id}/workspace/reports/acme-debug.md` });
  assert.equal(climbRead.ok, false);
});

// ---- Library -> All files over HTTP -------------------------------------

test('All files: lists folders first with breadcrumbs, sizes and dates', async () => {
  const root = await request.get('/v1/workspace/files').set(auth(alice.token)).expect(200);
  assert.deepEqual(root.body.breadcrumbs, [{ name: 'workspace', path: '' }]);
  assert.ok(root.body.items.every((i) => !i.name.startsWith('.')));
  const nested = await request.get('/v1/workspace/files').query({ path: 'reports' }).set(auth(alice.token)).expect(200);
  assert.deepEqual(nested.body.breadcrumbs.map((b) => b.path), ['', 'reports']);
  const file = nested.body.items[0];
  assert.equal(file.name, 'acme-debug.md');
  assert.equal(file.type, 'file');
  assert.ok(file.size > 0 && file.updatedAt);
});

test('All files: pagination', async () => {
  for (let i = 0; i < 5; i += 1) await writeFile(alice.user.id, `logs/run-${i}.log`, `line ${i}`);
  const first = await request.get('/v1/workspace/files').query({ path: 'logs', limit: '2' }).set(auth(alice.token)).expect(200);
  assert.equal(first.body.items.length, 2);
  assert.equal(first.body.total, 5);
  const second = await request.get('/v1/workspace/files').query({ path: 'logs', limit: '2', cursor: first.body.nextCursor }).set(auth(alice.token)).expect(200);
  assert.notEqual(second.body.items[0].name, first.body.items[0].name);
});

test('All files: traversal, absolute and hidden paths are refused', async () => {
  for (const bad of ['..', '../', 'reports/../../..', `../../${bob.user.id}`, '/etc', 'C:/Windows', '~/x', '.internal-state.json', 'a/\0b']) {
    const list = await request.get('/v1/workspace/files').query({ path: bad }).set(auth(alice.token));
    assert.ok([400, 404].includes(list.status), `list ${JSON.stringify(bad)} -> ${list.status}`);
    const dl = await request.get('/v1/workspace/download').query({ path: bad }).set(auth(alice.token));
    assert.ok([400, 404].includes(dl.status), `download ${JSON.stringify(bad)} -> ${dl.status}`);
  }
});

test('All files: symlinks are never listed or followed', async () => {
  const root = workspaceRoot(alice.user.id);
  fs.symlinkSync('/etc', path.join(root, 'escape'));
  fs.symlinkSync(path.join(root, 'reports'), path.join(root, 'inner-link'));
  const list = await request.get('/v1/workspace/files').set(auth(alice.token)).expect(200);
  const names = list.body.items.map((i) => i.name);
  assert.ok(!names.includes('escape') && !names.includes('inner-link'), names.join(','));
  for (const p of ['escape', 'escape/passwd', 'inner-link/acme-debug.md']) {
    const r1 = await request.get('/v1/workspace/files').query({ path: p }).set(auth(alice.token));
    assert.ok([400, 404].includes(r1.status), `${p} list -> ${r1.status}`);
    const r2 = await request.get('/v1/workspace/download').query({ path: p }).set(auth(alice.token));
    assert.ok([400, 404].includes(r2.status), `${p} download -> ${r2.status}`);
  }
});

test('All files: signed download works for the owner only and can\'t be tampered with', async () => {
  const link = await request.get('/v1/workspace/download').query({ path: 'reports/acme-debug.md' }).set(auth(alice.token)).expect(200);
  const url = new URL(link.body.url);
  const ok = await request.get(url.pathname + url.search);
  assert.equal(ok.status, 200);
  assert.match(ok.text ?? ok.body.toString(), /Debug endpoint/);
  assert.match(ok.headers['content-security-policy'], /sandbox/);

  // Same signature on Bob's user id, or a different path, is refused.
  const swapped = url.pathname.replace(alice.user.id, bob.user.id);
  assert.equal((await request.get(swapped + url.search)).status, 403);
  const other = url.pathname.replace(/[^/]+$/, Buffer.from('downloads/js/app.js').toString('base64url'));
  assert.equal((await request.get(other + url.search)).status, 403);

  // Bob's session can't make a link for Alice's file (his workspace has none).
  const bobLink = await request.get('/v1/workspace/download').query({ path: 'reports/acme-debug.md' }).set(auth(bob.token));
  assert.equal(bobLink.status, 404);
  const bobList = await request.get('/v1/workspace/files').query({ path: 'reports' }).set(auth(bob.token));
  assert.equal(bobList.status, 404);
});

test('All files: text preview', async () => {
  const res = await request.get('/v1/workspace/preview').query({ path: 'reports/acme-debug.md' }).set(auth(alice.token)).expect(200);
  assert.match(res.body.text, /Debug endpoint/);
  assert.equal((await request.get('/v1/workspace/files').set(auth({}.x))).status, 401);
});

test('teardown', async () => {
  await t.teardown();
});
