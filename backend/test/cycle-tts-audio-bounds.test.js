/**
 * Cron cycle 2026-12-19 (backend): every TTS audio path outside stt.js read
 * provider replies unbounded — Edge sidecar and Azure streamed into an
 * ever-growing chunks array (stall guard, but no byte cap), Google read
 * res.json() whole then base64-decoded it, Groq/Kokoro/Piper read
 * res.arrayBuffer() whole, the Kokoro/Piper voice-list probe read
 * res.json() whole, and error bodies were never cancelled. A misbehaving
 * sidecar/provider could balloon the 1 GB VM inside one call turn.
 * Now: speech audio capped at 16 MiB (same as stt.js; a 3000-char line is
 * ~1-2 MiB of mp3), Google's base64 JSON at 24 MiB with the decoded audio
 * still <=16 MiB, voice-list JSON at 1 MiB, over-cap = the existing
 * failure (null / ttsUnavailable / published voice list), error bodies
 * cancelled instead of holding the socket.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const MiB = 1024 * 1024;
let server;
let mode = 'ok';
let errorBodyClosed = false;
let edge;
let groq;
let voice;
let ttsProvider;

function hugeAudio(res) {
  res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
  for (let i = 0; i < 17; i += 1) res.write(Buffer.alloc(MiB, 7));
  return res.end();
}

before(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (mode === 'error') {
        // Endless chunked error body: only a cancel closes it promptly.
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        let writes = 0;
        const timer = setInterval(() => {
          if (!res.destroyed && writes < 100) { writes += 1; res.write('x'.repeat(64 * 1024)); }
        }, 5);
        res.on('close', () => { clearInterval(timer); errorBodyClosed = true; });
        return undefined;
      }
      if (req.url.endsWith('/v1/audio/voices') || req.url.endsWith('/voices')) {
        if (mode === 'huge-json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.write('{"voices":["only-one"],"pad":"');
          for (let i = 0; i < 2; i += 1) res.write('x'.repeat(MiB));
          return res.end('"}');
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ voices: ['af_heart'] }));
      }
      if (mode === 'huge-audio') return hugeAudio(res);
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      return res.end(Buffer.alloc(2000, 7));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.EDGE_TTS_URL = base;
  process.env.KOKORO_URL = base;
  process.env.PIPER_URL = base;
  process.env.STT_PROVIDER = 'openai';
  process.env.STT_BASE_URL = `${base}/v1`;
  process.env.STT_API_KEY = 'test-key';
  process.env.AZURE_SPEECH_KEY = 'test-key';
  process.env.AZURE_SPEECH_REGION = 'testregion';
  process.env.GOOGLE_TTS_API_KEY = 'test-key';
  edge = await import('../src/services/edgeVoice.js');
  groq = await import('../src/services/groqTts.js');
  voice = await import('../src/services/voice.js');
  ttsProvider = await import('../src/services/ttsProvider.js');
});

after(() => { server.closeAllConnections?.(); server.close(); });

const waitClosed = async () => {
  for (let i = 0; i < 50 && !errorBodyClosed; i += 1) await new Promise((r) => setTimeout(r, 20));
  return errorBodyClosed;
};

test('normal TTS audio still passes through on every path', async () => {
  mode = 'ok';
  assert.equal((await edge.edgeSpeech('hello bhai')).buffer.length, 2000);
  groq.resetGroqTtsUsage();
  assert.equal((await groq.groqSpeech('hello bhai')).buffer.length, 2000);
  assert.equal((await voice.synthesize({ voiceId: 'kokoro:af_heart', text: 'hello' })).buffer.length, 2000);
  assert.equal((await voice.synthesize({ voiceId: 'piper:en-test', text: 'hello' })).buffer.length, 2000);
});

test('oversized TTS audio is a failure, never buffered whole', async () => {
  mode = 'huge-audio';
  edge.resetEdgeCircuit();
  assert.equal(await edge.edgeSpeech('hello bhai'), null, 'edge');
  groq.resetGroqTtsUsage();
  assert.equal(await groq.groqSpeech('hello bhai'), null, 'groq');
  await assert.rejects(voice.synthesize({ voiceId: 'kokoro:af_heart', text: 'hello' }), 'kokoro');
  await assert.rejects(voice.synthesize({ voiceId: 'piper:en-test', text: 'hello' }), 'piper');
});

test('error bodies are cancelled, not left streaming', async () => {
  mode = 'error';
  errorBodyClosed = false;
  edge.resetEdgeCircuit();
  assert.equal(await edge.edgeSpeech('hello bhai'), null);
  assert.equal(await waitClosed(), true, 'edge error body closed');
  errorBodyClosed = false;
  groq.resetGroqTtsUsage();
  assert.equal(await groq.groqSpeech('hello bhai'), null);
  assert.equal(await waitClosed(), true, 'groq error body closed');
});

test('oversized voice-list JSON falls back to the published list', async () => {
  mode = 'huge-json';
  voice.clearVoicesCache();
  const { items } = await voice.listVoices();
  const kokoro = items.filter((i) => i.provider === 'kokoro');
  assert.ok(kokoro.length > 1, `published list, got ${kokoro.length}`);
  assert.ok(kokoro.some((i) => i.id === 'kokoro:af_heart'));
  voice.clearVoicesCache();
});

test('azure and google replies are bounded too', async () => {
  const realFetch = globalThis.fetch;
  try {
    // Azure: endless fast stream past the cap.
    globalThis.fetch = async () => new Response(
      new ReadableStream({
        start(controller) {
          for (let i = 0; i < 17; i += 1) controller.enqueue(new Uint8Array(MiB).fill(7));
          controller.close();
        },
      }),
      { status: 200, headers: { 'Content-Type': 'audio/mpeg' } },
    );
    assert.equal(await ttsProvider.azureProvider.synthesize('hello bhai'), null, 'azure huge');

    // Azure: normal audio still works.
    globalThis.fetch = async () => new Response(Buffer.alloc(2000, 7), { status: 200 });
    assert.equal((await ttsProvider.azureProvider.synthesize('hello bhai')).buffer.length, 2000, 'azure ok');

    // Google: base64 JSON past the cap.
    const hugeB64 = Buffer.alloc(17 * MiB, 7).toString('base64');
    globalThis.fetch = async () => new Response(JSON.stringify({ audioContent: hugeB64 }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(await ttsProvider.googleProvider.synthesize('hello bhai'), null, 'google huge');

    // Google: normal audio still works; junk audioContent is a failure.
    globalThis.fetch = async () => new Response(
      JSON.stringify({ audioContent: Buffer.alloc(2000, 7).toString('base64') }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
    assert.equal((await ttsProvider.googleProvider.synthesize('hello bhai')).buffer.length, 2000, 'google ok');
    globalThis.fetch = async () => new Response(JSON.stringify({ audioContent: 42 }), { status: 200 });
    assert.equal(await ttsProvider.googleProvider.synthesize('hello bhai'), null, 'google junk');
  } finally {
    globalThis.fetch = realFetch;
  }
});
