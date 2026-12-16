/**
 * Andrew stays B0SS's default voice, one voice per call (callfix-v2):
 * Andrew is tried ALONE with the full timeout; only on a hard failure is
 * Brian tried ONCE, sequentially — no parallel hedge race, no global
 * 10-minute hold flipping the order. The fallback is sticky PER CALL via
 * a caller-held callState: once a voice has spoken for a call, that call
 * stays on it; Andrew is retried only on the next call.
 * A fake voice-aware sidecar decides per voice how it answers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const { config } = await import('../src/config/env.js');
const E = await import('../src/services/edgeVoice.js');

const ANDREW = 'en-US-AndrewMultilingualNeural';
const BRIAN = 'en-US-BrianMultilingualNeural';
const behaviour = {}; // voice -> { delay, ok }
const asked = [];
const sidecar = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const { voice } = JSON.parse(body || '{}');
    asked.push(voice);
    const b = behaviour[voice] ?? { delay: 0, ok: true };
    setTimeout(() => {
      if (!b.ok) return res.writeHead(502).end('no');
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end(Buffer.alloc(2000, voice === ANDREW ? 1 : 2));
    }, b.delay);
  });
});
await new Promise((r) => sidecar.listen(0, '127.0.0.1', r));
config.EDGE_TTS_URL = `http://127.0.0.1:${sidecar.address().port}`;
config.EDGE_TTS_VOICE = ANDREW;
config.EDGE_TTS_FALLBACK_VOICE = BRIAN;
config.EDGE_TTS_HEDGE_MS = 300;

const reset = () => {
  asked.length = 0;
  E.resetEdgeFallback();
};

test('healthy Andrew: Andrew speaks, Brian is never asked', async () => {
  reset();
  behaviour[ANDREW] = { delay: 50, ok: true };
  behaviour[BRIAN] = { delay: 50, ok: true };
  const a = await E.edgeSpeechHedged('Hello.', { voice: ANDREW, timeoutMs: 5000 });
  assert.equal(a.voice, ANDREW);
  assert.deepEqual(asked, [ANDREW]);
  assert.equal(E.edgeFallbackActive(), false);
});

test('Andrew slow: NO parallel race — Brian is only asked after Andrew fails, and the reply still comes from one voice', async () => {
  reset();
  behaviour[ANDREW] = { delay: 3000, ok: true };
  behaviour[BRIAN] = { delay: 50, ok: true };
  const t0 = Date.now();
  const a = await E.edgeSpeechHedged('Hello.', { voice: ANDREW, timeoutMs: 5000 });
  assert.equal(a.voice, ANDREW, 'a slow-but-healthy Andrew still speaks; Brian never races it');
  assert.deepEqual(asked, [ANDREW]);
  assert.ok(Date.now() - t0 >= 2500, `Andrew was given its full timeout, took ${Date.now() - t0} ms`);
});

test('Andrew fails fast (502): Brian is tried once, sequentially', async () => {
  reset();
  behaviour[ANDREW] = { delay: 10, ok: false };
  behaviour[BRIAN] = { delay: 50, ok: true };
  const t0 = Date.now();
  const a = await E.edgeSpeechHedged('Hello.', { voice: ANDREW, timeoutMs: 5000 });
  assert.equal(a.voice, BRIAN);
  assert.deepEqual(asked, [ANDREW, BRIAN], 'sequential: Brian only after Andrew failed');
  assert.ok(Date.now() - t0 < 2000);
});

test('per-call stickiness: once Brian speaks for a call, that call stays on Brian; a new call retries Andrew', async () => {
  reset();
  behaviour[ANDREW] = { delay: 10, ok: false };
  behaviour[BRIAN] = { delay: 20, ok: true };
  const callState = { voice: null };
  const a = await E.edgeSpeechHedged('One.', { voice: ANDREW, timeoutMs: 5000, callState });
  assert.equal(a.voice, BRIAN);
  assert.equal(callState.voice, BRIAN, 'the call locked to Brian');
  // Andrew recovers mid-call: this call still uses Brian.
  behaviour[ANDREW] = { delay: 20, ok: true };
  asked.length = 0;
  const b = await E.edgeSpeechHedged('Two.', { voice: ANDREW, timeoutMs: 5000, callState });
  assert.equal(b.voice, BRIAN);
  assert.deepEqual(asked, [BRIAN], 'no Andrew request at all for the locked call');
  // A fresh call (new callState) retries Andrew first.
  asked.length = 0;
  const c = await E.edgeSpeechHedged('Three.', { voice: ANDREW, timeoutMs: 5000, callState: { voice: null } });
  assert.equal(c.voice, ANDREW);
  assert.deepEqual(asked, [ANDREW]);
});

test('per-call stickiness: a call that started on Andrew stays on Andrew even if Brian would be faster', async () => {
  reset();
  behaviour[ANDREW] = { delay: 20, ok: true };
  behaviour[BRIAN] = { delay: 5, ok: true };
  const callState = { voice: null };
  const a = await E.edgeSpeechHedged('One.', { voice: ANDREW, timeoutMs: 5000, callState });
  assert.equal(a.voice, ANDREW);
  asked.length = 0;
  const b = await E.edgeSpeechHedged('Two.', { voice: ANDREW, timeoutMs: 5000, callState });
  assert.equal(b.voice, ANDREW);
  assert.deepEqual(asked, [ANDREW]);
});

test('both down: null (the client voice takes over), and the call is not locked', async () => {
  reset();
  behaviour[ANDREW] = { delay: 10, ok: false };
  behaviour[BRIAN] = { delay: 10, ok: false };
  const callState = { voice: null };
  assert.equal(await E.edgeSpeechHedged('Hello.', { voice: ANDREW, timeoutMs: 2000, callState }), null);
  assert.equal(callState.voice, null, 'no lock on total failure: the next turn retries Andrew');
});

test('a voice the user picked is never swapped for Brian', async () => {
  reset();
  behaviour['hi-IN-MadhurNeural'] = { delay: 10, ok: false };
  assert.equal(await E.edgeSpeechHedged('Hello.', { voice: 'hi-IN-MadhurNeural', timeoutMs: 2000 }), null);
  assert.deepEqual(asked, ['hi-IN-MadhurNeural']);
});

test('backup turned off (empty): plain Andrew only', async () => {
  reset();
  config.EDGE_TTS_FALLBACK_VOICE = '';
  behaviour[ANDREW] = { delay: 10, ok: false };
  assert.equal(await E.edgeSpeechHedged('Hello.', { voice: ANDREW, timeoutMs: 2000 }), null);
  assert.deepEqual(asked, [ANDREW]);
  config.EDGE_TTS_FALLBACK_VOICE = BRIAN;
});

test('multi-turn en-hi-en on one callState: Andrew every turn, Brian never asked', async () => {
  reset();
  behaviour[ANDREW] = { delay: 10, ok: true };
  behaviour[BRIAN] = { delay: 5, ok: true };
  const callState = { voice: null };
  for (const [text, lang] of [['Hello boss.', 'en'], ['मुझे स्टेटस बताओ।', 'hi'], ['And the second one?', 'en']]) {
    const a = await E.edgeSpeechHedged(text, { voice: ANDREW, lang, timeoutMs: 5000, callState });
    assert.equal(a.voice, ANDREW, text);
  }
  assert.deepEqual(asked, [ANDREW, ANDREW, ANDREW]);
});

test('Andrew ok then hard-fails: locked call never cross-falls to Brian', async () => {
  reset();
  behaviour[ANDREW] = { delay: 10, ok: true };
  behaviour[BRIAN] = { delay: 5, ok: true };
  const callState = { voice: null };
  assert.equal((await E.edgeSpeechHedged('One.', { voice: ANDREW, timeoutMs: 5000, callState })).voice, ANDREW);
  behaviour[ANDREW] = { delay: 10, ok: false };
  asked.length = 0;
  assert.equal(await E.edgeSpeechHedged('Two.', { voice: ANDREW, timeoutMs: 5000, callState }), null,
    'locked voice failed: null (device caption), not Brian');
  assert.deepEqual(asked, [ANDREW], 'Brian never asked');
  assert.equal(callState.voice, ANDREW, 'lock survives the failure');
});

test('Brian locked then fails: null, Andrew not retried mid-call', async () => {
  reset();
  behaviour[ANDREW] = { delay: 10, ok: false };
  behaviour[BRIAN] = { delay: 10, ok: true };
  const callState = { voice: null };
  assert.equal((await E.edgeSpeechHedged('One.', { voice: ANDREW, timeoutMs: 5000, callState })).voice, BRIAN);
  behaviour[BRIAN] = { delay: 10, ok: false };
  behaviour[ANDREW] = { delay: 10, ok: true };
  asked.length = 0;
  assert.equal(await E.edgeSpeechHedged('Two.', { voice: ANDREW, timeoutMs: 5000, callState }), null);
  assert.deepEqual(asked, [BRIAN], 'only the locked voice is asked');
});

test('explicit user pick of Andrew (allowFallback:false) is never swapped for Brian', async () => {
  reset();
  behaviour[ANDREW] = { delay: 10, ok: false };
  behaviour[BRIAN] = { delay: 5, ok: true };
  const callState = { voice: BRIAN }; // even with a stale Brian lock
  assert.equal(await E.edgeSpeechHedged('Hello.', { voice: ANDREW, timeoutMs: 5000, callState, allowFallback: false }), null);
  assert.deepEqual(asked, [ANDREW]);
});

test('teardown', () => new Promise((r) => sidecar.close(r)));
