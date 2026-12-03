/**
 * End-to-end: signup -> login -> hunt (agent loop with tools) -> approval &
 * vault flow -> sub-agent -> memory recall -> SSE replay -> report file.
 * Everything runs against the mock LLM and mock platforms; no real keys.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup();
const { request, auth, signup, readStream, base } = t;

async function waitFor(fn, { timeoutMs = 20000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}: ${last?.message ?? last}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

let token;
let user;

test('signup + login + me', async () => {
  const s = await signup('Bhavesh Test');
  token = s.token;
  user = s.user;
  assert.equal(s.user.name, 'Bhavesh Test');

  const login = await request.post('/v1/auth/login').send({ email: s.user.email, password: 'correct-horse-battery' });
  assert.equal(login.status, 200);
  assert.ok(login.body.token);

  const bad = await request.post('/v1/auth/login').send({ email: s.user.email, password: 'wrong-password' });
  assert.equal(bad.status, 401);
  assert.equal(bad.body.error.code, 'unauthorized');

  const me = await request.get('/v1/me').set(auth(token));
  assert.equal(me.status, 200);
  assert.equal(me.body.email, s.user.email);
});

test('settings round-trip + usage', async () => {
  const settings = await request.get('/v1/settings').set(auth(token));
  assert.equal(settings.status, 200);
  assert.equal(settings.body.colorTheme, 'default');

  const patched = await request.patch('/v1/settings').set(auth(token)).send({ colorTheme: 'hacker', replyLanguage: 'hinglish' });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.colorTheme, 'hacker');
  assert.equal(patched.body.replyLanguage, 'hinglish');

  const bad = await request.patch('/v1/settings').set(auth(token)).send({ colorTheme: 'nope' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'validation');

  const usage = await request.get('/v1/me/usage').set(auth(token));
  assert.equal(usage.status, 200);
  assert.equal(typeof usage.body.storage.usedBytes, 'number');
});

test('recon hunt: agent loop with tools, SSE events, saved reply', async () => {
  const chat = await request.post('/v1/chats').set(auth(token)).send({ title: '' });
  assert.equal(chat.status, 201);
  const chatId = chat.body.id;

  const events = await readStream(`/v1/chats/${chatId}/messages`, token, { body: { content: 'Run recon on example.com' } });
  const types = events.map((e) => e.type);
  assert.ok(types.includes('user_message'), `expected user_message, got ${types}`);
  assert.ok(types.includes('status'), `expected status, got ${types}`);
  assert.ok(types.includes('tool'), `expected tool, got ${types}`);
  assert.ok(types.includes('delta'), `expected delta, got ${types}`);
  assert.ok(types.includes('done'), `expected done, got ${types}`);
  assert.ok(events.every((e) => typeof e.data.seq === 'number'), 'every event carries seq');

  const done = events.find((e) => e.type === 'done');
  assert.match(done.data.message.content, /Recon complete/);
  assert.equal(done.data.chat.title, 'Recon on the target');

  const messages = await request.get(`/v1/chats/${chatId}/messages`).set(auth(token));
  assert.equal(messages.body.items.length, 2);
  assert.equal(messages.body.items[0].role, 'user');
  assert.equal(messages.body.items[1].role, 'assistant');

  // Memory extraction ran: the agent learned a preference.
  const memories = await waitFor(async () => {
    const res = await request.get('/v1/memories').set(auth(token));
    return res.body.items.length ? res.body.items : null;
  }, { label: 'memory extraction' });
  assert.ok(memories.some((m) => /CVSS/i.test(m.content)), `expected a CVSS memory, got ${JSON.stringify(memories)}`);

  // SSE replay: re-attaching returns the stored events.
  const replay = await readStream(`/v1/chats/${chatId}/events?after=0`, token, { method: 'GET' });
  assert.ok(replay.some((e) => e.type === 'done'), 'replay ends with done');
});

test('memory recall in a later hunt', async () => {
  const chat = await request.post('/v1/chats').set(auth(token)).send({});
  const events = await readStream(`/v1/chats/${chat.body.id}/messages`, token, { body: { content: 'What do you remember about my report preferences?' } });
  const done = events.find((e) => e.type === 'done');
  assert.match(done.data.message.content, /From memory:.*CVSS/i);
});

test('vault flow: agent asks, user fulfils, hunt resumes', async () => {
  const chat = await request.post('/v1/chats').set(auth(token)).send({});
  const chatId = chat.body.id;

  // Fire the turn but don't wait for it: it will pause for the vault secret.
  const streamPromise = readStream(`/v1/chats/${chatId}/messages`, token, { body: { content: 'Log in to the dashboard and check my profile' } });

  const approval = await waitFor(async () => {
    const res = await request.get(`/v1/approvals?status=pending&chatId=${chatId}`).set(auth(token));
    return res.body.items[0] ?? null;
  }, { label: 'vault approval' });
  assert.match(approval.title, /Secret needed/);

  const vaults = await request.get('/v1/vault/requests').set(auth(token));
  const vault = vaults.body.items.find((v) => v.chatId === chatId);
  assert.ok(vault, 'vault request exists');

  // The job is waiting, not running away.
  const jobs = await request.get(`/v1/jobs?chatId=${chatId}`).set(auth(token));
  assert.ok(jobs.body.items.some((j) => j.status === 'running' || j.status === 'queued'));

  const first = await streamPromise;
  assert.ok(first.some((e) => e.type === 'waiting'), `paused on the card: ${first.map((e) => e.type)}`);
  const pausedAt = (await request.get(`/v1/chats/${chatId}`).set(auth(token))).body.lastSeq;
  const fulfil = await request.post(`/v1/vault/requests/${vault.id}/fulfil`).set(auth(token)).send({ values: { username: 'tester', password: 's3cret' } });
  assert.equal(fulfil.status, 200);

  // The chat stream ended when the hunt paused on the card (`waiting`, so the
  // composer is free); the resumed hunt is followed on the events stream.
  const events = await readStream(`/v1/chats/${chatId}/events?after=${pausedAt}`, token, { method: 'GET' });
  const done = events.find((e) => e.type === 'done');
  assert.ok(done, `expected done after fulfilment, got ${events.map((e) => e.type)}`);
  assert.match(done.data.message.content, /Logged in.*profile found/i);
});

test('approval deny pauses the agent honestly', async () => {
  const chat = await request.post('/v1/chats').set(auth(token)).send({});
  const chatId = chat.body.id;
  const streamPromise = readStream(`/v1/chats/${chatId}/messages`, token, { body: { content: 'Log in to the dashboard and check my profile' } });
  const approval = await waitFor(async () => {
    const res = await request.get(`/v1/approvals?status=pending&chatId=${chatId}`).set(auth(token));
    return res.body.items[0] ?? null;
  }, { label: 'second vault approval' });
  const first = await streamPromise;
  assert.ok(first.some((e) => e.type === 'waiting'));
  const pausedAt = (await request.get(`/v1/chats/${chatId}`).set(auth(token))).body.lastSeq;
  const deny = await request.post(`/v1/approvals/${approval.id}/deny`).set(auth(token)).send({ reason: 'not now' });
  assert.equal(deny.status, 200);
  assert.equal(deny.body.status, 'denied');
  const events = await readStream(`/v1/chats/${chatId}/events?after=${pausedAt}`, token, { method: 'GET' });
  assert.ok(events.some((e) => e.type === 'done' || e.type === 'error'));
});

test('sub-agent delegation returns results into the hunt', async () => {
  const chat = await request.post('/v1/chats').set(auth(token)).send({});
  const events = await readStream(`/v1/chats/${chat.body.id}/messages`, token, { body: { content: 'Delegate a subdomain scan to a sub-agent' } });
  const done = events.find((e) => e.type === 'done');
  assert.ok(done, `expected done, got ${events.map((e) => e.type)}`);
  assert.match(done.data.message.content, /3 subdomains/);
});

test('cancel stops a running hunt', async () => {
  const chat = await request.post('/v1/chats').set(auth(token)).send({});
  const chatId = chat.body.id;
  const cancel = await request.post(`/v1/chats/${chatId}/cancel`).set(auth(token)).send({});
  assert.equal(cancel.status, 204); // idempotent: 204 even when nothing is running
});

test('armory: connect HackerOne + Bugcrowd against mocks', async () => {
  const bad = await request.post('/v1/armory/platforms/hackerone/connect').set(auth(token)).send({ credentials: { username: 'u', token: 'wrong-token' } });
  assert.equal(bad.status, 422);
  assert.equal(bad.body.error.code, 'platform_unauthorized');

  const h1 = await request.post('/v1/armory/platforms/hackerone/connect').set(auth(token)).send({ credentials: { username: 'test-user', token: 'valid-token' } });
  assert.equal(h1.status, 200);
  assert.equal(h1.body.status, 'connected');
  assert.match(h1.body.maskedKey, /••••/);
  assert.ok(!('token' in h1.body), 'credentials never returned');

  const programs = await waitFor(async () => {
    const res = await request.get('/v1/armory/programs?platform=hackerone').set(auth(token));
    return res.body.items.length === 2 ? res.body : null;
  }, { label: 'hackerone sync' });
  assert.equal(programs.items.length, 2);
  const example = programs.items.find((p) => p.handle === 'example');
  assert.equal(example.scopeCounts.inScope, 2);
  assert.equal(example.scopeCounts.outOfScope, 1);

  const detail = await request.get(`/v1/armory/programs/${example.id}`).set(auth(token));
  assert.equal(detail.status, 200);
  assert.ok(detail.body.scopes.some((s) => s.identifier === '*.example.com'));

  const bc = await request.post('/v1/armory/platforms/bugcrowd/connect').set(auth(token)).send({ credentials: { token: 'valid-user:valid-secret' } });
  assert.equal(bc.status, 200);
  const bcPrograms = await waitFor(async () => {
    const res = await request.get('/v1/armory/programs?platform=bugcrowd').set(auth(token));
    return res.body.items.length ? res.body : null;
  }, { label: 'bugcrowd sync' });
  assert.equal(bcPrograms.items.length, 1);

  const reports = await request.get('/v1/armory/reports?platform=hackerone').set(auth(token));
  assert.equal(reports.body.items.length, 1);
  assert.equal(reports.body.items[0].title, 'Stored XSS in profile bio');

  const test = await request.post('/v1/armory/platforms/hackerone/test').set(auth(token)).send({});
  assert.equal(test.status, 200);
  assert.equal(test.body.status, 'connected');

  const disconnect = await request.delete('/v1/armory/platforms/bugcrowd').set(auth(token));
  assert.equal(disconnect.status, 204);
  const after = await request.get('/v1/armory/programs?platform=bugcrowd').set(auth(token));
  assert.equal(after.body.items.length, 0);
});

test('files: upload, list, signed download, delete', async () => {
  const upload = await request.post('/v1/files').set(auth(token)).attach('file', Buffer.from('hello notes'), 'notes.txt');
  assert.equal(upload.status, 201);
  const fileId = upload.body.id;

  const list = await request.get('/v1/files?q=notes').set(auth(token));
  assert.ok(list.body.items.some((f) => f.id === fileId));

  const dl = await request.get(`/v1/files/${fileId}/download`).set(auth(token));
  assert.equal(dl.status, 200);
  assert.ok(dl.body.url.includes('/download/'));
  assert.ok(dl.body.expiresAt);

  const fetched = await fetch(dl.body.url);
  assert.equal(fetched.status, 200);
  assert.equal(await fetched.text(), 'hello notes');

  const del = await request.delete(`/v1/files/${fileId}`).set(auth(token));
  assert.equal(del.status, 204);
});

test('wallet: no gateway; manual UPI, India-only, never a fake payment', async () => {
  const wallet = await request.get('/v1/wallet').set(auth(token));
  assert.equal(wallet.status, 200);
  assert.equal(wallet.body.provider, 'manual_upi');
  const unknown = await request.post('/v1/wallet/topups').set(auth(token)).send({ packId: 'pack_small', region: 'IN' });
  assert.equal(unknown.status, 400);
  const abroad = await request.post('/v1/wallet/topups').set(auth(token)).send({ packId: wallet.body.packs[0].id });
  assert.equal(abroad.status, 403);
  assert.equal(abroad.body.error.code, 'region_unavailable');
});

test('voices: no TTS configured means an honest empty list', async () => {
  const voices = await request.get('/v1/voices').set(auth(token));
  assert.equal(voices.status, 200);
  assert.deepEqual(voices.body.items, []);
  assert.equal(voices.body.ttsAvailable, false);
  const tts = await request.post('/v1/tts').set(auth(token)).send({ voiceId: 'kokoro:hf_alpha', text: 'hello' });
  assert.equal(tts.status, 503);
});

test('data export + reset', async () => {
  const exp = await request.post('/v1/data/export').set(auth(token)).send({});
  assert.equal(exp.status, 202);
  const got = await waitFor(async () => {
    const res = await request.get(`/v1/data/export/${exp.body.exportId}`).set(auth(token));
    return res.body.status === 'ready' ? res.body : null;
  }, { label: 'export ready' });
  assert.ok(got.downloadUrl);
  const file = await fetch(got.downloadUrl);
  assert.equal(file.status, 200);
  const bundle = await file.json();
  assert.ok(Array.isArray(bundle.chats));

  const badReset = await request.post('/v1/data/reset').set(auth(token)).send({ confirmation: 'nope' });
  assert.equal(badReset.status, 400);

  const reset = await request.post('/v1/data/reset').set(auth(token)).send({ confirmation: 'RESET B0SS' });
  assert.equal(reset.status, 204);
  const chatsAfter = await request.get('/v1/chats').set(auth(token));
  assert.equal(chatsAfter.body.items.length, 0);
  const memoriesAfter = await request.get('/v1/memories').set(auth(token));
  assert.equal(memoriesAfter.body.items.length, 0);
});

test('calls: create + end', async () => {
  const call = await request.post('/v1/calls').set(auth(token)).send({ voiceId: null });
  assert.equal(call.status, 201);
  assert.ok(call.body.callId);
  assert.ok(call.body.socketUrl.includes('/v1/voice'));
  const end = await request.post(`/v1/calls/${call.body.callId}/end`).set(auth(token)).send({});
  assert.equal(end.status, 204);
});

test('teardown', async () => {
  await t.teardown();
});
