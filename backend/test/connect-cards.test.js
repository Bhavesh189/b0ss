/**
 * B0SS asks for connections by itself:
 *  - a platform tool answers platform_not_connected -> agent calls request_platform_connect
 *    -> "Connect Bugcrowd" card, hunt waits -> token linked + verified -> hunt resumes;
 *  - the card can't be "approved" without actually linking;
 *  - guests get needsGoogle on the card;
 *  - voice call: the card arrives over the call socket and B0SS says it's on screen;
 *  - the system prompt forbids asking for secrets in chat.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { setup } from './helpers/setup.js';

const t = await setup();
const { request, auth, signup, readStream } = t;

async function waitFor(fn, { timeoutMs = 20000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

let bob;

test('unlinked platform -> connect card -> link -> hunt resumes by itself', async () => {
  bob = await signup('Bob');
  const chat = await request.post('/v1/chats').set(auth(bob.token)).send({});
  const chatId = chat.body.id;
  const stream = readStream(`/v1/chats/${chatId}/messages`, bob.token, { body: { content: 'Check my Bugcrowd programs' }, timeoutMs: 40000 });

  const card = await waitFor(async () => {
    const res = await request.get(`/v1/approvals?status=pending&chatId=${chatId}`).set(auth(bob.token));
    return res.body.items.find((a) => a.kind === 'connect') ?? null;
  }, { label: 'connect card' });
  assert.equal(card.platform, 'bugcrowd');
  assert.equal(card.platformName, 'Bugcrowd');
  assert.equal(card.needsGoogle, false);
  assert.match(card.title, /Connect Bugcrowd/);

  // A bare "Approve" can't resolve it: only a verified link can.
  const approve = await request.post(`/v1/approvals/${card.id}/approve`).set(auth(bob.token)).send({});
  assert.equal(approve.status, 409);
  assert.equal(approve.body.error.code, 'needs_action');

  // A rejected token keeps the hunt waiting.
  const bad = await request.post('/v1/armory/platforms/bugcrowd/connect').set(auth(bob.token)).send({ credentials: { token: 'nope:nope' } });
  assert.notEqual(bad.status, 200);
  const still = await request.get(`/v1/approvals?status=pending&chatId=${chatId}`).set(auth(bob.token));
  assert.ok(still.body.items.some((a) => a.id === card.id));

  const ok = await request.post('/v1/armory/platforms/bugcrowd/connect').set(auth(bob.token)).send({ credentials: { token: 'valid-user:valid-secret' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));

  // The chat stream ended when the hunt paused on the card (`waiting`); the
  // hunt then resumed by itself on the server and wrote its answer.
  const events = await stream;
  assert.ok(events.some((e) => e.type === 'waiting'), `paused on the card: ${events.map((e) => e.type)}`);
  const answer = await waitFor(async () => {
    const res = await request.get(`/v1/chats/${chatId}/messages`).set(auth(bob.token));
    return res.body.items.find((m) => m.role === 'assistant' && /Bugcrowd is linked/.test(m.content)) ?? null;
  }, { label: 'resumed answer' });
  assert.ok(answer);
  const after = await request.get(`/v1/approvals?chatId=${chatId}`).set(auth(bob.token));
  assert.equal(after.body.items.find((a) => a.id === card.id).status, 'approved');
});

test('already linked -> no card needed', async () => {
  const { requestPlatformConnect } = await import('../src/services/connectCards.js');
  const res = await requestPlatformConnect(bob.user.id, { platform: 'bugcrowd' });
  assert.equal(res.alreadyConnected, true);
});

test('platform tools answer platform_not_connected when nothing is linked', async () => {
  const carol = await signup('Carol');
  const { buildTools } = await import('../src/services/tools.js');
  const tools = buildTools({ userId: carol.user.id, chatId: 'c1', job: null });
  const find = tools.find((x) => x.name === 'find_programs');
  const result = await find.handler({ query: 'anything' });
  assert.equal(result.code, 'platform_not_connected');
  assert.match(result.note, /request_platform_connect/);
});

test('guests get the Google step on the card', async () => {
  const guest = await request.post('/v1/auth/guest').send({ deviceId: crypto.randomBytes(16).toString('hex') });
  const { requestPlatformConnect } = await import('../src/services/connectCards.js');
  const res = await requestPlatformConnect(guest.body.user.id, { platform: 'hackerone', reason: 'To read your reports' });
  assert.equal(res.card.needsGoogle, true);
  assert.match(res.note, /guest/i);
  const list = await request.get('/v1/approvals?status=pending').set(auth(guest.body.token));
  assert.ok(list.body.items.some((a) => a.kind === 'connect' && a.needsGoogle));
});

test('voice call: connect card + vault card arrive on the call socket', async () => {
  const dave = await signup('Dave');
  const call = await request.post('/v1/calls').set(auth(dave.token)).send({ voiceId: null });
  const ws = new WebSocket(`${call.body.socketUrl}?callId=${call.body.callId}`);
  const frames = [];
  ws.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token: dave.token }));
  await waitFor(async () => frames.some((f) => f.type === 'state' && f.state === 'listening'), { label: 'listening' });

  ws.send(JSON.stringify({ type: 'text', text: 'Link my Bugcrowd account' }));
  const card = await waitFor(async () => frames.find((f) => f.type === 'card'), { label: 'card frame' });
  assert.equal(card.card.kind, 'connect');
  assert.equal(card.card.platform, 'bugcrowd');
  const said = await waitFor(async () => frames.find((f) => f.type === 'caption' && f.role === 'assistant'), { label: 'caption' });
  assert.match(said.text, /on screen/i);

  ws.send(JSON.stringify({ type: 'text', text: 'Where do I put my API key?' }));
  const vault = await waitFor(async () => frames.filter((f) => f.type === 'card')[1], { label: 'vault card' });
  assert.equal(vault.card.kind, 'vault');
  assert.ok(vault.card.vaultId);
  ws.close();

  // Both cards are also in the user's approvals, so the chat view shows them after the call.
  const list = await request.get('/v1/approvals?status=pending').set(auth(dave.token));
  assert.ok(list.body.items.some((a) => a.kind === 'connect'));
  assert.ok(list.body.items.some((a) => a.kind === 'vault'));
});

test('system prompt: never ask for secrets in chat', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/services/agent.js', import.meta.url), 'utf8');
  assert.match(src, /never ask anyone to type or paste a password, API key, token/);
  assert.match(src, /request_platform_connect/);
});

test('teardown', async () => {
  await t.teardown();
});
