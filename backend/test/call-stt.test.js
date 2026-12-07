/**
 * Call listening, server side (Bhavesh 2026-12-03):
 *  - OpenAI-compatible Whisper STT (STT_PROVIDER=openai): one multipart
 *    /audio/transcriptions request per finished turn, NEVER /translations, no
 *    forced language (auto-detect), Hinglish/Hindi style prompt from the
 *    user's usual language; the transcript is used exactly as returned
 *    (Devanagari stays Devanagari, Hinglish stays Latin);
 *  - Hindi written in Urdu script is decoded again as Hindi for Hindi users;
 *  - silence hallucinations on tiny clips are dropped;
 *  - a full call: eot -> transcript in the spoken script -> caption + saved;
 *  - the spoken text never reads links / code / markdown (speakable);
 *  - the server tells the client which language to listen in ({type:'lang'}).
 * Mock STT + mock LLM, no real keys.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import WebSocket from 'ws';

const sttRequests = [];
let nextAnswer = { text: 'मुझे मेरी रिपोर्ट का स्टेटस बताओ', language: 'hindi' };
let answers = null; // optional queue
const stt = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('latin1');
    const field = (name) => body.match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`))?.[1] ?? null;
    sttRequests.push({ path: req.url, auth: req.headers.authorization, model: field('model'), format: field('response_format'), language: field('language'), prompt: field('prompt') ? Buffer.from(field('prompt'), 'latin1').toString('utf8') : null, hasFile: /name="file"; filename="turn\.webm"/.test(body) });
    const out = answers?.length ? answers.shift() : nextAnswer;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(out));
  });
});
await new Promise((r) => stt.listen(0, '127.0.0.1', r));
process.env.STT_PROVIDER = 'openai';
process.env.STT_BASE_URL = `http://127.0.0.1:${stt.address().port}/openai/v1`;
process.env.STT_API_KEY = 'test-only-not-a-real-key';
process.env.STT_MODEL = 'whisper-large-v3';
process.env.ADMIN_EMAILS = 'stt-admin@example.com';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signupAdmin, base } = t;
const { transcribeAudio, cleanTranscript, sttConfigured, pickFinalText, languageFromLive, scriptOf, languageRetry, isPromptEcho } = await import('../src/services/stt.js');
const { speakable, speechChunks } = await import('../src/services/speakable.js');
let user;

async function waitFor(fn, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('setup', async () => {
  user = await signupAdmin('Caller', 'stt-admin@example.com');
  assert.equal(sttConfigured(), true);
});

test('Whisper request: transcriptions (never translations), verbose_json, auto language, style prompt', async () => {
  sttRequests.length = 0;
  const out = await transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'hinglish' });
  assert.equal(out.text, 'मुझे मेरी रिपोर्ट का स्टेटस बताओ');
  const r = sttRequests[0];
  assert.equal(r.path, '/openai/v1/audio/transcriptions');
  assert.ok(!sttRequests.some((x) => /translations/.test(x.path)));
  assert.equal(r.auth, 'Bearer test-only-not-a-real-key');
  assert.equal(r.model, 'whisper-large-v3');
  assert.equal(r.format, 'verbose_json');
  assert.equal(r.language, null, 'no forced language: Whisper detects it');
  assert.match(r.prompt, /bhai/);
  assert.equal(r.hasFile, true);
});

test('transcript is kept exactly as spoken: Devanagari, Hinglish and English untouched', async () => {
  for (const said of ['मुझे मेरी रिपोर्ट का स्टेटस बताओ', 'bhai mera report ka status batao', 'Check the status of my report']) {
    nextAnswer = { text: ` ${said} `, language: 'hindi' };
    const out = await transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'en' });
    assert.equal(out.text, said);
  }
});

test('Hindi speech written in Urdu script is decoded again as Hindi', async () => {
  sttRequests.length = 0;
  answers = [{ text: 'مجھے میری رپورٹ بتاؤ', language: 'urdu' }, { text: 'मुझे मेरी रिपोर्ट बताओ', language: 'hindi' }];
  const out = await transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'hi' });
  assert.equal(out.text, 'मुझे मेरी रिपोर्ट बताओ');
  assert.equal(sttRequests.length, 2);
  assert.equal(sttRequests[1].language, 'hi');
  // An Urdu speaker's Urdu stays Urdu
  answers = [{ text: 'مجھے میری رپورٹ بتاؤ', language: 'urdu' }];
  const ur = await transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'ur' });
  assert.equal(ur.text, 'مجھے میری رپورٹ بتاؤ');
  answers = null;
});

test('Hindi misheard as Spanish is decoded again as Hindi (live call, 2026-12-07: "¿Aboquea que finish?")', async () => {
  sttRequests.length = 0;
  // Bhavesh's account language is 'en': the retry must still fire for a
  // language he does not speak, and the retry is a transcription, never a translation.
  answers = [{ text: '¿Aboquea que finish?', language: 'spanish' }, { text: 'अब हो गया क्या फिनिश?', language: 'hindi' }];
  const out = await transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'en' });
  assert.equal(out.text, 'अब हो गया क्या फिनिश?');
  assert.equal(out.language, 'hindi');
  assert.equal(sttRequests.length, 2);
  assert.equal(sttRequests[1].language, 'hi');
  assert.equal(sttRequests[1].path, '/openai/v1/audio/transcriptions');
  answers = null;
});

test('languageRetry: Indic confusables are retried as Hindi; a speaker of that language keeps it', () => {
  for (const detected of ['marathi', 'bengali', 'gujarati', 'tamil', 'telugu', 'kannada', 'malayalam', 'odia', 'assamese', 'maithili', 'bhojpuri', 'mr', 'bn', 'gu', 'ta', 'te', 'kn', 'ml', 'or', 'as']) {
    assert.equal(languageRetry({ detected, text: 'kuch bolo', userLanguage: 'en' }), 'hi', detected);
    assert.equal(languageRetry({ detected, text: 'kuch bolo', userLanguage: 'hi' }), 'hi', detected);
  }
  // The user really speaking that language keeps it (name vs code both checked)
  assert.equal(languageRetry({ detected: 'bengali', text: 'ami bhalo achi', userLanguage: 'bn' }), null);
  assert.equal(languageRetry({ detected: 'punjabi', text: 'ki haal hai', userLanguage: 'pa' }), null);
  assert.equal(languageRetry({ detected: 'spanish', text: 'hola, ¿qué tal?', userLanguage: 'es' }), null);
  assert.equal(languageRetry({ detected: 'marathi', text: 'kasa aahes', userLanguage: 'mr' }), null);
  // English is never retried (the common case: the user really spoke English)
  assert.equal(languageRetry({ detected: 'english', text: 'check my report', userLanguage: 'en' }), null);
  assert.equal(languageRetry({ detected: 'english', text: 'check my report', userLanguage: 'hi' }), null);
  // Hindi and Urdu-script Hindi still behave as before
  assert.equal(languageRetry({ detected: 'turkish', text: 'bekle', userLanguage: 'en' }), 'hi');
  assert.equal(languageRetry({ detected: 'urdu', text: 'مجھے بتاؤ', userLanguage: 'ur' }), null);
  assert.equal(languageRetry({ detected: 'english', text: 'مجھے بتاؤ', userLanguage: 'hi' }), 'hi');
});

test('the style prompt follows the forced language, not the account language', async () => {
  sttRequests.length = 0;
  nextAnswer = { text: 'मेरा नाम भावेश है', language: 'hindi' };
  // Account language 'en' but the live bubble already showed Hindi: the
  // prompt sent with the forced-Hindi request must be the Hindi one, or
  // Whisper is biased back toward English.
  const out = await transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'en', language: 'hi' });
  assert.equal(out.text, 'मेरा नाम भावेश है');
  assert.match(sttRequests[0].prompt, /हाँ भाई/);
  assert.doesNotMatch(sttRequests[0].prompt, /Okay, my name is/);
});

test('call: after a Hindi turn, the next turn is prompted in Hindi (call language, not account)', async () => {
  nextAnswer = { text: 'मेरी रिपोर्ट का स्टेटस बताओ', language: 'hindi' };
  sttRequests.length = 0;
  const call = await request.post('/v1/calls').set(auth(user.token)).send({ voiceId: null });
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  ws.on('message', (raw, isBinary) => { if (!isBinary) frames.push(JSON.parse(raw.toString())); });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token: user.token, caps: ['playback', 'eot'] }));
  await waitFor(() => frames.some((f) => f.type === 'state' && f.state === 'listening'), 'listening');
  for (let i = 0; i < 4; i += 1) ws.send(Buffer.alloc(30_000, i + 1));
  await new Promise((r) => setTimeout(r, 300));
  ws.send(JSON.stringify({ type: 'eot', uid: 'u-prompt-1' }));
  await waitFor(() => frames.some((f) => f.type === 'caption' && f.role === 'assistant'), 'first reply');
  ws.send(JSON.stringify({ type: 'playback', state: 'end' }));
  await new Promise((r) => setTimeout(r, 300));
  // Second turn, no live words: the prompt must follow the Hindi the call
  // is now in, not the account's English.
  nextAnswer = { text: 'theek hai', language: 'hindi' };
  const before = sttRequests.length;
  for (let i = 0; i < 4; i += 1) ws.send(Buffer.alloc(30_000, i + 1));
  await new Promise((r) => setTimeout(r, 300));
  ws.send(JSON.stringify({ type: 'eot', uid: 'u-prompt-2' }));
  await waitFor(() => sttRequests.length > before, 'second transcription');
  assert.match(sttRequests[before].prompt, /हाँ भाई/, 'second turn prompted in Hindi');
  ws.send(JSON.stringify({ type: 'playback', state: 'end' }));
  ws.close();
});

test('silence hallucinations on tiny clips are dropped, real speech kept', () => {
  assert.equal(cleanTranscript('Thank you.', { audioBytes: 9000 }), '');
  assert.equal(cleanTranscript('Subtitles by the Amara.org community', { audioBytes: 9000 }), '');
  assert.equal(cleanTranscript('Thank you.', { audioBytes: 200_000 }), 'Thank you.');
  assert.equal(cleanTranscript('thank you bhai, ab scan chalao', { audioBytes: 9000 }), 'thank you bhai, ab scan chalao');
});

test('speakable: no links, code, markdown or emoji read aloud; caption text untouched', () => {
  assert.equal(speakable('Report yahan hai: https://hackerone.com/reports/123 dekh lo', 'hinglish'), 'Report yahan hai: link chat mein bhej diya dekh lo');
  assert.equal(speakable('Found **2 bugs** on `api.example.com` 🎯', 'en'), 'Found 2 bugs on api.example.com');
  assert.equal(speakable('Run this:\n```bash\nnmap -sV x\n```\nthen tell me', 'en'), 'Run this: the code is in the chat. then tell me');
  assert.equal(speakable('- one\n- two', 'en'), 'one. two');
  assert.equal(speakable('लिंक: https://x.io', 'hi'), 'लिंक: लिंक चैट में भेज दिया');
  assert.deepEqual(speechChunks('Hello there. How are you? ठीक हो।'), ['Hello there.', 'How are you?', 'ठीक हो।']);
});

test('call: server tells the client the language to listen in; eot -> transcript in the spoken script', async () => {
  nextAnswer = { text: 'मेरी रिपोर्ट का स्टेटस बताओ', language: 'hindi' };
  sttRequests.length = 0;
  const call = await request.post('/v1/calls').set(auth(user.token)).send({ voiceId: null });
  assert.equal(call.status, 201);
  assert.equal(call.body.stt, true);
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  ws.on('message', (raw, isBinary) => { if (!isBinary) frames.push(JSON.parse(raw.toString())); });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token: user.token, caps: ['playback', 'eot'] }));
  await waitFor(() => frames.some((f) => f.type === 'state' && f.state === 'listening'), 'listening');
  assert.ok(frames.some((f) => f.type === 'lang' && typeof f.code === 'string'), 'lang frame on connect');

  for (let i = 0; i < 4; i += 1) ws.send(Buffer.alloc(30_000, i + 1));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(sttRequests.length, 0, 'nothing transcribed before the turn ends');
  ws.send(JSON.stringify({ type: 'eot' }));
  const cap = await waitFor(() => frames.find((f) => f.type === 'caption' && f.role === 'user'), 'user caption');
  assert.equal(cap.text, 'मेरी रिपोर्ट का स्टेटस बताओ');
  assert.equal(sttRequests.length, 1);
  await waitFor(() => frames.some((f) => f.type === 'lang' && f.code === 'hi'), 'recogniser switched to Hindi');
  await waitFor(() => frames.some((f) => f.type === 'caption' && f.role === 'assistant'), 'reply');
  ws.send(JSON.stringify({ type: 'playback', state: 'end' }));
  ws.close();
});

test('Hindi shown live: Whisper is asked in Hindi (transcribe, never translate) and English never replaces it', async () => {
  assert.equal(scriptOf('मेरा नाम भावेश है'), 'devanagari');
  assert.equal(languageFromLive('मेरा नाम भावेश है', 'hi'), 'hi');
  assert.equal(languageFromLive('check my report', 'en'), null);
  // Final text in another script than the live words: live wins
  assert.equal(pickFinalText({ final: 'My name is Bhavesh', live: 'मेरा नाम भावेश है' }), 'मेरा नाम भावेश है');
  // Same script: Whisper's (better) text wins
  assert.equal(pickFinalText({ final: 'मेरा नाम भावेश है।', live: 'मेरा नाम भावेश' }), 'मेरा नाम भावेश है।');
  // No live words: Whisper's text
  assert.equal(pickFinalText({ final: 'hello', live: '' }), 'hello');
  sttRequests.length = 0;
  nextAnswer = { text: 'मेरा नाम भावेश है', language: 'hindi' };
  const out = await transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'en', language: 'hi' });
  assert.equal(out.text, 'मेरा नाम भावेश है');
  assert.equal(sttRequests.length, 1);
  assert.equal(sttRequests[0].language, 'hi');
  assert.equal(sttRequests[0].path, '/openai/v1/audio/transcriptions');
});

test('call: live Hindi bubble + English from Whisper -> the Hindi words are sent (once)', async () => {
  nextAnswer = { text: 'My name is Bhavesh', language: 'english' };
  sttRequests.length = 0;
  const call = await request.post('/v1/calls').set(auth(user.token)).send({ voiceId: null });
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  ws.on('message', (raw, isBinary) => { if (!isBinary) frames.push(JSON.parse(raw.toString())); });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token: user.token, caps: ['playback', 'eot'] }));
  await waitFor(() => frames.some((f) => f.type === 'state' && f.state === 'listening'), 'listening');
  for (let i = 0; i < 4; i += 1) ws.send(Buffer.alloc(30_000, i + 1));
  await new Promise((r) => setTimeout(r, 200));
  ws.send(JSON.stringify({ type: 'eot', uid: 'u-hi-1', live: 'मेरा नाम भावेश है', liveLang: 'hi' }));
  const cap = await waitFor(() => frames.find((f) => f.type === 'caption' && f.role === 'user' && f.final !== false && f.text), 'user caption');
  assert.equal(cap.text, 'मेरा नाम भावेश है');
  assert.equal(sttRequests[0].language, 'hi');
  await waitFor(() => frames.some((f) => f.type === 'caption' && f.role === 'assistant'), 'reply');
  assert.equal(frames.filter((f) => f.type === 'caption' && f.role === 'user' && f.text === 'मेरा नाम भावेश है').length, 1);
  ws.send(JSON.stringify({ type: 'playback', state: 'end' }));
  ws.close();
});

test('prompt echo: a transcript that only repeats the Whisper vocab list is dropped, never saved', async () => {
  // Live 2026-12-07: the first "turn" of Bhavesh's call was the vocab list
  // itself ("B0SS, HackerOne, Bugcrowd, bug bounty, subdomain, XSS, IDOR,
  // SSRF, API, scope, report.") — Whisper echoing the style prompt on silence.
  assert.equal(isPromptEcho('B0SS, HackerOne, Bugcrowd, bug bounty, subdomain, XSS, IDOR, SSRF, API, scope, report.'), true);
  assert.equal(isPromptEcho('XSS IDOR SSRF API scope'), true);
  assert.equal(isPromptEcho('B0SS HackerOne Bugcrowd bug bounty'), true);
  // Real turns about those words always carry other words: kept.
  assert.equal(isPromptEcho('haan bhai main theek hoon'), false);
  assert.equal(isPromptEcho('bhai mera report ka status batao'), false);
  assert.equal(isPromptEcho('XSS IDOR kya hai'), false);
  assert.equal(isPromptEcho('bug bounty program check karo'), false);
  assert.equal(isPromptEcho('XSS'), false, 'too short to judge: kept');
  assert.equal(cleanTranscript('B0SS, HackerOne, Bugcrowd, bug bounty, subdomain, XSS, IDOR, SSRF, API, scope, report.'), '');
  assert.equal(cleanTranscript('bhai tu kya kar sakta hai'), 'bhai tu kya kar sakta hai');
  // Through the whole path: dropped, and never decoded twice.
  sttRequests.length = 0;
  nextAnswer = { text: 'B0SS, HackerOne, Bugcrowd, bug bounty, subdomain, XSS, IDOR, SSRF, API, scope, report.', language: 'english' };
  const out = await transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'en' });
  assert.equal(out.text, '');
  assert.equal(sttRequests.length, 1, 'no retry on a prompt echo');
});

test('no_speech_prob gate: Whisper saying the clip is silence drops a short hallucination', async () => {
  nextAnswer = { text: 'kuch awaaz', language: 'hindi', segments: [{ no_speech_prob: 0.95 }] };
  const silent = await transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'en' });
  assert.equal(silent.text, '');
  nextAnswer = { text: 'haan bhai, sun raha hoon', language: 'hindi', segments: [{ no_speech_prob: 0.2 }] };
  const heard = await transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'en' });
  assert.equal(heard.text, 'haan bhai, sun raha hoon');
  nextAnswer = { text: 'मुझे मेरी रिपोर्ट का स्टेटस बताओ', language: 'hindi' };
});

test('pickFinalText: a one-word live turn with empty Whisper output is still the user', () => {
  assert.equal(pickFinalText({ final: '', live: 'haan' }), 'haan');
  assert.equal(pickFinalText({ final: '', live: 'ok' }), 'ok');
  assert.equal(pickFinalText({ final: '', live: '…' }), '');
  assert.equal(pickFinalText({ final: 'hello', live: 'haan' }), 'hello');
});

test('call: a prompt-echo turn is never saved or answered', async () => {
  nextAnswer = { text: 'B0SS, HackerOne, Bugcrowd, bug bounty, subdomain, XSS, IDOR, SSRF, API, scope, report.', language: 'english' };
  sttRequests.length = 0;
  const call = await request.post('/v1/calls').set(auth(user.token)).send({ voiceId: null });
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  ws.on('message', (raw, isBinary) => { if (!isBinary) frames.push(JSON.parse(raw.toString())); });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token: user.token, caps: ['playback', 'eot'] }));
  await waitFor(() => frames.some((f) => f.type === 'state' && f.state === 'listening'), 'listening');
  for (let i = 0; i < 4; i += 1) ws.send(Buffer.alloc(30_000, i + 1));
  await new Promise((r) => setTimeout(r, 300));
  ws.send(JSON.stringify({ type: 'eot', uid: 'u-echo-1' }));
  const cap = await waitFor(() => frames.find((f) => f.type === 'caption' && f.role === 'user' && f.final), 'empty user caption');
  assert.equal(cap.text, '', 'the echo bubble clears instead of saving the vocab list');
  assert.equal(sttRequests.length, 1, 'no retry on the echo');
  await new Promise((r) => setTimeout(r, 1200));
  assert.ok(!frames.some((f) => f.type === 'state' && f.state === 'thinking'), 'no reply was started for the echo');
  assert.ok(!frames.some((f) => f.type === 'caption' && f.role === 'assistant'), 'no assistant reply for the echo');
  ws.close();
  nextAnswer = { text: 'मुझे मेरी रिपोर्ट का स्टेटस बताओ', language: 'hindi' };
});

test('teardown', async () => {
  await new Promise((r) => setTimeout(r, 800));
  await t.teardown();
  stt.close();
});
