/**
 * Per-turn call language (Bhavesh, voice 2026-12-07 17:56 IST):
 * "Main jis language mein bolun, usi mein wo sune aur usi mein jawab de,
 * aur jisme switch karun usme ho jaye."
 *
 * Each spoken turn's reply language is the language of THAT turn — the
 * transcript's script/words first, then the language Whisper detected for
 * that turn's audio. Never the weighted vote over earlier turns, never the
 * saved language. A Hindi turn followed by an English turn is answered in
 * English, on that very turn.
 *
 * What was locking English into Hindi:
 *  - the STT style prompt followed the PREVIOUS turn's language, so after
 *    Hindi turns an English turn was transcribed with a Hindi prompt and
 *    came back in Hindi script;
 *  - the transcript's script could contradict Whisper's own detection (the
 *    prompt leaking into the script) with nothing to repair it;
 *  - the STT-detected language was dropped on the floor (transcribe
 *    returned text only), so a short/ambiguous turn fell back to the
 *    call's language so far.
 *
 * The mock STT server below simulates the prompt bias Whisper shows live:
 * an English turn transcribed with a Hindi prompt comes back in Devanagari
 * (detection still says 'english' — the audio is English), while an
 * English prompt returns the English words. The old code fails the
 * Hindi-then-English test; the new code passes it. Mock STT + mock LLM,
 * no real keys.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import WebSocket from 'ws';

const sttRequests = [];
let answers = null; // optional queue of { text, language }
const stt = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('latin1');
    const field = (name) => body.match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`))?.[1] ?? null;
    const prompt = field('prompt') ? Buffer.from(field('prompt'), 'latin1').toString('utf8') : null;
    sttRequests.push({ path: req.url, language: field('language'), prompt, hasFile: /name="file"; filename="turn\.webm"/.test(body) });
    // Which turn's audio is this? The test fills turn 1 with 0x01 bytes
    // and turn 2 with 0x02 bytes, so the server can tell them apart.
    const isTurn2 = body.includes('\u0002'.repeat(200));
    const out = answers?.length
      ? answers.shift()
      : isTurn2
        ? prompt?.includes('Okay, my name is')
          ? { text: 'hello there', language: 'english' }
          : { text: 'हेलो देयर, हाउ आर यू', language: 'english' } // Hindi prompt corrupted English audio into Devanagari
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
process.env.ADMIN_EMAILS = 'lang-switch-admin@example.com';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signupAdmin, base } = t;
const { transcribeAudio, promptLanguageFromLive, scriptMismatchLang } = await import('../src/services/stt.js');
const { turnLanguageFor, sttLanguageCode } = await import('../src/services/language.js');
let user;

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
  user = await signupAdmin('Lang Switcher', 'lang-switch-admin@example.com');
});

test('promptLanguageFromLive: this turn\'s live words pick the prompt language', () => {
  assert.equal(promptLanguageFromLive('मेरा नाम भावेश है', 'hi'), 'hi');
  assert.equal(promptLanguageFromLive('bhai mera report ka status batao', 'hi'), 'hinglish');
  assert.equal(promptLanguageFromLive('what is the status of my report', 'en'), 'en');
  assert.equal(promptLanguageFromLive('check my report', 'en'), 'en');
  assert.equal(promptLanguageFromLive('ok', 'en'), null, 'too short to tell: caller falls back');
  assert.equal(promptLanguageFromLive('', null), null);
  assert.equal(promptLanguageFromLive('haan', 'hi'), 'hinglish', 'one strong Hindi word in Latin is Hinglish, not English');
});

test('turnLanguageFor: the transcript rules, then Whisper\'s detection — never the saved language', () => {
  assert.deepEqual(turnLanguageFor({ text: 'What is the status of my report', sttLanguage: 'hindi' }), { code: 'en', name: 'English' });
  assert.deepEqual(turnLanguageFor({ text: 'मेरी रिपोर्ट का स्टेटस बताओ', sttLanguage: 'english' }), { code: 'hi', name: 'Hindi (Devanagari script)' });
  assert.deepEqual(turnLanguageFor({ text: 'bhai mera report ka status batao', sttLanguage: 'hindi' }), { code: 'hinglish', name: 'Hinglish (Hindi in Roman script, casual)' });
  assert.deepEqual(turnLanguageFor({ text: 'ok', sttLanguage: 'english' }), { code: 'en', name: 'English' });
  assert.deepEqual(turnLanguageFor({ text: 'ok', sttLanguage: 'hindi' }), { code: 'hinglish', name: 'Hinglish (Hindi in Roman script, casual)' });
  assert.equal(turnLanguageFor({ text: 'ok' }), null, 'nothing usable: the caller keeps the call language so far');
  assert.equal(turnLanguageFor({ text: '' }), null);
  assert.equal(sttLanguageCode('english'), 'en');
  assert.equal(sttLanguageCode('hindi'), 'hi');
  assert.equal(sttLanguageCode('en'), 'en');
  assert.equal(sttLanguageCode('nonsense-language'), null);
});

test('scriptMismatchLang: only a detection that contradicts the script', () => {
  assert.equal(scriptMismatchLang({ detected: 'english', text: 'मेरी रिपोर्ट बताओ' }), 'en');
  assert.equal(scriptMismatchLang({ detected: 'hindi', text: 'Check the status of my report' }), 'hi');
  assert.equal(scriptMismatchLang({ detected: 'hindi', text: 'bhai mera report ka status batao' }), null, 'Hinglish is Hindi detected in Latin: normal');
  assert.equal(scriptMismatchLang({ detected: 'english', text: 'Check my report' }), null);
  assert.equal(scriptMismatchLang({ detected: 'hindi', text: 'मेरी रिपोर्ट बताओ' }), null);
});

test('transcribeAudio repairs a transcript whose script contradicts Whisper\'s detection', async () => {
  sttRequests.length = 0;
  // English audio, Hindi prompt: Whisper detected English but wrote Devanagari.
  answers = [
    { text: 'मेरी रिपोर्ट का स्टेटस क्या है', language: 'english' },
    { text: 'What is the status of my report', language: 'english' },
  ];
  const out = await transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'hi' });
  assert.equal(out.text, 'What is the status of my report');
  assert.equal(out.language, 'english');
  assert.equal(sttRequests.length, 2, 'one repair transcription, then done');
  assert.equal(sttRequests[1].language, 'en');
  assert.match(sttRequests[1].prompt, /Okay, my name is/, 'the repair is prompted in the detected language');
  assert.equal(sttRequests[1].path, '/openai/v1/audio/transcriptions', 'a transcription, never a translation');

  // Mirror: Hindi audio, English prompt: Whisper detected Hindi but wrote English.
  sttRequests.length = 0;
  answers = [
    { text: 'Check the status of my report', language: 'hindi' },
    { text: 'मेरी रिपोर्ट का स्टेटस बताओ', language: 'hindi' },
  ];
  const mirror = await transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'en' });
  assert.equal(mirror.text, 'मेरी रिपोर्ट का स्टेटस बताओ');
  assert.equal(mirror.language, 'hindi');
  assert.equal(sttRequests.length, 2);
  assert.equal(sttRequests[1].language, 'hi');

  // Agreement: no second call.
  sttRequests.length = 0;
  answers = [{ text: 'मेरी रिपोर्ट का स्टेटस बताओ', language: 'hindi' }];
  const fine = await transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'hi' });
  assert.equal(fine.text, 'मेरी रिपोर्ट का स्टेटस बताओ');
  assert.equal(sttRequests.length, 1);
  answers = null;
});

test('transcribeAudio: an English turn is never retried as Hindi (turnHint)', async () => {
  sttRequests.length = 0;
  // Whisper mis-heard English as Spanish (a Hindi lookalike). The live
  // bubble already showed English, so the retry is English, not Hindi.
  answers = [
    { text: '¿Qué pasa?', language: 'spanish' },
    { text: 'What is happening', language: 'english' },
  ];
  const out = await transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'en', turnHint: 'en' });
  assert.equal(out.text, 'What is happening');
  assert.equal(sttRequests.length, 2);
  assert.equal(sttRequests[1].language, 'en');
  answers = null;
});

test('call: Hindi turn, then an English turn with no live words, gets an English reply', async () => {
  sttRequests.length = 0;
  const call = await request.post('/v1/calls').set(auth(user.token)).send({ voiceId: null });
  assert.equal(call.status, 201, JSON.stringify(call.body));
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  ws.on('message', (raw, isBinary) => {
    if (!isBinary) {
      const f = JSON.parse(raw.toString());
      frames.push(f);
      if (process.env.CALL_TEST_DEBUG) console.log('[ws]', f.type, JSON.stringify(f).slice(0, 160));
    }
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token: user.token, caps: ['playback', 'eot'] }));
  await waitFor(() => frames.some((f) => f.type === 'state' && f.state === 'listening'), 'listening');
  // Answer every playback ack the server waits for, so turns can finish.
  const acker = setInterval(() => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'playback', state: 'end' }));
  }, 150);
  const assistantReplies = () => frames.filter((f) => f.type === 'caption' && f.role === 'assistant');
  const sendTurn = async (fill, uid) => {
    for (let i = 0; i < 4; i += 1) ws.send(Buffer.alloc(30_000, fill));
    await new Promise((r) => setTimeout(r, 200));
    ws.send(JSON.stringify({ type: 'eot', uid }));
  };
  try {
  // Turn 1, Hindi (no live words: the server-STT path, like the live probe).
  await sendTurn(1, 'u-lang-1');
  const afterHindi = await waitFor(() => {
    const i = frames.findIndex((f) => f.type === 'caption' && f.role === 'assistant' && f.text.includes('ज़रूर'));
    return i === -1 ? null : i + 1; // slice start past the caption (0 is falsy for waitFor)
  }, 'Hindi reply to turn 1');
  await waitFor(() => frames.some((f) => f.type === 'lang' && f.code === 'hi'), 'recogniser switched to Hindi');
  // B0SS drops mic audio while it is speaking (its own voice would echo
  // back): only start turn 2 once it is listening again — a 'listening'
  // state after the reply caption, whenever it arrived.
  await waitFor(() => frames.slice(afterHindi).some((f) => f.type === 'state' && f.state === 'listening'), 'back to listening after turn 1');
  const firstTurnRequests = sttRequests.length;
  assert.ok(firstTurnRequests >= 1);

  // Turn 2, English audio, still no live words. The Hindi prompt would
  // corrupt it into Devanagari; the repair must bring back the English.
  await sendTurn(2, 'u-lang-2');
  const englishReply = await waitFor(() => assistantReplies().find((f) => f.text === 'Sure, I am on it.'), 'English reply to turn 2');
  assert.ok(englishReply, `turn 2 must be answered in English, got: ${JSON.stringify(assistantReplies().map((f) => f.text))}`);
  await waitFor(() => frames.some((f) => f.type === 'lang' && f.code === 'en'), 'recogniser switched back to English');
  // The repair ran (a second transcription for turn 2, forced English) —
  // and the first transcription of turn 2 was never forced to Hindi.
  const turn2 = sttRequests.slice(firstTurnRequests);
  assert.ok(turn2.length >= 2, `turn 2 needed the repair: ${JSON.stringify(turn2.map((r) => r.language))}`);
  assert.equal(turn2[0].language, null, 'no forced language on the first pass: Whisper detects it');
  assert.ok(turn2.some((r) => r.language === 'en'), 'the repair re-decodes as English');
  // Every spoken line carries one lineId, so the client types one line.
  const lineIds = assistantReplies().map((f) => f.lineId).filter(Boolean);
  assert.ok(lineIds.length >= 2, 'assistant captions carry a lineId');
  assert.equal(new Set(lineIds).size, 2, 'one line per turn');
  } finally {
    clearInterval(acker);
    try { ws.close(); } catch { /* already closed */ }
  }
});

test('call: Hindi turn, then an English turn the live bubble already shows, prompts in English', async () => {
  sttRequests.length = 0;
  const call = await request.post('/v1/calls').set(auth(user.token)).send({ voiceId: null });
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  ws.on('message', (raw, isBinary) => {
    if (!isBinary) {
      const f = JSON.parse(raw.toString());
      frames.push(f);
      if (process.env.CALL_TEST_DEBUG) console.log('[ws]', f.type, JSON.stringify(f).slice(0, 160));
    }
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token: user.token, caps: ['playback', 'eot'] }));
  await waitFor(() => frames.some((f) => f.type === 'state' && f.state === 'listening'), 'listening');
  const acker = setInterval(() => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'playback', state: 'end' }));
  }, 150);
  const assistantReplies = () => frames.filter((f) => f.type === 'caption' && f.role === 'assistant');
  try {
  // Turn 1, Hindi, live bubble in Devanagari.
  for (let i = 0; i < 4; i += 1) ws.send(Buffer.alloc(30_000, 1));
  await new Promise((r) => setTimeout(r, 200));
  ws.send(JSON.stringify({ type: 'eot', uid: 'u-live-1', live: 'मेरी रिपोर्ट का स्टेटस बताओ', liveLang: 'hi' }));
  const afterHindi = await waitFor(() => {
    const i = frames.findIndex((f) => f.type === 'caption' && f.role === 'assistant' && f.text.includes('ज़रूर'));
    return i === -1 ? null : i + 1; // slice start past the caption (0 is falsy for waitFor)
  }, 'Hindi reply to turn 1');
  assert.match(sttRequests[0].prompt, /हाँ भाई/, 'turn 1 prompted in Hindi');
  assert.equal(sttRequests[0].language, 'hi', 'Devanagari live bubble still forces Hindi');
  // B0SS drops mic audio while it is speaking: only start turn 2 once it
  // is listening again — a 'listening' state after the reply caption,
  // whenever it arrived.
  await waitFor(() => frames.slice(afterHindi).some((f) => f.type === 'state' && f.state === 'listening'), 'back to listening after turn 1');

  // Turn 2, English, live bubble already in English: the prompt must follow
  // THIS turn, not the Hindi the call was in — or Whisper writes Hindi.
  const before = sttRequests.length;
  for (let i = 0; i < 4; i += 1) ws.send(Buffer.alloc(30_000, 2));
  await new Promise((r) => setTimeout(r, 200));
  ws.send(JSON.stringify({ type: 'eot', uid: 'u-live-2', live: 'hello there', liveLang: 'en' }));
  await waitFor(() => sttRequests.length > before, 'second transcription');
  assert.match(sttRequests[before].prompt, /Okay, my name is/, 'turn 2 prompted in English, not the previous Hindi');
  assert.equal(sttRequests[before].language, null, 'English live words never force Hindi');
  const englishReply = await waitFor(() => assistantReplies().find((f) => f.text === 'Sure, I am on it.'), 'English reply to turn 2');
  assert.ok(englishReply);
  } finally {
    clearInterval(acker);
    try { ws.close(); } catch { /* already closed */ }
  }
});

test('teardown', async () => {
  await new Promise((r) => setTimeout(r, 800));
  await t.teardown();
  stt.close();
});
