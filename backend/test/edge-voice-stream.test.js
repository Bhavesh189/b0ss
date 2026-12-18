/**
 * Streaming TTS passthrough (2026-12-17 latency): MP3 bytes reach the
 * caller as the sidecar produces them, hedged on first byte with the SAME
 * fixed voice; a dying attempt's bytes never reach the client.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const { config } = await import('../src/config/env.js');
const E = await import('../src/services/edgeVoice.js');

const ANDREW = 'en-US-AndrewMultilingualNeural';
let mode = 'stream';
let requests = 0;
const sidecar = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    requests += 1;
    const n = requests;
    if (mode === 'fail') return res.writeHead(502).end('no');
    if (mode === 'tiny-then-good' && n === 1) {
      // First attempt sends a few bytes then dies: must never be forwarded.
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.write(Buffer.alloc(50, 9));
      return setTimeout(() => res.destroy(), 30);
    }
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
    res.write(Buffer.alloc(1000, 1));
    setTimeout(() => { if (!res.destroyed) res.write(Buffer.alloc(1000, 2)); }, 60);
    setTimeout(() => { if (!res.destroyed) res.end(Buffer.alloc(500, 3)); }, 120);
  });
});
await new Promise((r) => sidecar.listen(0, '127.0.0.1', r));
config.EDGE_TTS_URL = `http://127.0.0.1:${sidecar.address().port}`;
config.EDGE_TTS_VOICE = ANDREW;
const reset = () => { mode = 'stream'; requests = 0; E.resetEdgeCircuit?.(); };

test('stream: complete-or-fail — bytes forward only after the chunk completes', async () => {
  // 2026-12-18 completion semantics: a truncated stream used to count
  // as success and the line stopped part-spoken. Now the chunk is
  // buffered until complete, then forwarded; first-audio pays the
  // full first-chunk download instead of first byte.
  reset();
  const at = [];
  const t0 = Date.now();
  const out = await E.edgeSpeechHedgedStream('Hello there.', {
    voice: ANDREW, timeoutMs: 5000, hedgeDelaysMs: [0, 700],
    onChunk: (c) => at.push({ ms: Date.now() - t0, bytes: c.length }),
  });
  assert.equal(out.voice, ANDREW);
  assert.equal(out.bytes, 2500);
  assert.equal(out.truncated, false);
  assert.ok(at.length >= 1, `forwarded chunks: ${JSON.stringify(at)}`);
  assert.equal(at.reduce((n, c) => n + c.bytes, 0), 2500);
  assert.equal(requests, 1, 'fast completion: hedge never fires');
});

test('stream: dying attempt bytes are discarded, hedged same voice wins', async () => {
  reset(); mode = 'tiny-then-good';
  const chunks = [];
  const out = await E.edgeSpeechHedgedStream('Hello there.', {
    voice: ANDREW, timeoutMs: 5000, hedgeDelaysMs: [0, 50],
    onChunk: (c) => chunks.push(c),
  });
  assert.equal(out.voice, ANDREW);
  assert.equal(out.bytes, 2500);
  assert.ok(chunks.every((c) => c[0] !== 9), 'no bytes from the dying attempt reached the client');
});

test('stream: all attempts fail -> null, no chunks forwarded', async () => {
  reset(); mode = 'fail';
  const chunks = [];
  const out = await E.edgeSpeechHedgedStream('Hello there.', {
    voice: ANDREW, timeoutMs: 5000, hedgeDelaysMs: [0, 50],
    onChunk: (c) => chunks.push(c),
  });
  assert.equal(out, null);
  assert.equal(chunks.length, 0);
});

test.after(() => sidecar.close());
