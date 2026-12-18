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
const { clearVoicesCache, warmEdgeVoice, resetWarmEdgeVoice } = await import('../src/services/voice.js');
const R = await import('../src/services/ringing.js');
const { User } = await import('../src/db/models/account.js');

// Fake sidecar
let mode = 'ok';
const heard = [];
const warmups = []; // one entry per 'Hi.' warm-up request, whatever the mode
const sidecar = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    { const b = JSON.parse(body || '{}'); if (b.text === 'Hi.') warmups.push(1); else if (b.text) heard.push(b); } // the call-start warm-up 'Hi.' is not a reply
    if (mode === 'error') return res.writeHead(502).end('no');
    if (mode === 'flaky' && heard.filter((h) => h.text !== 'Hi.').length === 1) return res.writeHead(502).end('no'); // first reply fails fast (live: Edge close 1006), the retry works
    if (mode === 'slowfail' && heard.filter((h) => h.text !== 'Hi.').length === 1) return setTimeout(() => res.writeHead(502).end('no'), 6000); // first reply fails SLOWLY (live: close 1006 after ~11 s), the retry still works
    const send = () => res.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end(Buffer.alloc(2000, 7));
    if (mode === 'slow') setTimeout(send, 2500);
    else if (mode === 'slow5') setTimeout(send, 5000); // a cold Edge first byte (live: 4.7 s)
    else if (mode === 'slow10') setTimeout(send, 10000); // a very cold Edge first byte (live: 8.0 s)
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

test('warm-up: fires when cold, never beside/after a recent success', async () => {
  config.EDGE_TTS_URL = sidecarUrl;
  mode = 'ok';
  resetWarmEdgeVoice();
  warmups.length = 0;
  warmEdgeVoice();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(warmups.length, 1, 'first warm-up fires');
  warmEdgeVoice(); // within the 2-minute call-start gap: no second warm-up
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(warmups.length, 1, 'throttled');
  // 2026-12-18: a warm-up is a real connection to Microsoft. Firing one
  // during a call ran beside the reply's own synthesis and the parallel
  // burst from this IP got throttled (1006 after ~11.5 s; live first
  // audio 13-25 s). After a recent success the path is warm: no warm-up,
  // whatever the gap says.
  warmEdgeVoice({ minGapMs: 0 });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(warmups.length, 1, 'no warm-up after a recent success');
  warmEdgeVoice({ minGapMs: 15_000 });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(warmups.length, 1, 'still no warm-up');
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
  const deadline = Date.now() + 20000;
  while (!frames.some((f) => f.type === 'caption' && f.role === 'assistant') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  // Caption now arrives before synthesis (instant reply); slow/flaky
  // sidecars still owe the audio frame after it.
  if (mode.startsWith('slow') || mode === 'flaky') {
    while (!frames.some((f) => f.type === 'audio') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((r) => setTimeout(r, 200));
  ws.close();
  return frames;
}

test('on a call: Andrew audio by default; sidecar down -> caption WITHOUT speak (one fixed voice, no browser substitute)', async () => {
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
  assert.equal(fallback.speak, undefined, 'browser voice never substitutes the fixed server voice');
  assert.equal(fallback.text, 'B0SS again, 2026.');
  mode = 'ok';

  // A device voice the user picked wins: no server audio
  await request.patch('/v1/settings').set(auth(u.token)).send({ voiceId: 'device:Microsoft Mark' });
  heard.length = 0;
  frames = await callOpening(u.token, u.user.id, chatId, 'Device voice please.');
  assert.ok(!frames.some((f) => f.type === 'audio'));
  assert.equal(heard.length, 0);
});

test('on a call: a cold Edge first byte (5 s) still plays Andrew - the first sentence gets the 15 s floor', async () => {
  config.EDGE_TTS_URL = sidecarUrl;
  const u = await signup('Call Voice Cold');
  await User.updateOne({ _id: u.user.id }, { $set: { credits: 100000 } });
  const chatId = (await request.post('/v1/chats').set(auth(u.token)).send({})).body.id;

  // Live (2026-12-07): the cold first byte took 4.7 s and the old 4.5 s
  // budget aborted every first sentence, so every reply fell back to the
  // browser voice. A 5 s first byte must still come back as server audio.
  mode = 'slow5';
  heard.length = 0;
  const frames = await callOpening(u.token, u.user.id, chatId, 'B0SS here: the hunt is slow today.');
  assert.ok(frames.some((f) => f.type === 'audio' && f.mimeType === 'audio/mpeg'), 'server audio sent despite the 5 s first byte');
  const cap = frames.find((f) => f.type === 'caption' && f.role === 'assistant');
  assert.equal(cap.speak, undefined, 'no browser-voice fallback');
  mode = 'ok';
});

test('on a call: a very cold Edge first byte (10 s) still plays Andrew - the 15 s floor covers it', async () => {
  config.EDGE_TTS_URL = sidecarUrl;
  const u = await signup('Call Voice Very Cold');
  await User.updateOne({ _id: u.user.id }, { $set: { credits: 100000 } });
  const chatId = (await request.post('/v1/chats').set(auth(u.token)).send({})).body.id;

  // Live (2026-12-07): after the floor went from 4.5 s to 8 s, a Hindi reply
  // still fell back - the cold first byte took 8.0 s. A 10 s first byte must
  // still come back as server audio under the 15 s floor.
  mode = 'slow10';
  heard.length = 0;
  const frames = await callOpening(u.token, u.user.id, chatId, 'B0SS here: the hunt is slow today.');
  assert.ok(frames.some((f) => f.type === 'audio' && f.mimeType === 'audio/mpeg'), 'server audio sent despite the 10 s first byte');
  const cap = frames.find((f) => f.type === 'caption' && f.role === 'assistant');
  assert.equal(cap.speak, undefined, 'no browser-voice fallback');
  mode = 'ok';
});

test('on a call: a fast Edge failure (502 / connection closed) retries once and still plays Andrew', async () => {
  config.EDGE_TTS_URL = sidecarUrl;
  const u = await signup('Call Voice Flaky');
  await User.updateOne({ _id: u.user.id }, { $set: { credits: 100000 } });
  const chatId = (await request.post('/v1/chats').set(auth(u.token)).send({})).body.id;

  // Live (2026-12-07): the Edge service closed the connection before any
  // audio (close 1006) on a Hindi reply, so the first sentence fell back
  // to the browser voice even though the floor was 15 s. A fresh
  // connection usually works, so one quick retry must save the reply.
  mode = 'flaky';
  heard.length = 0;
  const frames = await callOpening(u.token, u.user.id, chatId, 'B0SS here: the hunt is slow today.');
  assert.ok(frames.some((f) => f.type === 'audio' && f.mimeType === 'audio/mpeg'), 'server audio sent after the retry');
  const cap = frames.find((f) => f.type === 'caption' && f.role === 'assistant');
  assert.equal(cap.speak, undefined, 'no browser-voice fallback');
  assert.equal(heard.filter((h) => h.text !== 'Hi.').length, 2, 'exactly one retry');
  mode = 'ok';
});

test('on a call: a slow Edge failure captions silently, no throttling retry', async () => {
  config.EDGE_TTS_URL = sidecarUrl;
  const u = await signup('Call Voice Slow Fail');
  await User.updateOne({ _id: u.user.id }, { $set: { credits: 100000 } });
  const chatId = (await request.post('/v1/chats').set(auth(u.token)).send({})).body.id;

  // 2026-12-18: a slow failure is Microsoft throttling this IP (1006
  // after ~11.5 s, measured on Oracle; sequential retries failed the
  // same way). Retrying at once doubles the silence and deepens the
  // throttle, so the turn captions silently (word-by-word, one fixed
  // voice never substituted) and the next turn tries fresh.
  mode = 'slowfail';
  heard.length = 0;
  const frames = await callOpening(u.token, u.user.id, chatId, 'B0SS here: the hunt is slow today.');
  const cap = frames.find((f) => f.type === 'caption' && f.role === 'assistant' && !f.pending);
  assert.ok(cap, 'caption still arrives');
  assert.equal(cap.silent, true, 'silent caption, no substitute voice');
  assert.equal(cap.speak, undefined, 'no browser-voice fallback');
  mode = 'ok';
});

test('on a call: user speaking does not warm beside a recent success', async () => {
  config.EDGE_TTS_URL = sidecarUrl;
  const u = await signup('Call Voice Rewarm');
  await User.updateOne({ _id: u.user.id }, { $set: { credits: 100000 } });
  const chatId = (await request.post('/v1/chats').set(auth(u.token)).send({})).body.id;

  // Live (2026-12-07, call_Vaw70d-ciu5HbvVk turn 1): the call-start
  // warm-up was 4 s old when the first reply was made, the 15 s gap
  // skipped the reply warm-up, and the first reply went out cold and
  // Microsoft closed the connection. A reply must warm again even
  // seconds after call start. (The ring opening does not warm - only a
  // user turn does, via respond() - so this test sends a real turn.)
  resetWarmEdgeVoice();
  warmups.length = 0;
  mode = 'ok';
  const { ring } = await R.requestCall(u.user.id, { chatId, reason: 'Test', update: false, when: 'now' });
  await request.post(`/v1/rings/${ring.id}/answer`).set(auth(u.token)).send({});
  const call = await request.post('/v1/calls').set(auth(u.token)).send({ ringId: ring.id });
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  ws.on('message', (raw, isBinary) => { if (!isBinary) frames.push(JSON.parse(raw.toString())); });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token: u.token }));
  // Wait for the ring opening to finish speaking before sending the turn.
  const openDeadline = Date.now() + 20000;
  while (!frames.some((f) => f.type === 'caption' && f.role === 'assistant') && Date.now() < openDeadline) await new Promise((r) => setTimeout(r, 100));
  const captionsBefore = frames.filter((f) => f.type === 'caption' && f.role === 'assistant').length;
  // Caption is instant now, so this test no longer takes >8 s to reach
  // user_speaking; reset the throttle stamp (not the count) so the
  // user-speaking warm-up is exercised deterministically, not by clock.
  resetWarmEdgeVoice();
  ws.send(JSON.stringify({ type: 'user_speaking' }));
  await new Promise((r) => setTimeout(r, 200));
  ws.send(JSON.stringify({ type: 'text', text: 'hello there' }));
  const deadline = Date.now() + 20000;
  while (frames.filter((f) => f.type === 'caption' && f.role === 'assistant').length <= captionsBefore && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 300));
  ws.close();
  assert.ok(frames.filter((f) => f.type === 'caption' && f.role === 'assistant').length > captionsBefore, 'assistant replied to the turn');
  // The opening just synthesized successfully, so the path is warm; a
  // user-speaking warm-up would only add a parallel connection and risk
  // IP throttling mid-call (2026-12-18).
  assert.ok(warmups.length <= 1, `no extra warm-up during the call (got ${warmups.length})`);
  mode = 'ok';
});

test('on a call: caption is instant (before slow TTS), exactly once, audio follows same line', async () => {
  config.EDGE_TTS_URL = sidecarUrl;
  const u = await signup('Call Voice Instant');
  await User.updateOne({ _id: u.user.id }, { $set: { credits: 100000 } });
  const chatId = (await request.post('/v1/chats').set(auth(u.token)).send({})).body.id;
  mode = 'slow'; // 2.5 s synthesis: caption must not wait for it
  heard.length = 0;
  const frames = await callOpening(u.token, u.user.id, chatId, 'B0SS here: instant caption please.');
  mode = 'ok';
  const caps = frames.filter((f) => f.type === 'caption' && f.role === 'assistant' && !f.pending);
  assert.equal(caps.length, 1, 'one confirmed caption, never re-typed');
  const pending = frames.filter((f) => f.type === 'caption' && f.pending);
  assert.equal(pending.length, 1, 'one instant pending caption');
  assert.ok(frames.indexOf(pending[0]) < frames.indexOf(caps[0]), 'pending precedes confirmed');
  const audioIdx = frames.findIndex((f) => f.type === 'audio');
  assert.ok(audioIdx > frames.indexOf(caps[0]), 'caption frame precedes audio frame');
  assert.equal(frames[audioIdx].lineId, caps[0].lineId, 'same line');
});

test('teardown', async () => {
  config.EDGE_TTS_URL = '';
  clearVoicesCache();
  sidecar.close();
  await t.teardown();
});

