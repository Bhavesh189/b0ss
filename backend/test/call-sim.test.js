/**
 * Adversarial call simulation (Bhavesh, 2026-12-18: "nonstop testing,
 * ek-ek cheez"). Fake TTS sidecar + fake STT/LLM-shaped inputs with
 * failure injection, driving the REAL production cores:
 *   ttsQueue (epoch/priority/deadline), edgeVoice (complete-or-fail),
 *   voiceLine (part delivery + retry + spoken-so-far), stt gates,
 *   voiceCommands negation, account confirm proof, language turn.
 *
 * Scenarios: first-part fail, rest-part fail, truncated stream, slow
 * 15 s synthesis, barge at every phase, rapid turns, silence/noise/
 * echo phantom, long-reply word coverage, order, gaps, stale tool.
 * Numbers are asserted, not eyeballed: first-audio sim, gap, coverage,
 * barge stop.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const { config } = await import('../src/config/env.js');
const E = await import('../src/services/edgeVoice.js');
const { createSingleFlightQueue } = await import('../src/services/ttsQueue.js');
const { deliverLineParts, synthPartWithRetry, spokenSoFar } = await import('../src/services/voiceLine.js');
const { splitSpokenChunks, firstSpeakableChunk } = await import('../src/services/voice.js');
const { cleanTranscript, isPhantomTranscript, isSilenceDecode } = await import('../src/services/stt.js');
const { parseVoiceCommand } = await import('../src/services/voiceCommands.js');
const { turnLanguageFor } = await import('../src/services/language.js');
const { checkDestructiveConfirm, resetPendingConfirms } = await import('../src/services/accountActions.js');
const { stripEcho, isLikelyEcho } = await import('../src/services/voiceTurns.js');

const ANDREW = 'en-US-AndrewMultilingualNeural';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Fake Edge sidecar with a scripted failure plan per request. */
let plan = []; // per-request: 'ok' | 'fail' | 'truncated' | { slowMs }
let requests = [];
const sidecar = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const parsed = JSON.parse(body || '{}');
    requests.push(parsed);
    const step = plan.length ? plan.shift() : 'ok';
    if (step === 'fail') return res.writeHead(502).end('no');
    if (step === 'truncated') {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.write(Buffer.alloc(1500, 7)); // real bytes, then death
      return setTimeout(() => res.destroy(), 20);
    }
    const slowMs = step?.slowMs ?? 30;
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.write(Buffer.alloc(1000, 1));
      setTimeout(() => { if (!res.destroyed) res.end(Buffer.alloc(1000, 2)); }, 20);
    }, slowMs);
  });
});
await new Promise((r) => sidecar.listen(0, '127.0.0.1', r));
config.EDGE_TTS_URL = `http://127.0.0.1:${sidecar.address().port}`;
config.EDGE_TTS_VOICE = ANDREW;
const reset = (steps = []) => { plan = [...steps]; requests = []; E.resetEdgeCircuit(); };

const synth = (opts = {}) => (chunk, attempt) =>
  E.edgeSpeech(chunk, { voice: ANDREW, timeoutMs: 4000, priority: 1, ...opts });

async function speakLine(text, { signal = null, isStale = () => false, firstDeadlineMs = 12_000 } = {}) {
  const chunks = splitSpokenChunks(text);
  const deliveredAt = [];
  const t0 = Date.now();
  const result = await deliverLineParts({
    chunks,
    isStale,
    synthPart: (chunk, i) => synthPartWithRetry(
      (c) => E.edgeSpeech(c, { voice: ANDREW, timeoutMs: 4000, priority: i === 0 ? 0 : 1, signal, scope: 'sim', generation: 1 }),
      chunk, i, { startedAt: t0, signal, isStale, firstDeadlineMs },
    ),
    onPart: (_audio, i) => deliveredAt.push({ i, ms: Date.now() - t0 }),
  });
  return { chunks, result, deliveredAt, firstAudioMs: deliveredAt[0]?.ms ?? null };
}

const LONG = 'Haan bhai, scene ye hai ki hunt abhi chal raha hai aur do worker recon kar rahe hain. Pehla worker subdomains nikaal raha hai, doosra API endpoints map kar raha hai. Jaise hi koi lead milegi main tumhe yahin call par bata dunga. Tab tak tum chai piyo, tension bilkul mat lo bhai.';

test('sim: long reply spoken whole — 100% word coverage, ordered parts, bounded gap', async () => {
  reset();
  const { chunks, result, deliveredAt, firstAudioMs } = await speakLine(LONG);
  assert.equal(result.complete, true);
  assert.deepEqual(chunks.join(' ').split(/\s+/), LONG.split(/\s+/), 'word coverage 100%');
  assert.deepEqual(deliveredAt.map((d) => d.i), chunks.map((_, i) => i), 'parts in order');
  assert.ok(firstAudioMs < 1000, `first-audio sim ${firstAudioMs}ms`);
  const gaps = deliveredAt.slice(1).map((d, i) => d.ms - deliveredAt[i].ms);
  assert.ok(gaps.every((g) => g < 1000), `part gaps ${JSON.stringify(gaps)}`);
});

test('sim: first part fails fast, same-voice retry completes the line', async () => {
  reset(['fail']);
  const { result } = await speakLine(LONG);
  assert.equal(result.complete, true);
  assert.ok(requests.every((r) => r.voice === ANDREW), 'one fixed voice, never substituted');
});

test('sim: first part always fails -> nothing delivered, NO orphan rest synthesis', async () => {
  reset(['fail', 'fail', 'fail', 'fail', 'fail', 'fail']);
  const { result, chunks } = await speakLine(LONG);
  assert.equal(result.delivered, 0);
  assert.equal(result.complete, false);
  assert.ok(chunks.length > 1);
  assert.equal(requests.length, 3, 'only first-part attempts ran; rest never synthesized');
});

test('sim: rest part fails after retries -> incomplete, later parts never synthesized', async () => {
  reset(['ok', 'fail', 'fail', 'fail', 'ok', 'ok']);
  const { result, chunks } = await speakLine(`${LONG} ${LONG}`);
  assert.equal(result.delivered, 1);
  assert.equal(result.complete, false);
  assert.equal(result.failedIndex, 1);
  assert.ok(chunks.length > 2);
  assert.equal(requests.length, 4, 'worker stopped at failed part (no orphans)');
});

test('sim: truncated stream is failure + retry, never part-spoken success', async () => {
  reset(['truncated']);
  const chunksSeen = [];
  const out = await E.edgeSpeechHedgedStream('Hello bhai, kya scene hai.', {
    voice: ANDREW, timeoutMs: 4000, hedgeDelaysMs: [0],
    onChunk: (c) => chunksSeen.push(c),
  });
  assert.ok(out, 'retry completed');
  assert.equal(out.truncated, false);
  assert.ok(chunksSeen.every((c) => c[0] !== 7), 'truncated bytes never forwarded');
  assert.equal(requests.length, 2, 'truncated attempt + retry');
});

test('sim: slow synthesis (15 s) is cut by first-audio deadline, honest silent', async () => {
  reset([{ slowMs: 15_000 }, { slowMs: 15_000 }]);
  const t0 = Date.now();
  const { result } = await speakLine('Haan bhai, bol raha hoon.', { firstDeadlineMs: 600 });
  const elapsed = Date.now() - t0;
  assert.equal(result.delivered, 0);
  // Deadline bounds RETRY starts; the in-flight attempt is bounded by
  // its own timeout/hedge in production (6 s first-byte + hedge abort).
  assert.ok(elapsed < 6000, `bounded wait ${elapsed}ms`);
});

test('sim: barge-in aborts running synthesis and evicts queued rest (epoch)', async () => {
  const queue = createSingleFlightQueue({ maxQueued: 8 });
  const epoch = new AbortController();
  const first = await queue.acquire({ priority: 0, scope: 'call', generation: 1, signal: epoch.signal });
  assert.ok(first);
  const restQueued = queue.acquire({ priority: 1, scope: 'call', generation: 1, signal: epoch.signal });
  const warmQueued = queue.acquire({ priority: 2, scope: 'warmup', generation: 1 });
  assert.equal(await warmQueued, null, 'warm-up never queues behind real work');
  const t0 = Date.now();
  epoch.abort(); // barge-in
  assert.equal(await restQueued, null, 'queued rest evicted on barge');
  assert.ok(Date.now() - t0 < 50, 'barge stop is immediate');
  first();
  // Next generation's first chunk gets the slot at once.
  const next = await queue.acquire({ priority: 0, scope: 'call', generation: 2 });
  assert.ok(next, 'new turn not blocked by orphan work');
  next();
});

test('sim: newer generation evicts older queued work; priority preempts queue', async () => {
  const queue = createSingleFlightQueue({ maxQueued: 8 });
  const release = await queue.acquire({ priority: 1, scope: 'c', generation: 1 });
  const oldRest = queue.acquire({ priority: 1, scope: 'c', generation: 1 });
  const newFirst = queue.acquire({ priority: 0, scope: 'c', generation: 2 });
  assert.equal(await oldRest, null, 'stale generation evicted');
  release();
  const got = await newFirst;
  assert.ok(got);
  got();
  // Priority: rest queued before first-audio, first-audio wins the slot.
  const r1 = await queue.acquire({ priority: 1 });
  const order = [];
  const pRest = queue.acquire({ priority: 1 }).then((rel) => { order.push('rest'); return rel; });
  const pFirst = queue.acquire({ priority: 0 }).then((rel) => { order.push('first'); return rel; });
  r1();
  (await pFirst)();
  (await pRest)();
  assert.deepEqual(order, ['first', 'rest']);
});

test('sim: queue deadline evicts stale work; queue is bounded', async () => {
  const queue = createSingleFlightQueue({ maxQueued: 2 });
  const release = await queue.acquire({ priority: 0 });
  const stale = queue.acquire({ priority: 1, deadlineMs: 40 });
  await sleep(90);
  assert.equal(await stale, null, 'deadline eviction');
  const a = queue.acquire({ priority: 1 });
  const b = queue.acquire({ priority: 1 });
  const shed = await queue.acquire({ priority: 2 });
  assert.equal(shed, null, 'bounded: warm-up shed under load');
  release();
  (await a)();
  (await b)();
  assert.ok(queue.stats().evictedDeadline >= 1);
});

test('sim: rapid turns — only the newest generation synthesizes', async () => {
  reset([{ slowMs: 200 }, 'ok', 'ok']);
  const epoch = new AbortController();
  const staleLine = speakLine(LONG, { signal: epoch.signal, isStale: () => epoch.signal.aborted });
  await sleep(30);
  epoch.abort(); // user spoke again
  const fresh = await speakLine('Theek hai bhai, naya jawab suno.');
  const staleResult = await staleLine;
  assert.equal(staleResult.result.complete, false);
  assert.equal(fresh.result.complete, true);
});

test('sim: phantom gates — prompt echo, silence decode, browser bypass, short bye kept', () => {
  assert.equal(isPhantomTranscript('Haan bhai, main theek hoon. Kal subah baat karte hain'), true, 'style prompt sentence');
  assert.equal(isPhantomTranscript('B0SS, HackerOne, Bugcrowd, bug bounty, subdomain, XSS, IDOR'), true, 'vocab list');
  assert.equal(isPhantomTranscript('bhai mera report ka status batao'), false, 'real turn passes');
  assert.equal(cleanTranscript('bye', { audioBytes: 40_000 }), 'bye', 'real short bye kept');
  assert.equal(cleanTranscript('bye', { audioBytes: 2_000 }), '', 'tiny-clip bye is hallucination');
  assert.equal(isSilenceDecode({ noSpeechProb: 0.9, avgLogprob: -0.2 }, 'kuch bhi'), true);
  assert.equal(isSilenceDecode({ noSpeechProb: 0.2, avgLogprob: -0.2 }, 'bhai suno meri baat'), false);
});

test('sim: echo strip keeps interrupting words, drops B0SS tail', () => {
  const spoken = [{ text: 'Haan bhai hunt chal raha hai abhi', startedAt: 1000, endsAt: 5000 }];
  assert.equal(stripEcho('hunt chal raha hai ruko meri baat suno', spoken, 5500), 'ruko meri baat suno');
  assert.equal(isLikelyEcho('hunt chal raha hai', spoken, 5500), true);
  assert.equal(isLikelyEcho('ruko meri baat suno pehle', spoken, 5500), false);
});

test('sim: command negation guards', () => {
  assert.equal(parseVoiceCommand('call kaat de')?.kind, 'hangup');
  assert.equal(parseVoiceCommand('call mat kaatna'), null);
  assert.equal(parseVoiceCommand('bye nahi bol raha hoon'), null);
  assert.equal(parseVoiceCommand('mute mat karo'), null);
  assert.equal(parseVoiceCommand('mute karo')?.kind, 'mute');
  assert.equal(parseVoiceCommand('5 baje call mat karna'), null);
  assert.equal(parseVoiceCommand('hunt band karo'), null, 'other object is not hang-up');
});

test('sim: sttLanguage actually reaches turn language (disconnect bug)', () => {
  // Ambiguous short text + Whisper detected Hindi -> Hinglish reply.
  assert.equal(turnLanguageFor({ text: 'ok', sttLanguage: 'hindi' })?.code, 'hinglish');
  assert.equal(turnLanguageFor({ text: 'ok', sttLanguage: 'english' })?.code, 'en');
});

test('sim: destructive confirm needs a later user turn (server proof)', () => {
  resetPendingConfirms();
  const args = { action: 'goal_delete', goalId: 'g1', confirm: true };
  const sameTurn = checkDestructiveConfirm('u1', 'goal_delete', args, { chatId: null, turnKey: 'call:1' });
  assert.equal(sameTurn.ok, false, 'model-supplied confirm in same turn never executes');
  const againSame = checkDestructiveConfirm('u1', 'goal_delete', args, { chatId: null, turnKey: 'call:1' });
  assert.equal(againSame.ok, false);
  const later = checkDestructiveConfirm('u1', 'goal_delete', args, { chatId: null, turnKey: 'call:2' });
  assert.equal(later.ok, true, 'confirm after a new user turn executes');
  const replay = checkDestructiveConfirm('u1', 'goal_delete', args, { chatId: null, turnKey: 'call:3' });
  assert.equal(replay.ok, false, 'single-use: replay without re-asking fails');
  const otherTarget = checkDestructiveConfirm('u1', 'goal_delete', { ...args, goalId: 'g2' }, { chatId: null, turnKey: 'call:4' });
  assert.equal(otherTarget.ok, false, 'confirm is target-bound');
});

test('sim: spoken-so-far commit only includes heard words', () => {
  const text = 'Haan bhai hunt chal raha hai aur report ready hai kal milegi';
  const heard = spokenSoFar(text, 2000);
  assert.ok(text.startsWith(heard) && heard.length < text.length);
  assert.equal(spokenSoFar(text, 0), '');
  assert.equal(spokenSoFar(text, 60_000), text);
});

test('sim: voice restriction — arbitrary edge voice never honoured', () => {
  assert.equal(E.edgeVoiceFor('edge:evil-voice-xyz'), ANDREW);
  assert.equal(E.edgeVoiceFor('edge:hi-IN-MadhurNeural'), 'hi-IN-MadhurNeural');
  assert.equal(E.edgeVoiceFor('device:xyz'), null);
  assert.equal(E.edgeVoiceFor(null), ANDREW);
});

test('sim: first speakable chunk + rest coverage (LLM stream shapes)', () => {
  for (const reply of [LONG, 'Theek hai bhai. Hunt shuru kar raha hoon, progress chat mein dikhegi aur report ready hote hi bata dunga.']) {
    let first = null;
    for (let i = 10; i <= reply.length && !first; i += 10) first = firstSpeakableChunk(reply.slice(0, i));
    if (!first) continue;
    assert.deepEqual(`${first} ${reply.slice(first.length).trim()}`.split(/\s+/), reply.split(/\s+/));
  }
});

test('sim: hard first-audio deadline aborts a hung synthesis (no 21 s)', async () => {
  const t0 = Date.now();
  let aborted = false;
  const out = await synthPartWithRetry(async (c, attempt, sig) => {
    await new Promise((r) => { sig.addEventListener('abort', () => { aborted = true; r(); }, { once: true }); setTimeout(r, 10_000); });
    return null;
  }, 'hello', 0, { startedAt: t0, firstDeadlineMs: 300 });
  assert.equal(out, null);
  assert.equal(aborted, true, 'attempt signal fired at deadline');
  assert.ok(Date.now() - t0 < 1500, `bounded: ${Date.now() - t0}ms`);
});

test('sim: rest part deadline is per-part, long line parts still synthesize', async () => {
  const out = await synthPartWithRetry(async () => ({ buffer: Buffer.alloc(500) }),
    'later part', 5, { startedAt: Date.now() - 200_000 });
  assert.ok(out?.buffer?.length >= 200, 'part 5 of a long line is not killed by line-start deadline');
});

test('sim: destructive confirm needs the user to actually affirm', () => {
  resetPendingConfirms();
  const args = { action: 'goal_delete', goalId: 'g9', confirm: true };
  assert.equal(checkDestructiveConfirm('u1', 'goal_delete', args, { chatId: null, turnKey: 'call:1', userText: 'goal delete kar do' }).ok, false);
  assert.equal(checkDestructiveConfirm('u1', 'goal_delete', args, { chatId: null, turnKey: 'call:2', userText: 'nahi rehne do' }).ok, false, 'negated reply never confirms');
  assert.equal(checkDestructiveConfirm('u1', 'goal_delete', args, { chatId: null, turnKey: 'call:3', userText: 'haan kar do' }).ok, true);
});

test.after(() => sidecar.close());
