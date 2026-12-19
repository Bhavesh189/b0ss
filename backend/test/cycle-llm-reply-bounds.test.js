/**
 * Cron cycle 2026-12-19 (backend): the LLM client read provider replies
 * unbounded — res.json() for non-streaming answers and embeddings,
 * res.text() for error bodies (only 300 chars are ever logged), and the
 * SSE stream accumulated content/buffer with no byte cap at all. A
 * misbehaving provider or relay could balloon the 1 GB VM inside one
 * call. Now: success JSON + stream capped at LLM_MAX_BYTES (8 MiB),
 * error detail at 256 KiB, embeddings at 16 MiB, over-cap cancels the
 * stream and surfaces as a clean provider error / local-embed fallback.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

let server;
let llm;

const MiB = 1024 * 1024;

before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      if (req.url.endsWith('/embeddings')) {
        // Oversized embeddings reply: one vector padded past the cap.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ embedding: [0.1], pad: 'x'.repeat(17 * MiB) }] }));
      }
      const model = body.model;
      if (model === 'huge-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          choices: [{ message: { content: 'x'.repeat(9 * MiB) }, finish_reason: 'stop' }],
        }));
      }
      if (model === 'huge-stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const chunk = `data: ${JSON.stringify({ choices: [{ delta: { content: 'y'.repeat(512 * 1024) } }] })}\n\n`;
        for (let i = 0; i < 20; i += 1) res.write(chunk); // ~10 MiB of deltas
        return res.end('data: [DONE]\n\n');
      }
      if (model === 'endless-error') {
        // Chunked error body that never ends: a bounded reader cancels
        // at the cap; res.text() would wait (and grow) forever.
        res.writeHead(400, { 'Content-Type': 'application/json' });
        const timer = setInterval(() => { if (!res.destroyed) res.write('x'.repeat(64 * 1024)); }, 5);
        res.on('close', () => clearInterval(timer));
        return undefined;
      }
      if (model === 'junk-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('this is not json');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 1 },
      }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.AI_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;
  process.env.AI_API_KEY = 'test-key';
  process.env.AI_MODEL = 'ok-model';
  process.env.AI_EMBEDDING_MODEL = 'embed-model';
  llm = await import('../src/services/llm.js');
});

after(() => { server.closeAllConnections?.(); server.close(); });

const ask = (model, extra = {}) =>
  llm.chatCompletions({ messages: [{ role: 'user', content: 'hi' }], model, ...extra });

test('normal reply still passes through', async () => {
  const res = await ask('ok-model');
  assert.equal(res.content, 'hello');
});

test('oversized non-streaming JSON is refused, not parsed whole', async () => {
  await assert.rejects(ask('huge-json'), (err) => err.code === 'server' && err.provider === true);
});

test('oversized SSE stream is cut at the cap', async () => {
  let streamed = 0;
  await assert.rejects(
    ask('huge-stream', { stream: true, onDelta: (t) => { streamed += t.length; } }),
    (err) => err.code === 'server' && err.provider === true,
  );
  assert.ok(streamed <= 8 * MiB, `streamed ${streamed} chars before the cut`);
});

test('endless error body is cancelled at the detail cap, status kept', async () => {
  const outcome = await Promise.race([
    ask('endless-error').then(() => 'resolved', (err) => err),
    new Promise((r) => setTimeout(() => r('hung'), 5000)),
  ]);
  assert.notEqual(outcome, 'hung', 'error-body read hung on an endless body');
  assert.equal(outcome.providerStatus, 400);
});

test('non-JSON success body is a clean provider error, not a raw SyntaxError', async () => {
  await assert.rejects(ask('junk-json'), (err) => err.code === 'server' && err.provider === true);
});

test('oversized embeddings reply falls back to null', async () => {
  assert.equal(await llm.embedTexts(['hello']), null);
});
