/**
 * ONE fixed voice, always (Bhavesh 2026-12-17: voice changed every call).
 * Live logs: Edge 1006 failures fell back to Brian (per-call lock) or the
 * browser voice. Now the SAME voice is hedged (parallel identical
 * requests, first success wins); Brian is never asked, ever.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const { config } = await import('../src/config/env.js');
const E = await import('../src/services/edgeVoice.js');

const ANDREW = 'en-US-AndrewMultilingualNeural';
const BRIAN = 'en-US-BrianMultilingualNeural';
let behaviour = { delay: 10, ok: true };
let failFirst = 0;
const asked = [];
const sidecar = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const { voice } = JSON.parse(body || '{}');
    asked.push(voice);
    const fail = failFirst > 0 ? (failFirst--, true) : !behaviour.ok;
    setTimeout(() => {
      if (res.destroyed) return;
      if (fail) return res.writeHead(502).end('no');
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end(Buffer.alloc(2000, 1));
    }, behaviour.delay);
  });
});
await new Promise((r) => sidecar.listen(0, '127.0.0.1', r));
config.EDGE_TTS_URL = `http://127.0.0.1:${sidecar.address().port}`;
config.EDGE_TTS_VOICE = ANDREW;
config.EDGE_TTS_FALLBACK_VOICE = BRIAN;
const reset = () => { asked.length = 0; failFirst = 0; behaviour = { delay: 10, ok: true }; E.resetEdgeCircuit?.(); };
const FAST = { hedgeDelaysMs: [0, 100, 300] };

test('healthy: Andrew speaks once, Brian never asked', async () => {
  reset();
  const a = await E.edgeSpeechHedged('Hello.', { voice: ANDREW, timeoutMs: 5000, ...FAST });
  assert.equal(a.voice, ANDREW);
  assert.deepEqual(asked, [ANDREW]);
});

test('first attempt 1006-fails: same Andrew voice retries, never Brian', async () => {
  reset(); failFirst = 1;
  const a = await E.edgeSpeechHedged('Hello.', { voice: ANDREW, timeoutMs: 5000, ...FAST });
  assert.equal(a.voice, ANDREW);
  assert.ok(asked.length >= 2 && asked.every((v) => v === ANDREW), `only Andrew asked: ${asked}`);
});

test('slow first attempt: hedged identical request wins, still Andrew', async () => {
  reset(); behaviour = { delay: 800, ok: true };
  const t0 = Date.now();
  const a = await E.edgeSpeechHedged('Hello.', { voice: ANDREW, timeoutMs: 5000, ...FAST });
  assert.equal(a.voice, ANDREW);
  assert.ok(asked.every((v) => v === ANDREW));
  assert.ok(Date.now() - t0 < 1500);
});

test('all attempts fail: null, Brian still never asked, callState stays Andrew', async () => {
  reset(); behaviour = { delay: 10, ok: false };
  const callState = { voice: null };
  assert.equal(await E.edgeSpeechHedged('Hello.', { voice: ANDREW, timeoutMs: 2000, callState, ...FAST }), null);
  assert.ok(asked.every((v) => v === ANDREW), `only Andrew: ${asked}`);
  assert.equal(callState.voice, ANDREW);
});

test('multi-call multi-turn: Andrew every time', async () => {
  reset();
  for (let call = 0; call < 3; call++) {
    const callState = { voice: null };
    for (const text of ['Hello.', 'मुझे स्टेटस बताओ।', 'And then?']) {
      const a = await E.edgeSpeechHedged(text, { voice: ANDREW, timeoutMs: 5000, callState, ...FAST });
      assert.equal(a.voice, ANDREW);
    }
  }
  assert.ok(!asked.includes(BRIAN));
});

test('teardown', () => new Promise((r) => sidecar.close(r)));

test('circuit breaker: Edge down fails fast instead of 22 s silence every turn', async () => {
  reset(); behaviour = { delay: 10, ok: false };
  await E.edgeSpeechHedged('Hello.', { voice: ANDREW, timeoutMs: 5000, hedgeDelaysMs: [0] });
  await E.edgeSpeechHedged('Hello.', { voice: ANDREW, timeoutMs: 5000, hedgeDelaysMs: [0] });
  await E.edgeSpeechHedged('Hello.', { voice: ANDREW, timeoutMs: 5000, hedgeDelaysMs: [0] });
  const askedBefore = asked.length;
  const t0 = Date.now();
  const a = await E.edgeSpeech('Hello.', { voice: ANDREW, timeoutMs: 5000 });
  assert.equal(a, null);
  assert.equal(asked.length, askedBefore, 'open circuit does not even ask the sidecar');
  assert.ok(Date.now() - t0 < 200, 'fails fast');
  E.resetEdgeCircuit();
});
