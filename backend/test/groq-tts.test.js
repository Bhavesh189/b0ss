/**
 * Groq TTS for English call replies (Bhavesh, voice 2026-12-07 19:32 IST):
 * Groq listens (Whisper, already live) and Groq speaks for ENGLISH replies —
 * the male Troy voice (Orpheus). Hindi stays Andrew/Brian (Edge TTS): Groq
 * TTS speaks English + Arabic only, no Hindi.
 *
 * Model/voice re-verified from Groq's own docs 2026-12-07 ~19:45 IST
 * (console.groq.com/docs/text-to-speech): canopylabs/orpheus-v1-english,
 * voice troy, POST https://api.groq.com/openai/v1/audio/speech, input max
 * 200 chars, response_format wav (the only supported format).
 *
 * Rules under test (each fails on the old code, which has no Groq TTS):
 *  - (callfix-v2) calls NEVER call Groq TTS: Troy is disabled on calls,
 *    English replies speak via Edge Andrew like every other turn;
 *  - a Hindi reply never calls Groq (Edge Andrew/Brian speaks instead);
 *  - a reply over 200 chars is chunked at sentence boundaries, <=200 each,
 *    spoken in order, exactly once (groqTts module unit tests);
 *  - when the 100-request daily cap is used up, English falls back to Edge;
 *  - a voice the user picked is never swapped for another voice;
 *  - a Groq failure is irrelevant on calls: Edge speaks the whole line.
 * Mock STT + mock LLM + stubbed Groq/Edge fetch; no real keys, no Meta credit.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import WebSocket from 'ws';

const LONG_REPLY =
  'Sure, I can check that program for you in detail. First I will look at the scope and the assets listed there, then I will run a quick recon pass to map the attack surface and list the interesting endpoints. After that I will test the most promising endpoints one by one and report anything I find right away in the chat, so you can review each finding as it comes in.';

// --- mock STT server (Groq-shaped): fill byte picks the turn's transcript ---
const sttRequests = [];
const stt = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('latin1');
    sttRequests.push({ path: req.url });
    const isEnglish = body.includes('\u0002'.repeat(200));
    const isLong = body.includes('\u0003'.repeat(200));
    const out = isLong
      ? { text: 'please give me a long english reply about the bug report', language: 'english' }
      : isEnglish
        ? { text: 'hello there', language: 'english' }
        : { text: 'मेरी रिपोर्ट का स्टेटस बताओ', language: 'hindi' };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(out));
  });
});
await new Promise((r) => stt.listen(0, '127.0.0.1', r));
process.env.STT_PROVIDER = 'openai';
process.env.STT_BASE_URL = `http://127.0.0.1:${stt.address().port}/openai/v1`;
process.env.STT_API_KEY = 'test-only-not-a-real-key';
process.env.STT_MODEL = 'whisper-large-v3';
process.env.ADMIN_EMAILS = 'troy-admin@example.com';

// NB: config loads at first import and freezes process.env, so setup()
// (which starts the in-memory Mongo and sets MONGODB_URI) must run BEFORE
// any import of env.js / the services — importing them above breaks the
// harness with "MONGODB_URI is not set".
const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signupAdmin, base } = t;
const { config } = await import('../src/config/env.js');
const G = await import('../src/services/groqTts.js');
const E = await import('../src/services/edgeVoice.js');
let user;

// --- stubbed Groq + Edge fetches (recorded, no real HTTP) ---
const groqRequests = [];
let groqBehaviour = { ok: true, status: 200 };
G.setGroqTtsFetch(async (url, opts) => {
  const body = JSON.parse(String(opts?.body ?? '{}'));
  groqRequests.push({ url, ...body });
  if (!groqBehaviour.ok) return { ok: false, status: groqBehaviour.status, headers: { get: () => null }, arrayBuffer: async () => Buffer.alloc(0) };
  return { ok: true, status: 200, headers: { get: (n) => (String(n).toLowerCase() === 'content-type' ? 'audio/wav' : null) }, arrayBuffer: async () => Buffer.alloc(4000, 7) };
});
const edgeRequests = [];
E.setEdgeFetch(async (url, opts) => {
  const body = JSON.parse(String(opts?.body ?? '{}'));
  edgeRequests.push({ url, ...body });
  return { ok: true, status: 200, headers: { get: () => 'audio/mpeg' }, arrayBuffer: async () => Buffer.alloc(2000, 1) };
});
config.EDGE_TTS_URL = 'http://127.0.0.1:1/edge-tts-stubbed';
config.EDGE_TTS_VOICE = 'en-US-AndrewMultilingualNeural';
config.EDGE_TTS_FALLBACK_VOICE = 'en-US-BrianMultilingualNeural';
config.EDGE_TTS_HEDGE_MS = 4000;

async function waitFor(fn, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('setup', async () => {
  user = await signupAdmin('Troy Tester', 'troy-admin@example.com');
});

// ---------------------------------------------------------------------------
// Unit: chunking
// ---------------------------------------------------------------------------

test('chunkForGroqTts: short text is one chunk, exact 200 stays whole', () => {
  assert.deepEqual(G.chunkForGroqTts('Sure, I am on it.'), ['Sure, I am on it.']);
  assert.deepEqual(G.chunkForGroqTts(''), []);
  assert.deepEqual(G.chunkForGroqTts('   '), []);
  const exact = `${'a'.repeat(196)} end.`; // 201 chars incl. the space? no: 196 + 1 + 4 = 201
  assert.ok(exact.length === 201);
  assert.equal(G.chunkForGroqTts(exact).length, 2, 'one char over the limit splits');
  const atLimit = 'x'.repeat(200);
  assert.deepEqual(G.chunkForGroqTts(atLimit), [atLimit], 'exactly 200 chars is one chunk');
});

test('chunkForGroqTts: sentences pack into <=200 chunks, never split mid-sentence', () => {
  const chunks = G.chunkForGroqTts(LONG_REPLY);
  assert.ok(chunks.length >= 2 && chunks.length <= 4, `expected 2-4 chunks, got ${chunks.length}: ${JSON.stringify(chunks)}`);
  for (const c of chunks) assert.ok(c.length <= 200, `chunk over 200: ${c.length} ${JSON.stringify(c)}`);
  assert.equal(chunks.join(' '), LONG_REPLY, 'joining the chunks gives the reply back');
  // Every chunk ends at a sentence or clause boundary, never mid-word.
  for (const c of chunks.slice(0, -1)) assert.match(c, /[.!?,;:]\s*$/, `chunk must end at a boundary: ${JSON.stringify(c)}`);
});

test('chunkForGroqTts: one 250-char sentence splits at commas, then words', () => {
  const sentence = `First I will check ${'the scope, the assets, the endpoints, the forms, the headers, the cookies, the tokens, the redirects, the errors, the versions, the plugins, the backups, the logs, the admin panels, the uploads, the search, the filters, and the sessions'} one by one.`;
  assert.ok(sentence.length > 200);
  const chunks = G.chunkForGroqTts(sentence);
  assert.ok(chunks.length >= 2);
  for (const c of chunks) assert.ok(c.length <= 200, `chunk over 200: ${c.length}`);
  assert.equal(chunks.join(' '), sentence.replace(/\s+/g, ' '));
});

test('chunkForGroqTts: a single word over 200 chars is hard-sliced, never over the limit', () => {
  const word = 'x'.repeat(450);
  const chunks = G.chunkForGroqTts(word);
  assert.equal(chunks.length, 3);
  for (const c of chunks) assert.ok(c.length <= 200);
  assert.equal(chunks.join(''), word);
});

// ---------------------------------------------------------------------------
// Unit: one Groq request + the daily cap
// ---------------------------------------------------------------------------

test('groqSpeech: posts the verified model + Troy voice as wav, counts the request', async () => {
  G.resetGroqTtsUsage();
  groqRequests.length = 0;
  const audio = await G.groqSpeech('Hello there.');
  assert.ok(audio, 'audio expected');
  assert.equal(audio.mimeType, 'audio/wav');
  assert.equal(audio.voice, 'troy');
  assert.ok(audio.buffer.length >= 200);
  assert.equal(groqRequests.length, 1);
  assert.equal(groqRequests[0].model, 'canopylabs/orpheus-v1-english');
  assert.equal(groqRequests[0].voice, 'troy');
  assert.equal(groqRequests[0].response_format, 'wav');
  assert.equal(groqRequests[0].input, 'Hello there.');
  assert.match(groqRequests[0].url, /\/audio\/speech$/);
  assert.equal(G.groqTtsUsageToday().used, 1);
  assert.equal(G.groqTtsAvailable(), true);
});

test('groqSpeech: input over 200 chars is sliced, never sent long', async () => {
  G.resetGroqTtsUsage();
  groqRequests.length = 0;
  await G.groqSpeech('y'.repeat(250));
  assert.equal(groqRequests[0].input.length, 200);
});

test('groqSpeech: 429 rests Groq for a while, then the caller falls back', async () => {
  G.resetGroqTtsUsage();
  groqRequests.length = 0;
  groqBehaviour = { ok: false, status: 429 };
  assert.equal(await G.groqSpeech('Hello.'), null);
  assert.equal(G.groqTtsAvailable(), false, 'a 429 rests Groq: the next reply must use Edge, not hammer it');
  groqBehaviour = { ok: true, status: 200 };
  assert.equal(await G.groqSpeech('Hello.'), null, 'still resting right after the 429');
  G.resetGroqTtsUsage();
  assert.equal(G.groqTtsAvailable(), true);
});

test('groqSpeech: a 400 (e.g. model_terms_required) rests Groq like a 429 — no cap burn on a failure that will not clear', async () => {
  G.resetGroqTtsUsage();
  groqRequests.length = 0;
  groqBehaviour = { ok: false, status: 400 };
  assert.equal(await G.groqSpeech('Hello.'), null);
  assert.equal(G.groqTtsUsageToday().used, 1, 'the failed request still counts once');
  assert.equal(G.groqTtsAvailable(), false, 'a 400 rests Groq: the next reply must use Edge, not retry into the 100/day cap');
  groqBehaviour = { ok: true, status: 200 };
  assert.equal(await G.groqSpeech('Hello.'), null, 'still resting right after the 400');
  assert.equal(groqRequests.length, 1, 'no second request was sent while resting');
  G.resetGroqTtsUsage();
  assert.equal(G.groqTtsAvailable(), true);
});

test('groqSpeech: a 500 is a null (caller falls back), unconfigured is a null', async () => {
  G.resetGroqTtsUsage();
  groqBehaviour = { ok: false, status: 500 };
  assert.equal(await G.groqSpeech('Hello.'), null);
  groqBehaviour = { ok: true, status: 200 };
  const savedKey = config.STT_API_KEY;
  config.STT_API_KEY = '';
  assert.equal(G.groqTtsConfigured(), false, 'no key, no Groq TTS');
  assert.equal(await G.groqSpeech('Hello.'), null);
  config.STT_API_KEY = savedKey;
  assert.equal(G.groqTtsConfigured(), true);
  G.resetGroqTtsUsage();
});

test('daily cap: 100 requests, then Groq is unavailable for the rest of the day', async () => {
  G.resetGroqTtsUsage();
  groqRequests.length = 0;
  for (let i = 0; i < 100; i += 1) {
    const audio = await G.groqSpeech('Hi.');
    assert.ok(audio, `request ${i + 1} should succeed`);
  }
  assert.equal(G.groqTtsUsageToday().used, 100);
  assert.equal(G.groqTtsUsageToday().remaining, 0);
  assert.equal(G.groqTtsAvailable(), false);
  assert.equal(await G.groqSpeech('Hi.'), null, 'over the cap: no 101st request is ever sent');
  assert.equal(groqRequests.length, 100, 'the 101st request was never made');
  G.resetGroqTtsUsage();
});

// ---------------------------------------------------------------------------
// Live call path (mock STT + mock LLM, stubbed Groq/Edge)
// ---------------------------------------------------------------------------

async function openCall({ voiceFrame = null } = {}) {
  const call = await request.post('/v1/calls').set(auth(user.token)).send({ voiceId: null });
  assert.equal(call.status, 201, JSON.stringify(call.body));
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  ws.on('message', (raw, isBinary) => {
    if (!isBinary) {
      const f = JSON.parse(raw.toString());
      frames.push(f);
      if (process.env.CALL_TEST_DEBUG) console.log('[ws]', f.type, JSON.stringify(f).slice(0, 200));
    }
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token: user.token, caps: ['playback', 'eot'] }));
  await waitFor(() => frames.some((f) => f.type === 'state' && f.state === 'listening'), 'listening');
  if (voiceFrame) ws.send(JSON.stringify({ type: 'voice', voiceId: voiceFrame }));
  const acker = setInterval(() => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'playback', state: 'end' }));
  }, 150);
  const close = () => {
    clearInterval(acker);
    try { ws.close(); } catch { /* already closed */ }
  };
  return { ws, frames, close };
}

async function sendTurn(ws, fill, uid) {
  for (let i = 0; i < 4; i += 1) ws.send(Buffer.alloc(30_000, fill));
  await new Promise((r) => setTimeout(r, 200));
  ws.send(JSON.stringify({ type: 'eot', uid }));
}

test('call: an English reply speaks via Edge Andrew — Groq Troy is disabled on calls (callfix-v2)', async () => {
  G.resetGroqTtsUsage();
  groqRequests.length = 0;
  edgeRequests.length = 0;
  const { ws, frames, close } = await openCall();
  try {
    groqRequests.length = 0;
    edgeRequests.length = 0;
    await sendTurn(ws, 2, 'u-troy-1');
    const reply = await waitFor(
      () => frames.find((f) => f.type === 'caption' && f.role === 'assistant' && f.text === 'Sure, I am on it.'),
      'English reply to turn 1',
    );
    assert.ok(reply);
    assert.notEqual(reply.speak, true, 'server audio was sent: the client must not speak the caption itself');
    // Troy is disabled on calls: Bhavesh's fixed voice is Andrew, and Troy
    // only fired on English turns, flipping the voice mid-conversation.
    assert.equal(groqRequests.length, 0, `Groq TTS must never be called on a call, got ${groqRequests.length}`);
    await waitFor(() => frames.some((f) => f.type === 'audio'), 'audio frames');
    const audioFrames = frames.filter((f) => f.type === 'audio');
    assert.ok(audioFrames.length >= 1, 'audio frames must arrive');
    assert.equal(audioFrames[0].mimeType, 'audio/mpeg', 'the English reply is Edge mp3, not Groq wav');
    assert.equal(audioFrames.at(-1).last, true, 'the last frame closes the line');
    const replyEdge = edgeRequests.filter((r) => r.text !== 'Hi.');
    assert.ok(replyEdge.some((r) => r.text === 'Sure, I am on it.'), 'Edge speaks the English reply');
    assert.ok(replyEdge.every((r) => r.voice === 'en-US-AndrewMultilingualNeural'), 'one voice: Andrew');
    await waitFor(() => frames.slice(frames.indexOf(reply)).some((f) => f.type === 'state' && f.state === 'listening'), 'back to listening');
  } finally {
    close();
  }
});

test('call: a Hindi reply never calls Groq — Edge speaks it', async () => {
  G.resetGroqTtsUsage();
  groqRequests.length = 0;
  edgeRequests.length = 0;
  const { ws, frames, close } = await openCall();
  try {
    await sendTurn(ws, 1, 'u-troy-2');
    const reply = await waitFor(
      () => frames.find((f) => f.type === 'caption' && f.role === 'assistant' && f.text.includes('ज़रूर')),
      'Hindi reply',
    );
    assert.ok(reply);
    assert.equal(groqRequests.length, 0, 'Groq TTS speaks no Hindi: it must never be called for a Hindi reply');
    const replyEdge = edgeRequests.filter((r) => r.text !== 'Hi.');
    assert.ok(replyEdge.length >= 1, 'Edge must speak the Hindi reply');
    assert.equal(replyEdge[0].voice, 'en-US-AndrewMultilingualNeural', 'Hindi stays on the default Andrew voice');
    await waitFor(() => frames.some((f) => f.type === 'audio'), 'audio frames');
    const audioFrames = frames.filter((f) => f.type === 'audio');
    assert.ok(audioFrames.length >= 1);
    assert.equal(audioFrames[0].mimeType, 'audio/mpeg', 'the Hindi audio is Edge mp3');
    await waitFor(() => frames.slice(frames.indexOf(reply)).some((f) => f.type === 'state' && f.state === 'listening'), 'back to listening');
  } finally {
    close();
  }
});

test('call: a long English reply is spoken by Edge in order, exactly once — Groq never called', async () => {
  G.resetGroqTtsUsage();
  groqRequests.length = 0;
  edgeRequests.length = 0;
  const { ws, frames, close } = await openCall();
  try {
    await sendTurn(ws, 3, 'u-troy-3');
    const captions = await waitFor(() => {
      const got = frames.filter((f) => f.type === 'caption' && f.role === 'assistant' && !f.pending);
      const joined = got.map((f) => f.text).join(' ');
      return joined === LONG_REPLY ? got : null;
    }, 'full long reply captioned');
    assert.ok(captions.length >= 1);
    // The caption is the full reply, once (first sentence + rest, one lineId).
    assert.equal(new Set(captions.map((f) => f.lineId)).size, 1, 'one line, one lineId');
    assert.equal(groqRequests.length, 0, `Groq TTS is disabled on calls, got ${groqRequests.length} requests`);
    await waitFor(() => frames.some((f) => f.type === 'audio' && f.last), 'audio frames complete');
    const audioFrames = frames.filter((f) => f.type === 'audio');
    assert.ok(audioFrames.length >= 2, 'audio must arrive for the line');
    assert.ok(audioFrames.every((f) => f.mimeType === 'audio/mpeg'), 'all Edge mp3');
    // Frames arrive in part order and the line is closed by a last frame.
    // (Exact chunk count is not asserted: chunk sizing changed 2026-12-18
    // so the first chunk plays long enough to cover the next synthesis.)
    assert.equal(audioFrames.at(-1).last, true, 'last frame closes the line');
    const replyEdge = edgeRequests.filter((r) => r.text !== 'Hi.');
    assert.ok(replyEdge.length >= 1, 'Edge speaks the long reply');
    assert.ok(replyEdge.every((r) => r.voice === 'en-US-AndrewMultilingualNeural'), 'one voice for the whole reply: Andrew');
  } finally {
    close();
  }
});

test('call: at the daily cap, an English reply falls back to Edge (never hard-fails)', async () => {
  G.resetGroqTtsUsage();
  groqRequests.length = 0;
  for (let i = 0; i < 100; i += 1) await G.groqSpeech('Hi.');
  assert.equal(G.groqTtsAvailable(), false);
  groqRequests.length = 0;
  edgeRequests.length = 0;
  const { ws, frames, close } = await openCall();
  try {
    await sendTurn(ws, 2, 'u-troy-4');
    const reply = await waitFor(
      () => frames.find((f) => f.type === 'caption' && f.role === 'assistant' && f.text === 'Sure, I am on it.'),
      'English reply at the cap',
    );
    assert.ok(reply, 'the reply still arrives at the cap');
    assert.equal(groqRequests.length, 0, 'no Groq request at the cap');
    const replyEdge = edgeRequests.filter((r) => r.text !== 'Hi.');
    assert.ok(replyEdge.some((r) => r.text === 'Sure, I am on it.'), 'Edge speaks the reply instead');
    await waitFor(() => frames.some((f) => f.type === 'audio'), 'audio frames');
    const audioFrames = frames.filter((f) => f.type === 'audio');
    assert.ok(audioFrames.length >= 1);
    assert.equal(audioFrames[0].mimeType, 'audio/mpeg');
  } finally {
    close();
    G.resetGroqTtsUsage();
  }
});

test('call: a voice the user picked is never swapped', async () => {
  G.resetGroqTtsUsage();
  groqRequests.length = 0;
  edgeRequests.length = 0;
  const { ws, frames, close } = await openCall({ voiceFrame: 'edge:en-US-BrianMultilingualNeural' });
  try {
    await sendTurn(ws, 2, 'u-troy-5');
    const reply = await waitFor(
      () => frames.find((f) => f.type === 'caption' && f.role === 'assistant' && f.text === 'Sure, I am on it.'),
      'English reply with a picked voice',
    );
    assert.ok(reply);
    assert.equal(groqRequests.length, 0, 'a picked voice wins: Groq must not be called');
    const replyEdge = edgeRequests.filter((r) => r.text !== 'Hi.');
    assert.ok(replyEdge.some((r) => r.voice === 'en-US-BrianMultilingualNeural'), `Brian must speak, got ${JSON.stringify(replyEdge.map((r) => r.voice))}`);
  } finally {
    close();
  }
});

test('call: Groq failing is irrelevant on calls — English replies never call Groq, Edge speaks the whole line', async () => {
  G.resetGroqTtsUsage();
  groqRequests.length = 0;
  edgeRequests.length = 0;
  // Groq down entirely: the call must not notice — it never asks Groq.
  G.setGroqTtsFetch(async (url, opts) => {
    const body = JSON.parse(String(opts?.body ?? '{}'));
    groqRequests.push({ url, ...body });
    return { ok: false, status: 500, headers: { get: () => null }, arrayBuffer: async () => Buffer.alloc(0) };
  });
  const { ws, frames, close } = await openCall();
  try {
    await sendTurn(ws, 3, 'u-troy-6');
    const captions = await waitFor(() => {
      const got = frames.filter((f) => f.type === 'caption' && f.role === 'assistant' && !f.pending);
      return got.map((f) => f.text).join(' ') === LONG_REPLY ? got : null;
    }, 'full long reply captioned despite the Groq failure');
    assert.ok(captions.length >= 1);
    assert.equal(groqRequests.length, 0, 'Groq is never called on a call, even when it would fail');
    await waitFor(() => frames.some((f) => f.type === 'audio'), 'audio frames');
    const audioFrames = frames.filter((f) => f.type === 'audio');
    assert.ok(audioFrames.length >= 2, 'audio must arrive for the line');
    assert.ok(audioFrames.every((f) => f.mimeType === 'audio/mpeg'), 'the whole line is Edge mp3');
    const replyEdge = edgeRequests.filter((r) => r.text !== 'Hi.');
    assert.ok(replyEdge.length >= 1, 'Edge speaks the whole line');
  } finally {
    close();
    G.setGroqTtsFetch(async (url, opts) => {
      const body = JSON.parse(String(opts?.body ?? '{}'));
      groqRequests.push({ url, ...body });
      return { ok: true, status: 200, headers: { get: () => 'audio/wav' }, arrayBuffer: async () => Buffer.alloc(4000, 7) };
    });
    G.resetGroqTtsUsage();
  }
});

test('teardown', async () => {
  await new Promise((r) => setTimeout(r, 800));
  await t.teardown();
  stt.close();
});
