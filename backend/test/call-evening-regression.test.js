/**
 * Evening call regression, adversarial (live call 2026-12-18 20:19 IST,
 * after a8cf55c): silent first line (provider none), first audio 5045 ms
 * then 9181 ms endpoint->audio, audioGapMs 6309, barge-in stop 1 ms,
 * Edge 1006 failures. The barge-in stop worked; everything before it —
 * getting the first audio out and keeping the line gapless under a
 * throttled/failing provider — did not.
 *
 * These tests attack that path through the existing exports only:
 * voice.js chunking, voiceLine.js delivery/retry, ttsQueue.js stale
 * eviction, edgeVoice.js via setEdgeFetch, stt.js phantom gates.
 * No network: the sidecar fetch is stubbed, EDGE_TTS_URL is a dummy.
 *
 * Tests named "NEW (coordinator fix):" encode behaviour the coordinator
 * is adding in parallel (no hedge/warm-up synthesis in the call path,
 * retry backoff, circuit breaking on direct synthesis failures). They
 * are EXPECTED TO FAIL on the pre-fix code and must pass once that work
 * lands; every other test must pass on current code and keep passing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const { config } = await import('../src/config/env.js');
const { firstSpeakableChunk, splitSpokenChunks } = await import('../src/services/voice.js');
const { deliverLineParts, synthPartWithRetry } = await import('../src/services/voiceLine.js');
const { createSingleFlightQueue } = await import('../src/services/ttsQueue.js');
const E = await import('../src/services/edgeVoice.js');
const { cleanTranscript, isPhantomTranscript, isSilenceDecode } = await import('../src/services/stt.js');

const ANDREW = 'en-US-AndrewMultilingualNeural';
config.EDGE_TTS_URL = 'http://127.0.0.1:9/edge-tts-stubbed';
config.EDGE_TTS_VOICE = ANDREW;

const words = (s) => String(s).split(/\s+/).filter(Boolean);
/** Alphanumeric token sequence: survives chunkers splitting "3.5" etc. */
const tokens = (s) => String(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const audio = (bytes = 2000) => ({ buffer: Buffer.alloc(bytes, 1), mimeType: 'audio/mpeg' });

const LONG_REPLY = Array.from({ length: 8 }, (_, i) =>
  `Sentence${i + 1} mein bhai main target ke alag alag hisse ko dhyaan se check kar raha hoon aur har lead ko note kar raha hoon.`,
).join(' ');

// ---------------------------------------------------------------------------
// Chunking: a long reply is spoken WHOLE, every word exactly once, in order
// ---------------------------------------------------------------------------

test('long reply: splitSpokenChunks covers every word exactly once, chunks bounded', () => {
  const chunks = splitSpokenChunks(LONG_REPLY);
  assert.ok(chunks.length >= 3, `expected a multi-part line, got ${chunks.length} chunk(s)`);
  assert.deepEqual(words(chunks.join(' ')), words(LONG_REPLY));
  for (const c of chunks) assert.ok(c.length <= 320, `chunk too long to synthesize gaplessly: ${c.length} chars`);
  // First chunk must play long enough to cover the next synthesis
  // (the 6309 ms gap): a lone short opener guarantees a mid-line stop.
  assert.ok(chunks[0].length >= 60, `first chunk only ${chunks[0].length} chars`);
});

test('monster sentence with no punctuation: still covered, cut at word boundaries', () => {
  const line = Array.from({ length: 160 }, (_, i) => `shabd${i + 1}`).join(' ');
  const chunks = splitSpokenChunks(line);
  assert.ok(chunks.length >= 6, `got ${chunks.length} chunks`);
  assert.deepEqual(words(chunks.join(' ')), words(line));
  for (const c of chunks) assert.ok(c.length <= 165, `unpunctuated chunk ${c.length} chars`);
});

test('adversarial punctuation (abbreviations, decimals, ellipsis, danda): no token lost', () => {
  const lines = [
    'Dr. Sharma ne bola ki report lagbhag 3.5 lakh wali hai... phir unhone kaha e.g. pehle recon karo, phir login test karo, phir authorization check karo. Uske baad hi report likhna, usse pehle bilkul nahi bhai, samajh gaya na tum.',
    'हाँ भाई, मैं अभी चेक करता हूँ। पहले सबडोमेन देखूँगा, फिर लॉगिन पेज टेस्ट करूँगा। अगर कुछ मिला तो रिकॉर्डिंग के साथ पूरी रिपोर्ट बनाऊँगा। रिपोर्ट तुम्हारे अप्रूवल के बिना सबमिट नहीं होगी, ये पक्का है भाई।',
    '"Haan bhai," maine bola, "scene clear hai!" Phir kya hua? Worker ne recon shuru kiya; doosra worker API map karne laga: dono ki report shaam tak aa jayegi. Tab tak tum aaram karo, main yahin hoon aur har update dunga.',
  ];
  for (const line of lines) {
    const chunks = splitSpokenChunks(line);
    assert.deepEqual(tokens(chunks.join(' ')), tokens(line), `token coverage lost: ${line.slice(0, 40)}…`);
  }
});

test('streaming gate: first chunk fires early, is a clean prefix, rest covers the remainder', () => {
  let first = null;
  let firedAt = -1;
  for (let i = 5; i <= LONG_REPLY.length && !first; i += 5) {
    first = firstSpeakableChunk(LONG_REPLY.slice(0, i));
    if (first) firedAt = i;
  }
  assert.ok(first, 'a long streamed reply must become speakable before generation ends');
  assert.ok(firedAt < LONG_REPLY.length * 0.6, `first chunk only fired after ${firedAt}/${LONG_REPLY.length} chars streamed`);
  assert.ok(LONG_REPLY.startsWith(first), 'first chunk must be a prefix of the reply');
  assert.ok(first.length >= 20, `first chunk ${first.length} chars plays too briefly to cover next synthesis`);
  const rest = LONG_REPLY.slice(first.length).trim();
  assert.deepEqual(tokens(`${first} ${splitSpokenChunks(rest).join(' ')}`), tokens(LONG_REPLY));
});

test('streaming gate never speaks a partial word at any prefix', () => {
  for (let i = 1; i <= LONG_REPLY.length; i += 3) {
    const chunk = firstSpeakableChunk(LONG_REPLY.slice(0, i));
    if (!chunk) continue;
    assert.ok(LONG_REPLY.startsWith(chunk), `chunk not a prefix at ${i}`);
    const next = LONG_REPLY[chunk.length];
    assert.ok(next === undefined || /\s/.test(next) || /[.!?,;:।]$/.test(chunk),
      `chunk ends mid-word at prefix ${i}: …${chunk.slice(-15)}|${next ?? ''}`);
  }
});

test('empty / whitespace / short opener: nothing chunked away, nothing invented', () => {
  assert.deepEqual(splitSpokenChunks(''), []);
  assert.deepEqual(splitSpokenChunks('   \n\t '), []);
  assert.deepEqual(splitSpokenChunks(null), []);
  assert.equal(firstSpeakableChunk(''), null);
  assert.equal(firstSpeakableChunk(null), null);
  assert.equal(firstSpeakableChunk('Haan bhai. '), null, 'short opener waits for the words behind it');
  assert.deepEqual(splitSpokenChunks('Haan bhai.'), ['Haan bhai.']);
});

// ---------------------------------------------------------------------------
// deliverLineParts: order, rest failure, first-part silence, supersede
// ---------------------------------------------------------------------------

test('slow synthesis: whole long line delivered in order, never two syntheses at once', async () => {
  const chunks = splitSpokenChunks(LONG_REPLY);
  let active = 0;
  let maxActive = 0;
  const delivered = [];
  const result = await deliverLineParts({
    chunks,
    synthPart: async (chunk, i) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await tick(25); // throttled provider
      active -= 1;
      return audio(1000 + i);
    },
    onPart: async (a, i) => { await tick(10); delivered.push(i); },
  });
  assert.equal(result.complete, true);
  assert.equal(result.delivered, chunks.length);
  assert.equal(result.failedIndex, -1);
  assert.deepEqual(delivered, chunks.map((_, i) => i), 'parts delivered in order');
  assert.equal(maxActive, 1, 'parallel synthesis is what gets this IP throttled (1006)');
});

test('rest part failure: line stops honestly, later parts never synthesized (no orphans)', async () => {
  const chunks = ['part one bhai', 'part two bhai', 'part three bhai', 'part four bhai', 'part five bhai'];
  const synthCalls = [];
  const delivered = [];
  const result = await deliverLineParts({
    chunks,
    synthPart: async (chunk, i) => { synthCalls.push(i); return i === 2 ? null : audio(); },
    onPart: (a, i) => delivered.push(i),
  });
  assert.equal(result.complete, false);
  assert.equal(result.delivered, 2);
  assert.equal(result.failedIndex, 2);
  assert.deepEqual(delivered, [0, 1]);
  assert.deepEqual(synthCalls, [0, 1, 2], 'parts after the failure must not hold the TTS slot');
});

test('first part failure (silent first line): nothing delivered, rest never synthesized', async () => {
  const synthCalls = [];
  let onPartCalls = 0;
  const result = await deliverLineParts({
    chunks: ['pehli line bhai', 'doosri line bhai', 'teesri line bhai'],
    synthPart: async (chunk, i) => { synthCalls.push(i); return null; },
    onPart: () => { onPartCalls += 1; },
  });
  assert.equal(result.complete, false);
  assert.equal(result.delivered, 0);
  assert.equal(result.failedIndex, 0);
  assert.equal(onPartCalls, 0);
  assert.deepEqual(synthCalls, [0], 'a dead first part must not queue the rest behind it');
});

test('synthPart throwing (not returning null) has the same honest-stop semantics', async () => {
  const result = await deliverLineParts({
    chunks: ['ek bhai', 'do bhai', 'teen bhai'],
    synthPart: async (chunk, i) => { if (i === 1) throw new Error('1006 connection closed'); return audio(); },
    onPart: () => {},
  });
  assert.deepEqual(
    { delivered: result.delivered, failedIndex: result.failedIndex, complete: result.complete },
    { delivered: 1, failedIndex: 1, complete: false },
  );
});

test('rapid supersede mid-line: stale part never delivered, remaining parts never synthesized', async () => {
  let stale = false;
  const synthCalls = [];
  const delivered = [];
  const result = await deliverLineParts({
    chunks: ['purani ek', 'purani do', 'purani teen', 'purani chaar'],
    isStale: () => stale,
    synthPart: async (chunk, i) => {
      synthCalls.push(i);
      // Part 0 delivers at once; barge-in lands while part 1 synthesizes.
      if (i === 1) { await tick(30); stale = true; }
      return audio();
    },
    onPart: (a, i) => delivered.push(i),
  });
  assert.equal(result.stopped, true);
  assert.equal(result.complete, false);
  assert.equal(result.failedIndex, -1, 'superseded is not a provider failure');
  assert.deepEqual(delivered, [0], 'audio synthesized for a dead turn is never sent');
  assert.deepEqual(synthCalls, [0, 1]);
});

test('barge-in during first playback: at most one orphan part synthesized after it', async () => {
  let stale = false;
  const synthCalls = [];
  const delivered = [];
  const result = await deliverLineParts({
    chunks: splitSpokenChunks(LONG_REPLY),
    isStale: () => stale,
    synthPart: async (chunk, i) => { synthCalls.push(i); await tick(30); return audio(); },
    onPart: (a, i) => { delivered.push(i); stale = true; }, // user interrupts part 0
  });
  assert.equal(result.stopped, true);
  assert.deepEqual(delivered, [0]);
  assert.ok(synthCalls.length <= 2,
    `synthesized ${synthCalls.length} parts for a barged-in line; the rest would block the next reply's first audio`);
});

test('superseded before the line starts: zero synthesis, zero delivery', async () => {
  let synthCalls = 0;
  const result = await deliverLineParts({
    chunks: ['ek', 'do'],
    isStale: () => true,
    synthPart: async () => { synthCalls += 1; return audio(); },
    onPart: () => assert.fail('stale line delivered'),
  });
  assert.equal(synthCalls, 0);
  assert.equal(result.delivered, 0);
  assert.equal(result.stopped, true);
  assert.equal(result.failedIndex, -1);
});

// ---------------------------------------------------------------------------
// synthPartWithRetry: attempt bounds, deadline, slow-failure policy
// ---------------------------------------------------------------------------

const recordingSleep = (waits) => async (ms) => { waits.push(ms); };

test('fast failures retry up to maxAttempts, waits bounded, then give up honestly', async () => {
  const waits = [];
  let attempts = 0;
  const out = await synthPartWithRetry(
    async () => { attempts += 1; return null; },
    'line bhai', 0,
    { sleep: recordingSleep(waits), maxAttempts: 3 },
  );
  assert.equal(out, null);
  assert.equal(attempts, 3);
  assert.equal(waits.length, 2, 'one wait between attempts, none after the last');
  for (const w of waits) assert.ok(w >= 0 && w <= 5000, `retry wait ${w} ms out of bounds`);
});

test('fast failure then success: same part recovered, attempt count exact', async () => {
  const waits = [];
  let attempts = 0;
  const out = await synthPartWithRetry(
    async () => { attempts += 1; return attempts < 3 ? null : audio(3000); },
    'line bhai', 1,
    { sleep: recordingSleep(waits) },
  );
  assert.equal(out.buffer.length, 3000);
  assert.equal(attempts, 3);
});

test('tiny audio (<200 bytes) is a failure and retries; exactly 200 bytes counts', async () => {
  let attempts = 0;
  const out = await synthPartWithRetry(
    async () => { attempts += 1; return audio(attempts === 1 ? 50 : 200); },
    'line bhai', 0,
    { sleep: recordingSleep([]) },
  );
  assert.equal(attempts, 2);
  assert.equal(out.buffer.length, 200);
});

test('slow first-part failure is throttling: no retry doubling the silence', async () => {
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    let attempts = 0;
    const out = await synthPartWithRetry(
      async () => { attempts += 1; fakeNow += 5000; return null; }, // 5 s then dead (1006 shape)
      'pehli line bhai', 0,
      { startedAt: fakeNow, sleep: recordingSleep([]) },
    );
    assert.equal(out, null);
    assert.equal(attempts, 1, 'retrying a slow first-part failure at once deepens throttling');
  } finally {
    Date.now = realNow;
  }
});

test('slow rest-part failure retries once (playback covers it), then stops', async () => {
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    const waits = [];
    let attempts = 0;
    const out = await synthPartWithRetry(
      async () => { attempts += 1; fakeNow += 5000; return null; },
      'rest line bhai', 2,
      { sleep: recordingSleep(waits) },
    );
    assert.equal(out, null);
    assert.equal(attempts, 2, 'one slow retry for a rest part, never a third slow attempt');
    assert.equal(waits.length, 1);
    assert.ok(waits[0] >= 0 && waits[0] <= 3000, `slow-retry wait ${waits[0]} ms out of bounds`);
  } finally {
    Date.now = realNow;
  }
});

test('first-audio deadline aborts a hanging synthesis instead of 9 s of dead air', async () => {
  let attempts = 0;
  let sawAbort = false;
  const t0 = Date.now();
  const out = await synthPartWithRetry(
    (chunk, attempt, signal) => new Promise((resolve) => {
      attempts += 1;
      signal.addEventListener('abort', () => { sawAbort = true; resolve(null); }, { once: true });
    }),
    'pehli line bhai', 0,
    { startedAt: Date.now() - 11_850, firstDeadlineMs: 12_000 },
  );
  const elapsed = Date.now() - t0;
  assert.equal(out, null);
  assert.equal(sawAbort, true, 'attempt signal must fire at the deadline');
  assert.equal(attempts, 1, 'no fresh attempt after the first-audio deadline');
  assert.ok(elapsed < 1500, `deadline took ${elapsed} ms to bite`);
});

test('already past the first-audio deadline: synthesis is never even attempted', async () => {
  let attempts = 0;
  const out = await synthPartWithRetry(
    async () => { attempts += 1; return audio(); },
    'pehli line bhai', 0,
    { startedAt: Date.now() - 60_000, firstDeadlineMs: 12_000 },
  );
  assert.equal(out, null);
  assert.equal(attempts, 0);
});

test('stale/aborted between attempts stops retries immediately', async () => {
  let stale = false;
  let attempts = 0;
  const out = await synthPartWithRetry(
    async () => { attempts += 1; stale = true; return null; },
    'line bhai', 1,
    { isStale: () => stale, sleep: recordingSleep([]) },
  );
  assert.equal(out, null);
  assert.equal(attempts, 1);

  const ctl = new AbortController();
  ctl.abort();
  let attempts2 = 0;
  const out2 = await synthPartWithRetry(
    async () => { attempts2 += 1; return audio(); },
    'line bhai', 0,
    { signal: ctl.signal },
  );
  assert.equal(out2, null);
  assert.equal(attempts2, 0, 'pre-aborted epoch must not synthesize');
});

// ---------------------------------------------------------------------------
// ttsQueue: stale eviction, priority, deadline, shed bound, rapid supersede
// ---------------------------------------------------------------------------

test('queue: newer generation evicts queued older work; first audio jumps the queue', async () => {
  const q = createSingleFlightQueue({ maxQueued: 8 });
  const releaseRunning = await q.acquire({ priority: 1, scope: 'call', generation: 1 });
  assert.ok(releaseRunning);
  const oldRest1 = q.acquire({ priority: 1, scope: 'call', generation: 1 });
  const oldRest2 = q.acquire({ priority: 1, scope: 'call', generation: 1 });
  const otherCall = q.acquire({ priority: 1, scope: 'other', generation: 1 });
  const warmup = await q.acquire({ priority: 2, scope: 'warmup' });
  assert.equal(warmup, null, 'warm-up never queues behind real work');
  const newFirst = q.acquire({ priority: 0, scope: 'call', generation: 2 });
  assert.equal(await oldRest1, null, 'stale rest chunk evicted, never synthesized');
  assert.equal(await oldRest2, null);
  assert.ok(q.stats().evictedStale >= 2);
  releaseRunning();
  const releaseNew = await newFirst;
  assert.ok(releaseNew, 'new turn first audio gets the slot before older rest work');
  releaseNew();
  const releaseOther = await otherCall;
  assert.ok(releaseOther, 'a different call scope is not evicted by this call superseding');
  releaseOther();
});

test('queue: rapid supersede generations 1..10 — only the newest survives', async () => {
  const q = createSingleFlightQueue({ maxQueued: 16 });
  const releaseRunning = await q.acquire({ priority: 0, scope: 'call', generation: 0 });
  const pending = [];
  for (let g = 1; g <= 10; g += 1) pending.push(q.acquire({ priority: 1, scope: 'call', generation: g }));
  for (let g = 1; g <= 9; g += 1) assert.equal(await pending[g - 1], null, `generation ${g} evicted`);
  assert.equal(q.stats().evictedStale, 9);
  releaseRunning();
  const releaseNewest = await pending[9];
  assert.ok(releaseNewest, 'newest generation still gets the slot');
  releaseNewest();
});

test('queue: deadline and abort evict queued work; slot stays usable after', async () => {
  const q = createSingleFlightQueue({ maxQueued: 8 });
  const releaseRunning = await q.acquire({ priority: 0 });
  const timedOut = q.acquire({ priority: 1, deadlineMs: 30 });
  assert.equal(await timedOut, null, 'work that waited past its deadline is dropped, not spoken late');
  assert.equal(q.stats().evictedDeadline, 1);
  const ctl = new AbortController();
  const aborted = q.acquire({ priority: 1, signal: ctl.signal });
  ctl.abort();
  assert.equal(await aborted, null);
  assert.equal(q.stats().evictedAbort, 1);
  releaseRunning();
  const release = await q.acquire({ priority: 0 });
  assert.ok(release);
  release();
});

test('queue: bounded — overload sheds rest work, never first audio for a warm-up/rest', async () => {
  const q = createSingleFlightQueue({ maxQueued: 2 });
  const releaseRunning = await q.acquire({ priority: 0 });
  const rest1 = q.acquire({ priority: 1 });
  const rest2 = q.acquire({ priority: 1 });
  assert.equal(await q.acquire({ priority: 1 }), null, 'newcomer shed when queue is full of equals');
  const firstAudio = q.acquire({ priority: 0 });
  assert.equal(await rest1, null, 'oldest rest chunk shed to admit first audio');
  releaseRunning();
  const releaseFirst = await firstAudio;
  assert.ok(releaseFirst);
  releaseFirst();
  const releaseRest2 = await rest2;
  assert.ok(releaseRest2);
  releaseRest2();
});

test('queue: double release does not admit two syntheses at once', async () => {
  const q = createSingleFlightQueue({ maxQueued: 8 });
  const releaseA = await q.acquire({ priority: 0 });
  const b = q.acquire({ priority: 1 });
  const c = q.acquire({ priority: 1 });
  releaseA();
  releaseA(); // buggy caller
  const releaseB = await b;
  assert.ok(releaseB);
  const cState = await Promise.race([c.then(() => 'admitted'), tick(40).then(() => 'waiting')]);
  assert.equal(cState, 'waiting', 'second release must not free a slot that is now B\u2019s');
  releaseB();
  const releaseC = await c;
  assert.ok(releaseC);
  releaseC();
});

// ---------------------------------------------------------------------------
// edgeVoice via setEdgeFetch: 1006, truncation, abort, supersede, serialize
// ---------------------------------------------------------------------------

function installFetch(handler) {
  const state = { calls: [], active: 0, maxActive: 0 };
  E.setEdgeFetch(async (url, opts) => {
    const body = JSON.parse(String(opts?.body ?? '{}'));
    state.calls.push(body);
    state.active += 1;
    state.maxActive = Math.max(state.maxActive, state.active);
    try {
      return await handler(body, opts, state.calls.length);
    } finally {
      state.active -= 1;
    }
  });
  return state;
}
const okResponse = (bytes = 2000) => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.alloc(bytes, 1) });
const failResponse = () => ({ ok: false, status: 502, arrayBuffer: async () => Buffer.alloc(0) });
const hangUntilAbort = (opts) => new Promise((_, reject) => {
  opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
});

test('edge: 1006-style rejection returns null, next synthesis recovers on same voice', async () => {
  E.resetEdgeCircuit();
  const state = installFetch(async (body, opts, n) => {
    if (n === 1) throw new Error('ConnectionClosedBeforeAudio 1006');
    return okResponse(2500);
  });
  assert.equal(await E.edgeSpeech('pehli line bhai suno', { voice: ANDREW, timeoutMs: 5000 }), null);
  const out = await E.edgeSpeech('pehli line bhai suno', { voice: ANDREW, timeoutMs: 5000 });
  assert.equal(out.buffer.length, 2500);
  assert.deepEqual(state.calls.map((c) => c.voice), [ANDREW, ANDREW], 'retry is same voice, never a substitute');
});

test('edge: truncated stream and tiny body are failures, never part-spoken success', async () => {
  E.resetEdgeCircuit();
  let n = 0;
  installFetch(async () => {
    n += 1;
    if (n === 1) {
      // 5000 real bytes, then the connection dies: must not count.
      let reads = 0;
      return {
        ok: true, status: 200,
        body: { getReader: () => ({ read: async () => {
          reads += 1;
          if (reads === 1) return { done: false, value: new Uint8Array(5000) };
          throw new Error('socket closed 1006');
        } }) },
      };
    }
    if (n === 2) return okResponse(120); // not real audio
    return okResponse(2000);
  });
  assert.equal(await E.edgeSpeech('line bhai', { voice: ANDREW, timeoutMs: 5000 }), null);
  assert.equal(await E.edgeSpeech('line bhai', { voice: ANDREW, timeoutMs: 5000 }), null);
  const out = await E.edgeSpeech('line bhai', { voice: ANDREW, timeoutMs: 5000 });
  assert.equal(out.buffer.length, 2000);
});

test('edge: concurrent calls serialize; queued first audio overtakes queued rest', async () => {
  E.resetEdgeCircuit();
  const state = installFetch(async () => { await tick(30); return okResponse(); });
  const [a, b, c] = await Promise.all([
    E.edgeSpeech('alpha running line', { voice: ANDREW, timeoutMs: 5000, priority: 1 }),
    E.edgeSpeech('bravo rest line', { voice: ANDREW, timeoutMs: 5000, priority: 1 }),
    E.edgeSpeech('charlie first audio', { voice: ANDREW, timeoutMs: 5000, priority: 0 }),
  ]);
  assert.ok(a && b && c);
  assert.equal(state.maxActive, 1, 'never two live connections to Microsoft from this IP');
  assert.deepEqual(state.calls.map((x) => x.text),
    ['alpha running line', 'charlie first audio', 'bravo rest line']);
});

test('edge: barge-in abort kills running synthesis fast and frees the slot', async () => {
  E.resetEdgeCircuit();
  installFetch(async (body, opts) => {
    if (body.text.includes('hanging')) return hangUntilAbort(opts);
    return okResponse();
  });
  const ctl = new AbortController();
  const t0 = Date.now();
  const pending = E.edgeSpeech('hanging line bhai', { voice: ANDREW, timeoutMs: 20000, signal: ctl.signal });
  await tick(25);
  ctl.abort();
  assert.equal(await pending, null);
  assert.ok(Date.now() - t0 < 600, `abort took ${Date.now() - t0} ms to stop synthesis`);
  const out = await E.edgeSpeech('nayi line bhai', { voice: ANDREW, timeoutMs: 5000, priority: 0 });
  assert.ok(out, 'next reply first audio must not wait behind the barged-in synthesis');
});

test('edge: first-byte timeout fails a hanging sidecar call and frees the slot', async () => {
  E.resetEdgeCircuit();
  installFetch(async (body, opts) => {
    if (body.text.includes('hanging')) return hangUntilAbort(opts);
    return okResponse();
  });
  const t0 = Date.now();
  assert.equal(await E.edgeSpeech('hanging line bhai', { voice: ANDREW, timeoutMs: 60 }), null);
  assert.ok(Date.now() - t0 < 1000, `timeout took ${Date.now() - t0} ms`);
  assert.ok(await E.edgeSpeech('nayi line bhai', { voice: ANDREW, timeoutMs: 5000 }));
});

test('edge: superseded queued rest chunk is never fetched; new turn speaks', async () => {
  E.resetEdgeCircuit();
  let releaseGate;
  const gate = new Promise((r) => { releaseGate = r; });
  const state = installFetch(async (body) => {
    if (body.text.includes('pehli')) await gate;
    return okResponse();
  });
  const first = E.edgeSpeech('pehli line chal rahi hai', {
    voice: ANDREW, timeoutMs: 5000, priority: 0, scope: 'evening-call', generation: 1,
  });
  await tick(20); // first is running, gate held
  const staleRest = E.edgeSpeech('purani rest line mat bolo', {
    voice: ANDREW, timeoutMs: 5000, priority: 1, scope: 'evening-call', generation: 1,
  });
  const newTurn = E.edgeSpeech('nayi turn ki line bolo', {
    voice: ANDREW, timeoutMs: 5000, priority: 0, scope: 'evening-call', generation: 2,
  });
  assert.equal(await staleRest, null, 'stale queued chunk evicted before fetching');
  releaseGate();
  assert.ok(await first);
  assert.ok(await newTurn);
  assert.deepEqual(state.calls.map((c) => c.text),
    ['pehli line chal rahi hai', 'nayi turn ki line bolo'],
    'the stale chunk never reached the sidecar');
});

test('edge: warm-up priority is dropped while real work runs, never fetched', async () => {
  E.resetEdgeCircuit();
  let releaseGate;
  const gate = new Promise((r) => { releaseGate = r; });
  const state = installFetch(async (body) => {
    if (body.text.includes('real')) await gate;
    return okResponse();
  });
  const real = E.edgeSpeech('real line bhai', { voice: ANDREW, timeoutMs: 5000, priority: 0 });
  await tick(20);
  assert.equal(await E.edgeSpeech('Hi.', { voice: ANDREW, timeoutMs: 5000, priority: 2 }), null);
  releaseGate();
  assert.ok(await real);
  assert.deepEqual(state.calls.map((c) => c.text), ['real line bhai']);
});

// ---------------------------------------------------------------------------
// Integration: the evening shape — 1006 on first attempt, slow rest,
// whole line still spoken; and rest death after retries stays honest.
// ---------------------------------------------------------------------------

function lineSynthPart(scope, generation) {
  const startedAt = Date.now();
  return (chunk, i) => synthPartWithRetry(
    (c, attempt, signal) => E.edgeSpeech(c, {
      voice: ANDREW, timeoutMs: 5000, signal,
      priority: i === 0 ? 0 : 1, scope, generation,
    }).catch(() => null),
    chunk, i, { startedAt },
  );
}

test('integration: first attempt 1006, slow rest — whole long reply still spoken once each', async () => {
  E.resetEdgeCircuit();
  const chunks = splitSpokenChunks(LONG_REPLY);
  const state = installFetch(async (body, opts, n) => {
    if (n === 1) throw new Error('ConnectionClosedBeforeAudio 1006');
    await tick(30); // throttled but alive
    return okResponse(3000);
  });
  const delivered = [];
  const result = await deliverLineParts({
    chunks,
    synthPart: lineSynthPart('evening-integration', 1),
    onPart: (a, i) => delivered.push(i),
  });
  assert.equal(result.complete, true, `line incomplete: ${JSON.stringify(result)}`);
  assert.deepEqual(delivered, chunks.map((_, i) => i));
  assert.equal(state.maxActive, 1);
  // First chunk fetched twice (1006 + retry), every other chunk once,
  // and the fetched texts are exactly the reply chunks in order.
  assert.deepEqual(state.calls.slice(1).map((c) => c.text), chunks);
  assert.deepEqual(tokens(state.calls.slice(1).map((c) => c.text).join(' ')), tokens(LONG_REPLY));
});

test('integration: rest chunk dies on every retry — honest incomplete, later chunks unfetched', async () => {
  E.resetEdgeCircuit();
  const chunks = splitSpokenChunks(LONG_REPLY);
  assert.ok(chunks.length >= 3);
  const state = installFetch(async (body) => (body.text === chunks[1] ? failResponse() : okResponse()));
  const delivered = [];
  const result = await deliverLineParts({
    chunks,
    synthPart: lineSynthPart('evening-integration-fail', 1),
    onPart: (a, i) => delivered.push(i),
  });
  assert.equal(result.complete, false);
  assert.equal(result.delivered, 1);
  assert.equal(result.failedIndex, 1);
  assert.deepEqual(delivered, [0]);
  const fetched = state.calls.map((c) => c.text);
  assert.equal(fetched.filter((t) => t === chunks[0]).length, 1);
  assert.equal(fetched.filter((t) => t === chunks[1]).length, 3, 'rest part gets its same-voice retries');
  for (const later of chunks.slice(2)) {
    assert.ok(!fetched.includes(later), 'chunks after the failure must never be fetched');
  }
});

// ---------------------------------------------------------------------------
// Silence / noise phantom gates (stt exports)
// ---------------------------------------------------------------------------

test('phantom: silence hallucinations on tiny clips dropped, real short speech kept', () => {
  assert.equal(isPhantomTranscript('thank you for watching', { audioBytes: 30_000 }), true);
  assert.equal(isPhantomTranscript('Subtitles by Amara.org', { audioBytes: 30_000 }), true);
  assert.equal(isPhantomTranscript('bye', { audioBytes: 4_000 }), true, 'bare bye on a tiny clip is silence');
  assert.equal(cleanTranscript('bye', { audioBytes: 50_000 }), 'bye', 'a real bye must still end the call');
  assert.equal(isPhantomTranscript('you', { audioBytes: 4_000 }), true);
  assert.equal(cleanTranscript('you', { audioBytes: 50_000 }), 'you');
  assert.equal(isPhantomTranscript('...', { audioBytes: 4_000 }), true);
  assert.equal(isPhantomTranscript('', { audioBytes: 4_000 }), false, 'blank is blank, not a phantom turn');
  assert.equal(isPhantomTranscript('   ', { audioBytes: 4_000 }), false);
});

test('phantom: prompt/vocab echo dropped, real Hinglish about the same words kept', () => {
  assert.equal(
    isPhantomTranscript('B0SS HackerOne Bugcrowd bug bounty recon subdomain XSS IDOR'),
    true, 'the vocab list itself is Whisper echoing its prompt on noise',
  );
  assert.equal(isPhantomTranscript('kal subah baat karte hain'), true, 'style-prompt echo');
  assert.equal(cleanTranscript('bhai XSS wala bug mila kya report mein'),
    'bhai XSS wala bug mila kya report mein');
  assert.equal(cleanTranscript('bhai report check karo abhi'), 'bhai report check karo abhi');
  assert.equal(cleanTranscript('haan bhai hunt shuru kar do abhi'),
    'haan bhai hunt shuru kar do abhi');
});

test('phantom: Whisper silence signals gate short decodes only', () => {
  assert.equal(isSilenceDecode({ noSpeechProb: 0.9, avgLogprob: -0.2 }, 'kuch'), true);
  assert.equal(isSilenceDecode({ noSpeechProb: 0.6, avgLogprob: -1.5 }, 'kuch'), true);
  assert.equal(isSilenceDecode({ noSpeechProb: 0.6, avgLogprob: -0.5 }, 'kuch'), false);
  assert.equal(isSilenceDecode({ noSpeechProb: 0.1, avgLogprob: -0.2 }, 'bhai suno'), false);
  assert.equal(isSilenceDecode({ noSpeechProb: 0.95, avgLogprob: -2 }, 'x'.repeat(200)), false,
    'a long decode is speech even if the silence signals look bad');
  assert.equal(isSilenceDecode(null, 'kuch'), false);
  assert.equal(isSilenceDecode({}, 'kuch'), false);
});

// ---------------------------------------------------------------------------
// NEW behaviour the coordinator is adding — expected to FAIL pre-fix.
// ---------------------------------------------------------------------------

test('NEW (coordinator fix): fast-failure retries back off instead of hammering a throttled provider', async () => {
  // Evening shape: Edge 1006s under load; retrying instantly (wait 0)
  // re-hammers the same throttled IP. Backoff must be real (a flat
  // cooldown or growing), while bounded so first audio is not dead air.
  const waits = [];
  let attempts = 0;
  const out = await synthPartWithRetry(
    async () => { attempts += 1; return attempts < 3 ? null : audio(); },
    'pehli line bhai', 0,
    { sleep: recordingSleep(waits) },
  );
  assert.ok(out, 'part eventually synthesized');
  assert.equal(waits.length, 2);
  assert.ok(waits[0] >= 200, `first retry wait ${waits[0]} ms: instant retry hammers a throttled provider`);
  assert.ok(waits[1] >= waits[0], `backoff must not shrink: waits were ${JSON.stringify(waits)}`);
  assert.ok(waits[1] <= 3000, `backoff ${waits[1]} ms too long for a live call`);
});

test('NEW (coordinator fix): no hedge synthesis in the call path', async () => {
  const source = await readFile(new URL('../src/services/voice.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /synthesizeHedged/,
    'call path must not start a second (hedge) synthesis that replaces/aborts the first');
  assert.doesNotMatch(source, /hedgeDelaysMs:\s*\[0,\s*[1-9]/,
    'no delayed hedge attempt in the call path');
});

test('NEW (coordinator fix): no warm-up synthesis in the call path', async () => {
  const source = await readFile(new URL('../src/services/voice.js', import.meta.url), 'utf8');
  const callSites = source.match(/(?<!function )warmEdgeVoice\(/g) ?? [];
  assert.equal(callSites.length, 0,
    `warmEdgeVoice still called from ${callSites.length} call-path site(s); a warm-up is a real ` +
    'connection to Microsoft and competes with the reply\u2019s own first audio');
});

test('NEW (coordinator fix): repeated direct synthesis failures open the circuit', async () => {
  // Silent first line, provider none: if direct edgeSpeech failures
  // never trip the breaker, EVERY turn pays the full throttled wait
  // (5045 ms / 9181 ms live) instead of captioning fast while Edge rests.
  E.resetEdgeCircuit();
  const state = installFetch(async () => failResponse());
  try {
    for (let i = 0; i < 6; i += 1) {
      assert.equal(await E.edgeSpeech(`line ${i} bhai`, { voice: ANDREW, timeoutMs: 5000 }), null);
    }
    assert.equal(E.edgeCircuitOpen(), true, 'six consecutive failures (two whole parts) must open the circuit');
    const callsBefore = state.calls.length;
    assert.equal(await E.edgeSpeech('ek aur line bhai', { voice: ANDREW, timeoutMs: 5000 }), null);
    assert.equal(state.calls.length, callsBefore, 'open circuit must not fetch at all');
  } finally {
    E.resetEdgeCircuit();
  }
});

test.after(() => {
  E.setEdgeFetch(null);
  E.resetEdgeCircuit();
});
