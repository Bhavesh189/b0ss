/**
 * Voice-call follow-ups (Bhavesh's live call test, 2026-12-03):
 *  1. A blocked account opening a call must get the 403 `account_blocked`
 *     error with the predefined "contact Support" notice — the same as the
 *     chat gate. Before the fix, createCall threw the 402 recharge error
 *     for every 'blocked' access mode, abuse-blocked or just out of credit.
 *  2. A Hindi message sent while the previous voice turn is still
 *     streaming/finishing must get a Hindi reply. Before the fix, the older
 *     turn's reply was spoken even after the newer turn arrived: respond()
 *     only re-checked the turn after speak() finished, and speak() had no
 *     staleness check at all — so the stale English reply went out after
 *     the Hindi message, and the user heard English first.
 * Mock LLM + stubbed Edge TTS; no real AI calls.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';

process.env.ADMIN_EMAILS = 'voice-race-admin@example.com';
process.env.TEST_SIGNUP_CREDITS = '0';
process.env.FREE_MESSAGE_PER_IP = 'false';
process.env.EDGE_TTS_URL = 'http://127.0.0.1:9/edge-tts';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signup, signupAdmin, base } = t;
const { User } = await import('../src/db/models/account.js');
const { setEdgeFetch } = await import('../src/services/edgeVoice.js');

// Edge TTS answers slowly on purpose: the first sentence takes 600 ms, so
// the previous turn is parked inside speak() when the next message arrives.
let edgeCalls = 0;
setEdgeFetch(async () => {
  edgeCalls += 1;
  await new Promise((r) => setTimeout(r, 600));
  return { ok: true, arrayBuffer: async () => new ArrayBuffer(300) };
});

async function waitFor(fn, { timeoutMs = 10000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 80));
  }
}

const replies = (frames) => frames.filter((f) => f.type === 'caption' && f.role === 'assistant');
let admin;

test('setup', async () => {
  admin = await signupAdmin('Voice Race Admin', 'voice-race-admin@example.com');
});

test('blocked account opening a call gets 403 account_blocked, not 402', async () => {
  const victim = await signup('Blocked Caller', 'blocked-caller@example.com');
  // Out of free messages AND abuse-blocked: the chat gate says 403 for this account.
  await User.updateOne({ _id: victim.user.id }, { $set: { credits: 0, freeMessagesUsed: 100001, blockedAt: new Date(), blockedReason: 'admin' } });
  const res = await request.post('/v1/calls').set(auth(victim.token)).send({ voiceId: null });
  assert.equal(res.status, 403, JSON.stringify(res.body));
  assert.equal(res.body.error.code, 'account_blocked');
  assert.equal(res.body.error.details.variant, 'blocked');
  assert.equal(res.body.error.details.action, 'contact_support');
  assert.match(res.body.error.details.text, /support/i, 'the predefined notice tells the user to contact Support');
});

test('out-of-credit (not blocked) account opening a call still gets 402', async () => {
  const broke = await signup('Broke Caller', 'broke-caller@example.com');
  await User.updateOne({ _id: broke.user.id }, { $set: { credits: 0, freeMessagesUsed: 100001 } });
  const res = await request.post('/v1/calls').set(auth(broke.token)).send({ voiceId: null });
  assert.equal(res.status, 402, JSON.stringify(res.body));
  assert.equal(res.body.error.code, 'recharge_required');
});

test('Hindi message mid-turn gets a Hindi reply, not the stale English one', async () => {
  const call = await request.post('/v1/calls').set(auth(admin.token)).send({ voiceId: null });
  assert.equal(call.status, 201, JSON.stringify(call.body));
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  ws.on('message', (raw, isBinary) => { if (!isBinary) frames.push(JSON.parse(raw.toString())); });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token: admin.token, caps: ['playback'] }));
  await waitFor(() => frames.some((f) => f.type === 'state' && f.state === 'listening'), { label: 'listening' });

  // Answer every playback ack the server waits for, so turns can finish.
  const acker = setInterval(() => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'playback', state: 'end' }));
  }, 150);

  // Turn A, in English. Its reply is parked inside speak() (slow first-sentence TTS).
  ws.send(JSON.stringify({ type: 'text', text: 'hello' }));
  // A must have entered speak() before we claim it is "still inside" it: a
  // fixed sleep alone passes vacuously if the mock LLM is just slow.
  await waitFor(() => frames.some((f) => f.type === 'state' && (f.state === 'thinking' || f.state === 'speaking')), { label: 'turn A thinking/speaking' });
  assert.equal(replies(frames).length, 0, 'A is still inside speak(): no reply out yet');
  // Turn B, in Hindi, while A is still streaming/finishing.
  ws.send(JSON.stringify({ type: 'text', text: 'मेरा नाम भावेश है' }));
  await waitFor(() => replies(frames).some((f) => f.text.includes('ज़रूर')), { label: 'Hindi reply' });
  await new Promise((r) => setTimeout(r, 800));
  clearInterval(acker);
  ws.close();

  // The stale reply never went out at all (frames carry no timestamp, so
  // this is a never-sent check, not an after-B check).
  const staleEnglish = replies(frames).filter((f) => f.text === 'Sure, I am on it.');
  assert.equal(staleEnglish.length, 0, 'the stale English reply to turn A must never go out');
  assert.ok(replies(frames).some((f) => f.text.includes('ज़रूर')), 'the Hindi turn is answered in Hindi');
  // Both turns speak through Edge: A's first sentence (parked in speak())
  // and B's reply. One call would mean a turn never reached the voice.
  assert.ok(edgeCalls >= 2, 'the stubbed Edge TTS was used for both turns');
});

test('a superseded voice reply is neither spoken nor saved in the hunt', async () => {
  // Same race as the test above, but the stale turn's reply was already
  // saved in the hunt before speak() refused to send it: the user never
  // heard it, so it must not stay in the chat history either.
  const call = await request.post('/v1/calls').set(auth(admin.token)).send({ voiceId: null });
  assert.equal(call.status, 201, JSON.stringify(call.body));
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  ws.on('message', (raw, isBinary) => { if (!isBinary) frames.push(JSON.parse(raw.toString())); });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token: admin.token, caps: ['playback'] }));
  await waitFor(() => frames.some((f) => f.type === 'state' && f.state === 'listening'), { label: 'listening' });
  const acker = setInterval(() => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'playback', state: 'end' }));
  }, 150);
  // Turn A, in English. Wait for the 'speaking' state: that frame is sent
  // from speak(), which runs only after the reply was saved — so B now
  // lands while A is parked inside speak(), after the save, before a single
  // caption or audio frame went out.
  ws.send(JSON.stringify({ type: 'text', text: 'hello' }));
  await waitFor(() => frames.some((f) => f.type === 'state' && f.state === 'speaking'), { label: 'A speaking' });
  assert.equal(replies(frames).length, 0, 'A is still inside speak(): no reply out yet');
  // Turn B, in Hindi, supersedes A before anything of A was spoken.
  ws.send(JSON.stringify({ type: 'text', text: 'मेरा नाम भावेश है' }));
  await waitFor(() => replies(frames).some((f) => f.text.includes('ज़रूर')), { label: 'Hindi reply' });
  await new Promise((r) => setTimeout(r, 800));
  clearInterval(acker);
  ws.close();

  const { userData } = await import('../src/storage/userData.js');
  const record = await userData(admin.user.id).calls.get(call.body.callId);
  assert.ok(record?.chatId, 'the call saved its hunt');
  const list = await request.get(`/v1/chats/${record.chatId}/messages`).set(auth(admin.token));
  const texts = list.body.items.map((m) => [m.role, m.content]);
  assert.ok(!texts.some(([role, c]) => role === 'assistant' && c === 'Sure, I am on it.'), `the superseded reply must not be saved: ${JSON.stringify(texts)}`);
  assert.ok(texts.some(([role, c]) => role === 'user' && c === 'hello'), 'the user turn itself stays');
  assert.ok(texts.some(([role, c]) => role === 'assistant' && c.includes('ज़रूर')), 'the Hindi reply is saved');
});

test('teardown', async () => {
  setEdgeFetch(null);
  await t.teardown();
});
