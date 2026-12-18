/**
 * Cycle 6 call-fix integration (mock Edge sidecar + mock STT + mock LLM;
 * no live AI, no real call):
 *  - one voice per call across en -> hi -> en turns (sequential Andrew);
 *  - Andrew hard-fails -> never Brian/device substitute (one fixed voice,
 *    Bhavesh 2026-12-17): caption shown silently, listening resumes at once;
 *  - Andrew ok, then fails -> same: never Brian/Troy/device;
 *  - a voice the user picked (even Andrew) is never swapped;
 *  - speak-before-save frame order: caption+audio (same lineId) reach the
 *    client before the saved copy is visible, for a short reply, a
 *    first+rest reply, a voice command, end_call and the ring opening;
 *  - idle check-in and idle bye carry distinct lineIds;
 *  - Safari mp4 audio reaches Whisper as m4a (declared mime + ftyp sniff);
 *  - barge-in after the first sentence: the partly-heard reply is saved;
 *  - "hunt band karo" does not hang up.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import WebSocket from 'ws';

const ANDREW = 'en-US-AndrewMultilingualNeural';
const BRIAN = 'en-US-BrianMultilingualNeural';
const behaviour = {}; // voice -> ok?
const asked = []; // { voice, text }
const edge = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const { voice, text } = JSON.parse(body || '{}');
    asked.push({ voice, text });
    if (behaviour[voice] === false) return res.writeHead(502).end('no');
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end(Buffer.alloc(2000, 1));
  });
});
await new Promise((r) => edge.listen(0, '127.0.0.1', r));

// OpenAI-compatible STT stub; also counts Groq-TTS-shaped speech hits.
const sttFiles = [];
let groqSpeechHits = 0;
const stt = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (req.url.includes('/audio/speech')) {
      groqSpeechHits += 1;
      res.writeHead(200, { 'Content-Type': 'audio/wav' }).end(Buffer.alloc(2000, 2));
      return;
    }
    const body = Buffer.concat(chunks).toString('latin1');
    sttFiles.push(body.match(/filename="([^"]+)"/)?.[1] ?? null);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ text: 'hello boss', language: 'english' }));
  });
});
await new Promise((r) => stt.listen(0, '127.0.0.1', r));

process.env.EDGE_TTS_URL = `http://127.0.0.1:${edge.address().port}`;
process.env.STT_PROVIDER = 'openai';
process.env.STT_BASE_URL = `http://127.0.0.1:${stt.address().port}/openai/v1`;
process.env.STT_API_KEY = 'test-stt-key';
process.env.ADMIN_EMAILS = 'cycle6-admin@example.com';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signupAdmin, base } = t;
const { config } = await import('../src/config/env.js');
const R = await import('../src/services/ringing.js');
const { resetEdgeCircuit } = await import('../src/services/edgeVoice.js');
const { User } = await import('../src/db/models/account.js');
let user;
let chatId;

const waitFor = async (fn, label, timeoutMs = 15000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 80));
  }
};
const messages = async () => (await request.get(`/v1/chats/${chatId}/messages`).set(auth(user.token))).body.items ?? [];
const captions = (frames) => frames.filter((f) => f.type === 'caption' && f.role === 'assistant' && !f.pending); // confirmed; pending = instant held line
const realAsked = () => asked.filter((a) => a.text !== 'Hi.'); // drop warm-ups

async function openCall({ ringId = null, autoAck = true } = {}) {
  resetEdgeCircuit(); // circuit state must not leak between tests
  const call = await request.post('/v1/calls').set(auth(user.token)).send({ voiceId: null, chatId, ...(ringId && { ringId }) });
  assert.equal(call.status, 201, JSON.stringify(call.body));
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  ws.on('message', (raw, isBinary) => {
    if (isBinary) return;
    const msg = JSON.parse(raw.toString());
    frames.push(msg);
    // Real client acks when the line ends (audio_end + drain); parts
    // never ack. (Harness updated to the audio_end protocol.)
    if (autoAck && (msg.type === 'audio_end' || (msg.type === 'caption' && msg.speak))) {
      ws.send(JSON.stringify({ type: 'playback', state: 'end' }));
    }
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token: user.token, caps: ['playback', 'eot'] }));
  return { ws, frames, ack: () => ws.send(JSON.stringify({ type: 'playback', state: 'end' })) };
}
const say = async ({ ws, frames }, text) => {
  const before = captions(frames).length;
  ws.send(JSON.stringify({ type: 'text', text }));
  await waitFor(async () => captions(frames).length > before, `caption for "${text}"`);
};
const listening = (frames, n = 1) =>
  waitFor(async () => frames.filter((f) => f.type === 'state' && f.state === 'listening').length >= n, 'listening');

test('setup', async () => {
  user = await signupAdmin('Cycle Six', 'cycle6-admin@example.com');
  await User.updateOne({ _id: user.user.id }, { $set: { credits: 100000 } }); // ringing needs a balance
  chatId = (await request.post('/v1/chats').set(auth(user.token)).send({})).body.id;
  assert.ok(chatId);
});

test('multi-turn en-hi-en: same Andrew voice, caption+audio before save, lineIds match the saved copies', async () => {
  behaviour[ANDREW] = true;
  behaviour[BRIAN] = true;
  asked.length = 0;
  const call = await openCall({ autoAck: false });
  await listening(call.frames);
  // Short reply, no ack yet: caption+audio are out, the saved copy is not.
  await say(call, 'hello boss, status batao');
  const cap = captions(call.frames).at(-1);
  // Caption is instant now (before synthesis); audio follows on same line.
  await waitFor(async () => call.frames.some((f) => f.type === 'audio' && f.lineId === cap.lineId), 'audio after instant caption');
  const audio = call.frames.find((f) => f.type === 'audio' && f.lineId === cap.lineId);
  assert.ok(audio, 'audio frame carries the caption lineId');
  assert.ok(call.frames.indexOf(cap) < call.frames.indexOf(audio), 'caption before audio, together');
  // Caption-first is the invariant (saved copy may land while audio
  // plays; it matches by lineId and never re-types).
  call.ack();
  await listening(call.frames, 2);
  const saved = (await messages()).find((m) => m.lineId === cap.lineId);
  assert.ok(saved, 'saved copy carries the same lineId after the line was spoken');

  // Hindi then English again (auto-ack from here via manual acks per line).
  for (const text of ['मुझे रिपोर्ट का स्टेटस बताओ', 'and what about the second report']) {
    const before = captions(call.frames).length;
    call.ws.send(JSON.stringify({ type: 'text', text }));
    await waitFor(async () => captions(call.frames).length > before, `caption for ${text}`);
    call.ack();
    await new Promise((r) => setTimeout(r, 300));
  }
  const voices = realAsked().map((a) => a.voice);
  assert.ok(voices.length >= 3 && voices.every((v) => v === ANDREW), `one voice all call, got ${voices}`);
  const ids = captions(call.frames).map((c) => c.lineId);
  assert.equal(new Set(ids).size, ids.length, 'every line has its own lineId');
  assert.equal(groqSpeechHits, 0, 'Groq Troy never speaks on calls');
  call.ws.close();
});

test('first+rest reply: two captions, one lineId, saved once whole', async () => {
  const call = await openCall();
  await listening(call.frames);
  await say(call, 'two sentences please');
  await waitFor(async () => captions(call.frames).length >= 2, 'rest caption');
  await listening(call.frames, 2);
  const [first, rest] = captions(call.frames);
  assert.equal(first.lineId, rest.lineId, 'first sentence and rest are one line');
  const saved = (await messages()).filter((m) => m.lineId === first.lineId);
  assert.equal(saved.length, 1, 'saved once');
  assert.equal(saved[0].content, 'Pehli baat ye hai ki sab theek hai. Dusri baat ye hai ki hunt chal raha hai.');
  call.ws.close();
});

test('voice command + end_call: caption+audio before the saved copy / end frame', async () => {
  const call = await openCall();
  await listening(call.frames);
  await say(call, 'mute me please');
  await listening(call.frames, 2);
  const muteCap = captions(call.frames).at(-1);
  assert.ok(call.frames.some((f) => f.type === 'audio' && f.lineId === muteCap.lineId), 'command line has audio');
  assert.ok((await messages()).some((m) => m.lineId === muteCap.lineId), 'command line saved with its lineId');
  call.ws.send(JSON.stringify({ type: 'text', text: 'unmute kar do' }));
  await waitFor(async () => captions(call.frames).length >= 2, 'unmute caption');
  await listening(call.frames, 3);
  call.ws.send(JSON.stringify({ type: 'text', text: 'bye' }));
  await waitFor(async () => call.frames.some((f) => f.type === 'end_call'), 'end_call frame');
  const byeCap = captions(call.frames).at(-1);
  const byeAudioAt = call.frames.findIndex((f) => f.type === 'audio' && f.lineId === byeCap.lineId);
  const endAt = call.frames.findIndex((f) => f.type === 'end_call');
  assert.ok(byeAudioAt !== -1 && byeAudioAt < endAt, 'goodbye caption+audio before end_call');
  await waitFor(async () => (await messages()).some((m) => m.lineId === byeCap.lineId), 'goodbye saved with its lineId');
});

test('"hunt band karo" does not hang up', async () => {
  const call = await openCall();
  await listening(call.frames);
  await say(call, 'hunt band karo');
  await listening(call.frames, 2);
  assert.ok(!call.frames.some((f) => f.type === 'end_call'), 'no hang-up for stopping the hunt');
  call.ws.close();
});

test('Andrew hard-fails first line: never Brian/device, caption silent, listening resumes', async () => {
  behaviour[ANDREW] = false;
  behaviour[BRIAN] = true;
  asked.length = 0;
  const call = await openCall();
  await listening(call.frames);
  await say(call, 'hello boss');
  await listening(call.frames, 2); // no playback safety-timeout dead air
  const cap = captions(call.frames).at(-1);
  assert.equal(cap.speak, undefined, 'no device-voice substitute');
  assert.ok(!call.frames.some((f) => f.type === 'audio' && f.lineId === cap.lineId), 'no substitute audio');
  behaviour[ANDREW] = true; // Andrew recovers: same voice speaks next line
  await say(call, 'ek aur sawal hai mera');
  await waitFor(async () => call.frames.some((f) => f.type === 'audio'), 'Andrew audio after recovery');
  await listening(call.frames, 3);
  assert.ok(realAsked().every((a) => a.voice === ANDREW), `only Andrew ever asked, got ${realAsked().map((a) => a.voice)}`);
  assert.equal(groqSpeechHits, 0, 'Troy never asked');
  call.ws.close();
});

test('Andrew ok then fails: never Brian/Troy/device, caption silent', async () => {
  behaviour[ANDREW] = true;
  behaviour[BRIAN] = true;
  asked.length = 0;
  const call = await openCall();
  await listening(call.frames);
  await say(call, 'hello boss');
  await listening(call.frames, 2);
  behaviour[ANDREW] = false;
  await say(call, 'dusra sawal bhi hai');
  const cap = captions(call.frames).at(-1);
  assert.equal(cap.speak, undefined, 'locked voice failed: silent caption, no substitute voice');
  assert.ok(!realAsked().some((a) => a.voice === BRIAN), 'Brian never asked after Andrew locked');
  assert.equal(groqSpeechHits, 0, 'Troy never asked');
  await listening(call.frames, 3);
  behaviour[ANDREW] = true;
  call.ws.close();
});

test('a voice the user picked is never swapped (explicit Andrew pick, Andrew down)', async () => {
  behaviour[ANDREW] = false;
  behaviour[BRIAN] = true;
  asked.length = 0;
  const call = await openCall();
  await listening(call.frames);
  call.ws.send(JSON.stringify({ type: 'voice', voiceId: `edge:${ANDREW}` }));
  await say(call, 'hello boss');
  const cap = captions(call.frames).at(-1);
  assert.equal(cap.speak, undefined, 'picked voice failed: silent caption, not Brian/device');
  assert.ok(!realAsked().some((a) => a.voice === BRIAN), 'Brian never asked for a picked voice');
  behaviour[ANDREW] = true;
  await listening(call.frames, 2);
  call.ws.close();
});

test('ring opening: caption+audio before save, unique lineId on the saved copy', async () => {
  const result = await R.requestCall(user.user.id, { chatId, reason: 'Found a bug', update: 'I found a bug on the login page.', when: 'now' });
  assert.equal(result.delivered, 'ringing');
  await request.post(`/v1/rings/${result.ring.id}/answer`).set(auth(user.token)).send({});
  const call = await openCall({ ringId: result.ring.id, autoAck: false });
  await waitFor(async () => captions(call.frames).length >= 1, 'opening caption');
  const cap = captions(call.frames)[0];
  assert.equal(cap.text, 'I found a bug on the login page.');
  await waitFor(async () => call.frames.some((f) => f.type === 'audio' && f.lineId === cap.lineId), 'opening audio after instant caption');
  assert.ok(call.frames.some((f) => f.type === 'audio' && f.lineId === cap.lineId), 'opening audio with the caption lineId');
  assert.notEqual(cap.lineId, 'opening-line', 'no shared constant lineId');
  assert.ok(!(await messages()).some((m) => m.lineId === cap.lineId), 'opening not saved before it is spoken');
  call.ack();
  await waitFor(async () => (await messages()).some((m) => m.lineId === cap.lineId), 'opening saved with its lineId');
  call.ws.close();
});

test('idle check-in and idle bye: distinct lineIds, neither is the shared idle-line', async () => {
  const oldPrompt = config.CALL_IDLE_PROMPT_SEC;
  const oldHangup = config.CALL_IDLE_HANGUP_SEC;
  config.CALL_IDLE_PROMPT_SEC = 1;
  config.CALL_IDLE_HANGUP_SEC = 1;
  try {
    const call = await openCall();
    await waitFor(async () => call.frames.some((f) => f.type === 'end_call'), 'idle hang-up', 20000);
    const caps = captions(call.frames);
    assert.ok(caps.length >= 2, `check-in + bye spoken, got ${caps.length}`);
    const [checkIn, bye] = caps.slice(-2);
    assert.notEqual(checkIn.lineId, bye.lineId, 'check-in and bye are separate lines');
    assert.ok(!caps.some((c) => c.lineId === 'idle-line'), 'no shared idle-line id');
  } finally {
    config.CALL_IDLE_PROMPT_SEC = oldPrompt;
    config.CALL_IDLE_HANGUP_SEC = oldHangup;
  }
});

test('Safari mp4: Whisper gets turn.m4a from declared mime and from ftyp sniffing', async () => {
  sttFiles.length = 0;
  const call = await openCall();
  await listening(call.frames);
  const ftyp = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A '), Buffer.alloc(4000, 3)]);
  // Declared mp4 (what the client now sends from rec.mimeType).
  call.ws.send(ftyp);
  call.ws.send(JSON.stringify({ type: 'eot', uid: 'c6-mp4-1', mimeType: 'audio/mp4' }));
  await waitFor(async () => captions(call.frames).some((c) => c.role === 'assistant'), 'reply 1');
  await listening(call.frames, 2);
  // Lying/absent declared mime: the ftyp bytes still win over webm.
  call.ws.send(ftyp);
  call.ws.send(JSON.stringify({ type: 'eot', uid: 'c6-mp4-2', mimeType: 'audio/webm' }));
  await waitFor(async () => sttFiles.length >= 2, 'second transcription');
  assert.deepEqual(sttFiles.slice(0, 2), ['turn.m4a', 'turn.m4a'], 'mp4 never handed to Whisper as webm');
  call.ws.close();
});

test('barge-in after the first sentence: the partly-heard reply is saved, not dropped', async () => {
  const call = await openCall({ autoAck: false });
  await listening(call.frames);
  call.ws.send(JSON.stringify({ type: 'text', text: 'two sentences please' }));
  await waitFor(async () => captions(call.frames).length >= 1, 'first sentence caption');
  const first = captions(call.frames)[0];
  // User talks over B0SS and asks something else instead of acking playback.
  call.ws.send(JSON.stringify({ type: 'barge_in' }));
  call.ws.send(JSON.stringify({ type: 'text', text: 'ruko, pehle ye batao recon kya hai' }));
  await waitFor(async () => (await messages()).some((m) => m.lineId === first.lineId), 'partly-heard reply saved');
  const saved = (await messages()).filter((m) => m.lineId === first.lineId);
  assert.equal(saved.length, 1);
  assert.match(saved[0].content, /Pehli baat/, 'the heard reply is in the hunt');
  call.ack();
  await new Promise((r) => setTimeout(r, 500));
  call.ws.close();
});

test('teardown', async () => {
  await t.teardown();
  await Promise.all([new Promise((r) => edge.close(r)), new Promise((r) => stt.close(r))]);
});
