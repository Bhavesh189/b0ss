/**
 * Calls, final pass:
 *  - a call started from the home screen (no hunt open) creates the hunt on
 *    the first spoken turn, tells the client ({type:'chat'}), and keeps using
 *    that same hunt for every later turn;
 *  - server STT with the 'eot' capability: audio is only transcribed once the
 *    client says the user finished ({type:'eot'}), never mid-sentence.
 * Mock LLM + a local stub STT server; no real AI.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import WebSocket from 'ws';

// Stub STT: counts calls and answers with a fixed sentence.
let sttCalls = 0;
let sttBytes = 0;
const stt = http.createServer((req, res) => {
  let n = 0;
  req.on('data', (c) => { n += c.length; });
  req.on('end', () => {
    sttCalls += 1;
    sttBytes = n;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ text: 'scan my test site please' }));
  });
});
await new Promise((r) => stt.listen(0, '127.0.0.1', r));
process.env.STT_URL = `http://127.0.0.1:${stt.address().port}`;
process.env.ADMIN_EMAILS = 'caller-admin@example.com'; // unlimited call turns

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signupAdmin, base } = t;
let user;

async function waitFor(fn, { timeoutMs = 10000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function openCall(token, body, caps) {
  const call = await request.post('/v1/calls').set(auth(token)).send(body);
  assert.equal(call.status, 201, JSON.stringify(call.body));
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  ws.on('message', (raw, isBinary) => { if (!isBinary) frames.push(JSON.parse(raw.toString())); });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token, caps }));
  await waitFor(async () => frames.some((f) => f.type === 'state' && f.state === 'listening'), { label: 'listening' });
  return { call: call.body, ws, frames };
}

const replies = (frames) => frames.filter((f) => f.type === 'caption' && f.role === 'assistant');

test('setup', async () => {
  user = await signupAdmin('Caller', 'caller-admin@example.com');
});

test('call from home creates ONE hunt on the first turn and keeps using it', async () => {
  const before = await request.get('/v1/chats').set(auth(user.token));
  const { ws, frames } = await openCall(user.token, { voiceId: null }, ['playback']);
  assert.ok(!frames.some((f) => f.type === 'chat'), 'no hunt before anyone speaks');

  ws.send(JSON.stringify({ type: 'text', text: 'Hello B0SS' }));
  const created = await waitFor(async () => frames.find((f) => f.type === 'chat'), { label: 'chat frame' });
  await waitFor(async () => replies(frames).length >= 1, { label: 'first reply' });
  ws.send(JSON.stringify({ type: 'playback', state: 'end' }));

  ws.send(JSON.stringify({ type: 'text', text: 'What can you hunt for me today' }));
  await waitFor(async () => replies(frames).length >= 2, { label: 'second reply' });
  ws.send(JSON.stringify({ type: 'playback', state: 'end' }));
  ws.close();

  assert.equal(frames.filter((f) => f.type === 'chat').length, 1, 'only one hunt created');
  const after = await request.get('/v1/chats').set(auth(user.token));
  assert.equal(after.body.items.length, before.body.items.length + 1);
  const msgs = await waitFor(async () => {
    const r = await request.get(`/v1/chats/${created.chatId}/messages`).set(auth(user.token));
    return r.body.items.filter((m) => m.role === 'user').length >= 2 ? r : null;
  }, { label: 'both turns saved' });
  const userLines = msgs.body.items.filter((m) => m.role === 'user').map((m) => m.content);
  assert.deepEqual(userLines, ['Hello B0SS', 'What can you hunt for me today']);
  assert.ok(msgs.body.items.some((m) => m.role === 'assistant'), 'replies saved in the same hunt');
});

test("server STT with 'eot': nothing transcribed mid-sentence, whole turn on eot", async () => {
  const { call, ws, frames } = await openCall(user.token, { voiceId: null }, ['playback', 'eot']);
  assert.equal(call.stt, true);
  sttCalls = 0;
  // ~200 KB of "audio" in chunks: the old path would have transcribed several times.
  for (let i = 0; i < 25; i += 1) ws.send(Buffer.alloc(8000, i));
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(sttCalls, 0, 'no transcription before the user finished');

  ws.send(JSON.stringify({ type: 'eot' }));
  await waitFor(async () => frames.find((f) => f.type === 'caption' && f.role === 'user' && f.text === 'scan my test site please'), { label: 'user caption' });
  assert.equal(sttCalls, 1, 'exactly one transcription for the turn');
  assert.equal(sttBytes, 25 * 8000, 'the whole utterance in one go');
  await waitFor(async () => replies(frames).length >= 1, { label: 'reply' });
  ws.send(JSON.stringify({ type: 'playback', state: 'end' }));

  // An eot with no new audio does nothing.
  ws.send(JSON.stringify({ type: 'eot' }));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(sttCalls, 1);
  ws.close();
});

test('teardown', async () => {
  await t.teardown();
  await new Promise((r) => stt.close(r));
});
