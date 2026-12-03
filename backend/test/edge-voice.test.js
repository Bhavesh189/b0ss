/**
 * B0SS's default voice (Andrew Multilingual via the edge-tts sidecar) and the
 * speech-only pronunciation rules: "B0SS" -> "Boss", 0 -> "zero".
 * A fake sidecar (local HTTP server) answers ok / slow / error so the
 * fallback to the client voice is tested end to end.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import WebSocket from 'ws';
import { setup } from './helpers/setup.js';

const t = await setup();
const { request, auth, signup, base } = t;
const { config } = await import('../src/config/env.js');
const { pronounce, speakable } = await import('../src/services/speakable.js');
const { edgeSpeech, edgeVoiceFor } = await import('../src/services/edgeVoice.js');
const { clearVoicesCache } = await import('../src/services/voice.js');
const R = await import('../src/services/ringing.js');
const { User } = await import('../src/db/models/account.js');

// Fake sidecar
let mode = 'ok';
const heard = [];
const sidecar = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    { const b = JSON.parse(body || '{}'); if (b.text !== 'Hi.') heard.push(b); } // the call-start warm-up 'Hi.' is not a reply
    if (mode === 'error') return res.writeHead(502).end('no');
    const send = () => res.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end(Buffer.alloc(2000, 7));
    if (mode === 'slow') setTimeout(send, 2500);
    else send();
  });
});
await new Promise((r) => sidecar.listen(0, '127.0.0.1', r));
const sidecarUrl = `http://127.0.0.1:${sidecar.address().port}`;

test('rule: B0SS (any spelling) is spoken "Boss", before the zero rule', () => {
  for (const s of ['B0SS', 'b0ss', 'B-0-S-S', 'B 0 S S', 'BOSS', 'B.0.S.S']) assert.equal(pronounce(`I am ${s}.`), 'I am Boss.', s);
  assert.equal(pronounce('मैं B0SS हूँ', 'hi'), 'मैं Boss हूँ');
  assert.equal(pronounce('B0SS2'), 'B zero SS2', 'only the name on its own is the name');
});

test('rule: every 0 is "zero" (Hindi: ज़ीरो), also inside numbers and IDs; other digits untouched', () => {
  assert.equal(pronounce('0'), 'zero');
  assert.equal(pronounce('2026'), '2 zero 26');
  assert.equal(pronounce('Order 1005.'), 'Order 1 zero zero 5.');
  assert.equal(pronounce('10.0.0.1'), '1 zero.zero.zero.1');
  assert.equal(pronounce('P0 bug'), 'P zero bug');
  assert.equal(pronounce('2050 में', 'hi'), '2 ज़ीरो 5 ज़ीरो में');
  assert.equal(pronounce('कोड ० है', 'hi'), 'कोड ज़ीरो है', 'Devanagari zero too');
  assert.equal(pronounce('saal 2030', 'hinglish'), 'saal 2 zero 3 zero');
  assert.doesNotMatch(pronounce('2020 में शून्य नहीं', 'hi'), /0/);
  // speakable (every spoken line) applies both
  assert.equal(speakable('**B0SS** found 10 bugs', 'en'), 'Boss found 1 zero bugs');
});

test('which voice the server speaks with: Andrew for everyone by default; a user pick wins', () => {
  config.EDGE_TTS_URL = '';
  assert.equal(edgeVoiceFor(null), null, 'off without the sidecar');
  config.EDGE_TTS_URL = sidecarUrl;
  assert.equal(edgeVoiceFor(null), 'en-US-AndrewMultilingualNeural');
  assert.equal(edgeVoiceFor('edge:en-US-AndrewMultilingualNeural'), 'en-US-AndrewMultilingualNeural');
  assert.equal(edgeVoiceFor('device:Microsoft Mark'), null);
  assert.equal(edgeVoiceFor('kokoro:am_michael'), null);
});

test('edgeSpeech: mp3 on success; null on error or when slower than the timeout (fallback)', async () => {
  config.EDGE_TTS_URL = sidecarUrl;
  mode = 'ok';
  heard.length = 0;
  const ok = await edgeSpeech('B0SS here, 404 found', { lang: 'en' });
  assert.equal(ok.mimeType, 'audio/mpeg');
  assert.equal(ok.buffer.length, 2000);
  assert.equal(heard[0].text, 'Boss here, 4 zero 4 found', 'the sidecar gets the spoken version');
  assert.equal(heard[0].voice, 'en-US-AndrewMultilingualNeural');
  mode = 'error';
  assert.equal(await edgeSpeech('hello'), null);
  mode = 'slow';
  const started = Date.now();
  assert.equal(await edgeSpeech('hello', { timeoutMs: 500 }), null);
  assert.ok(Date.now() - started < 2000, 'gives up at the timeout');
  mode = 'ok';
});

test('voices list: "B0SS (Andrew)" first; Play sample (POST /tts) works through the sidecar', async () => {
  config.EDGE_TTS_URL = sidecarUrl;
  clearVoicesCache();
  const u = await signup('Voice Tester');
  const list = await request.get('/v1/voices').set(auth(u.token));
  assert.equal(list.status, 200);
  assert.equal(list.body.ttsAvailable, true);
  assert.equal(list.body.items[0].id, 'edge:en-US-AndrewMultilingualNeural');
  assert.equal(list.body.items[0].name, 'B0SS (Andrew)');
  assert.equal(list.body.items[0].isDefault, true);
  heard.length = 0;
  const tts = await request.post('/v1/tts').set(auth(u.token)).send({ voiceId: 'edge:en-US-AndrewMultilingualNeural', text: "Hi, I'm B0SS. Version 2.0" });
  assert.equal(tts.status, 200);
  assert.match(tts.headers['content-type'], /audio\/mpeg/);
  assert.equal(heard[0].text, "Hi, I'm Boss. Version 2.zero");
  mode = 'error';
  const failed = await request.post('/v1/tts').set(auth(u.token)).send({ voiceId: 'edge:en-US-AndrewMultilingualNeural', text: 'hello' });
  assert.equal(failed.status, 503, 'the browser then plays its own voice');
  mode = 'ok';
  const other = await request.post('/v1/tts').set(auth(u.token)).send({ voiceId: 'edge:en-US-SomeoneElseNeural', text: 'hello' });
  assert.equal(other.status, 503, 'only the configured voice');
});

async function callOpening(token, userId, chatId, update) {
  const { ring } = await R.requestCall(userId, { chatId, reason: 'Test', update, when: 'now' });
  await request.post(`/v1/rings/${ring.id}/answer`).set(auth(token)).send({});
  const call = await request.post('/v1/calls').set(auth(token)).send({ ringId: ring.id });
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  ws.on('message', (raw, isBinary) => { if (!isBinary) frames.push(JSON.parse(raw.toString())); });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token }));
  const deadline = Date.now() + 8000;
  while (!frames.some((f) => f.type === 'caption' && f.role === 'assistant') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 200));
  ws.close();
  return frames;
}

test('on a call: Andrew audio by default; sidecar down -> caption with speak:true (client voice), same rules', async () => {
  config.EDGE_TTS_URL = sidecarUrl;
  const u = await signup('Call Voice');
  await User.updateOne({ _id: u.user.id }, { $set: { credits: 100000 } });
  const chatId = (await request.post('/v1/chats').set(auth(u.token)).send({})).body.id;

  mode = 'ok';
  heard.length = 0;
  let frames = await callOpening(u.token, u.user.id, chatId, 'B0SS here: found 10 bugs.');
  assert.ok(frames.some((f) => f.type === 'audio' && f.mimeType === 'audio/mpeg'), 'server audio sent');
  const cap = frames.find((f) => f.type === 'caption' && f.role === 'assistant');
  assert.equal(cap.text, 'B0SS here: found 10 bugs.', 'caption unchanged');
  assert.equal(cap.speak, undefined);
  assert.equal(heard[0].text, 'Boss here: found 1 zero bugs.');

  mode = 'error';
  frames = await callOpening(u.token, u.user.id, chatId, 'B0SS again, 2026.');
  assert.ok(!frames.some((f) => f.type === 'audio'), 'no server audio');
  const fallback = frames.find((f) => f.type === 'caption' && f.role === 'assistant');
  assert.equal(fallback.speak, true, 'the client speaks it with its own voice');
  assert.equal(fallback.text, 'B0SS again, 2026.');
  assert.equal(fallback.say, 'Boss again, 2 zero 26.');
  mode = 'ok';

  // A device voice the user picked wins: no server audio
  await request.patch('/v1/settings').set(auth(u.token)).send({ voiceId: 'device:Microsoft Mark' });
  heard.length = 0;
  frames = await callOpening(u.token, u.user.id, chatId, 'Device voice please.');
  assert.ok(!frames.some((f) => f.type === 'audio'));
  assert.equal(heard.length, 0);
});

test('teardown', async () => {
  config.EDGE_TTS_URL = '';
  clearVoicesCache();
  sidecar.close();
  await t.teardown();
});
