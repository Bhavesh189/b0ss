/**
 * Andrew stays B0SS's default voice, but when Microsoft is slow / failing for
 * Andrew, Brian answers so a call is never silent (Bhavesh, 2026-12-07
 * 16:03 IST; live that day: Andrew 502 after ~12 s, Brian 200 in ~3 s).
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

const reset = () => { asked.length = 0; E.resetEdgeFallback(); };

test('healthy Andrew: Andrew speaks, Brian is never asked', async () => {
  reset();
  behaviour[ANDREW] = { delay: 50, ok: true };
  behaviour[BRIAN] = { delay: 50, ok: true };
  const a = await E.edgeSpeechHedged('Hello.', { voice: ANDREW, timeoutMs: 5000 });
  assert.equal(a.voice, ANDREW);
  assert.deepEqual(asked, [ANDREW]);
  assert.equal(E.edgeFallbackActive(), false);
});

test('Andrew slow (no audio by the hedge time): Brian answers first', async () => {
  reset();
  behaviour[ANDREW] = { delay: 3000, ok: true };
  behaviour[BRIAN] = { delay: 50, ok: true };
  const t0 = Date.now();
  const a = await E.edgeSpeechHedged('Hello.', { voice: ANDREW, timeoutMs: 5000 });
  assert.equal(a.voice, BRIAN);
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
  assert.equal(E.edgeFallbackActive(), true, 'next replies start with Brian');
});

test('Andrew fails fast (502): Brian is asked at once, no hedge wait', async () => {
  reset();
  config.EDGE_TTS_HEDGE_MS = 4000;
  behaviour[ANDREW] = { delay: 10, ok: false };
  behaviour[BRIAN] = { delay: 50, ok: true };
  const t0 = Date.now();
  const a = await E.edgeSpeechHedged('Hello.', { voice: ANDREW, timeoutMs: 5000 });
  assert.equal(a.voice, BRIAN);
  assert.ok(Date.now() - t0 < 1000);
  config.EDGE_TTS_HEDGE_MS = 300;
});

test('while Brian holds, Brian starts first; a recovered Andrew can win back', async () => {
  reset();
  behaviour[ANDREW] = { delay: 10, ok: false };
  behaviour[BRIAN] = { delay: 20, ok: true };
  await E.edgeSpeechHedged('One.', { voice: ANDREW, timeoutMs: 5000 });
  asked.length = 0;
  const b = await E.edgeSpeechHedged('Two.', { voice: ANDREW, timeoutMs: 5000 });
  assert.equal(b.voice, BRIAN);
  assert.equal(asked[0], BRIAN, 'backup asked first while the hold is on');
  // Brian now down, Andrew back: Andrew speaks and the hold ends
  behaviour[ANDREW] = { delay: 20, ok: true };
  behaviour[BRIAN] = { delay: 10, ok: false };
  const c = await E.edgeSpeechHedged('Three.', { voice: ANDREW, timeoutMs: 5000 });
  assert.equal(c.voice, ANDREW);
  assert.equal(E.edgeFallbackActive(), false);
});

test('both down: null (the client voice takes over)', async () => {
  reset();
  behaviour[ANDREW] = { delay: 10, ok: false };
  behaviour[BRIAN] = { delay: 10, ok: false };
  assert.equal(await E.edgeSpeechHedged('Hello.', { voice: ANDREW, timeoutMs: 2000 }), null);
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

test('teardown', () => new Promise((r) => sidecar.close(r)));
