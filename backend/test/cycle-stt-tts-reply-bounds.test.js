/**
 * Cron cycle 2026-12-19 (backend): the STT/TTS client in stt.js read
 * provider replies unbounded — res.json() for Whisper transcripts (both
 * the OpenAI-compatible and legacy paths) and res.arrayBuffer() for
 * synthesized speech, and error bodies were never consumed or cancelled.
 * A misbehaving provider could balloon the 1 GB VM inside one call turn.
 * Now: transcript JSON capped at 4 MiB, speech audio at 16 MiB (a
 * 1000-char line is ~1-2 MiB of mp3), over-cap cancels the stream and
 * surfaces as the existing provider error / null, error bodies cancelled.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

let server;
let stt;
let mode = 'ok';
let errorBodyClosed = false;

const MiB = 1024 * 1024;

before(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url.endsWith('/audio/speech')) {
        if (mode === 'huge-audio') {
          res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
          for (let i = 0; i < 17; i += 1) res.write(Buffer.alloc(MiB, 7));
          return res.end();
        }
        if (mode === 'error') {
          // Endless chunked error body: only a cancel closes it promptly.
          res.writeHead(500, { 'Content-Type': 'application/json' });
          let writes = 0;
          const timer = setInterval(() => {
            // Bounded total: an unread socket must not balloon this process.
            if (!res.destroyed && writes < 100) { writes += 1; res.write('x'.repeat(64 * 1024)); }
          }, 5);
          res.on('close', () => { clearInterval(timer); errorBodyClosed = true; });
          return undefined;
        }
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        return res.end(Buffer.from('fake-mp3-bytes'));
      }
      // /audio/transcriptions
      if (mode === 'huge-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"text":"hello bhai","language":"hindi","pad":"');
        for (let i = 0; i < 5; i += 1) res.write('x'.repeat(MiB));
        return res.end('"}');
      }
      if (mode === 'junk-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('"just a string"');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ text: 'hello bhai', language: 'hindi', segments: [] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  process.env.STT_PROVIDER = 'openai';
  process.env.STT_BASE_URL = base;
  process.env.STT_API_KEY = 'test-key';
  process.env.STT_MODEL = 'whisper-test'; // no fallback model: one attempt
  process.env.TTS_PROVIDER = 'openai';
  process.env.TTS_BASE_URL = base;
  process.env.TTS_API_KEY = 'test-key';
  stt = await import('../src/services/stt.js');
});

after(() => { server.closeAllConnections?.(); server.close(); });

test('normal transcript and speech still pass through', async () => {
  mode = 'ok';
  const out = await stt.transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'en' });
  assert.equal(out.text, 'hello bhai');
  const audio = await stt.serverSpeech('hello bhai');
  assert.equal(audio.buffer.toString(), 'fake-mp3-bytes');
  assert.equal(audio.mimeType, 'audio/mpeg');
});

test('oversized transcript JSON is refused, not parsed whole', async () => {
  mode = 'huge-json';
  const out = await stt.transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'en' });
  assert.equal(out.error, 'provider');
  assert.equal(out.text, undefined);
});

test('non-object transcript JSON is a provider error, not an empty turn', async () => {
  mode = 'junk-json';
  const out = await stt.transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'en' });
  assert.equal(out.error, 'provider');
});

test('oversized speech audio is refused, not buffered whole', async () => {
  mode = 'huge-audio';
  assert.equal(await stt.serverSpeech('hello bhai'), null);
});

test('speech error body is cancelled instead of held open', async () => {
  mode = 'error';
  errorBodyClosed = false;
  assert.equal(await stt.serverSpeech('hello bhai'), null);
  const deadline = Date.now() + 3000;
  while (!errorBodyClosed && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(errorBodyClosed, true, 'server saw the error stream close');
});
