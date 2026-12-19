/**
 * Cron cycle 2026-12-19 (backend): sendOnce's timeout only covered the
 * wait for response headers — the timer was cleared the moment headers
 * arrived, so a provider/relay that then stalled (or dripped a byte at
 * a time) held the worker/call forever, and a caller abort mid-stream
 * never reached the reader either. Now the body phase has an idle
 * guard (AI_STREAM_IDLE_TIMEOUT_MS, default = AI_REQUEST_TIMEOUT_MS)
 * plus a total body deadline, and the caller's signal stays wired
 * until the body is fully read.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

let server;
let llm;
let disconnects = 0;
let busyHits = 0;

const delta = (text) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;

before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const model = body.model;
      res.on('close', () => { disconnects += 1; });
      if (model === 'stall-stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(delta('first'));
        return undefined; // then silence, forever
      }
      if (model === 'drip-stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const timer = setInterval(() => { if (!res.destroyed) res.write(delta('x')); }, 100);
        res.on('close', () => clearInterval(timer));
        return undefined;
      }
      if (model === 'slow-ok-stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        let n = 0;
        const timer = setInterval(() => {
          n += 1;
          if (res.destroyed) return clearInterval(timer);
          res.write(delta(`w${n} `));
          if (n === 5) { clearInterval(timer); res.end('data: [DONE]\n\n'); }
          return undefined;
        }, 100);
        res.on('close', () => clearInterval(timer));
        return undefined;
      }
      if (model === 'stall-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"choices":[{"message":{"content":"partial');
        return undefined;
      }
      if (model === 'busy-then-ok') {
        busyHits += 1;
        if (busyHits === 1) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.write('{"error":"busy, then silence');
          return undefined;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          choices: [{ message: { content: 'recovered' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 1 },
        }));
      }
      if (model === 'stall-error') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.write('{"error":"partial');
        return undefined;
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
  process.env.AI_REQUEST_TIMEOUT_MS = '2000';
  process.env.AI_STREAM_IDLE_TIMEOUT_MS = '300';
  llm = await import('../src/services/llm.js');
});

after(() => { server.closeAllConnections?.(); server.close(); });

const ask = (model, extra = {}) =>
  llm.chatCompletions({ messages: [{ role: 'user', content: 'hi' }], model, ...extra });

/** Resolves to the error, or 'hung' if the call never settles. */
const outcome = (promise, ms = 4000) => Promise.race([
  promise.then(() => 'resolved', (err) => err),
  new Promise((r) => setTimeout(() => r('hung'), ms)),
]);

test('healthy slow stream still completes (idle guard resets per chunk)', async () => {
  let seen = '';
  const res = await ask('slow-ok-stream', { stream: true, onDelta: (t) => { seen += t; } });
  assert.equal(seen, 'w1 w2 w3 w4 w5 ');
  assert.equal(res.content, 'w1 w2 w3 w4 w5 ');
});

test('stalled stream times out instead of hanging the worker', async () => {
  const started = Date.now();
  const err = await outcome(ask('stall-stream', { stream: true, onDelta: () => {} }));
  assert.notEqual(err, 'hung', 'stalled stream hung');
  assert.equal(err.provider, true);
  assert.match(err.message, /timed out|stopped responding/i);
  assert.ok(Date.now() - started < 3000, 'stall guard took too long');
});

test('dripping stream hits the total body deadline', async () => {
  const err = await outcome(ask('drip-stream', { stream: true, onDelta: () => {} }), 6000);
  assert.notEqual(err, 'hung', 'dripping stream hung past the total deadline');
  assert.equal(err.provider, true);
  assert.match(err.message, /timed out|stopped responding/i);
});

test('caller abort mid-stream cancels the read promptly', async () => {
  const controller = new AbortController();
  const beforeDisconnects = disconnects;
  const err = await outcome(ask('stall-stream', {
    stream: true,
    signal: controller.signal,
    onDelta: () => controller.abort(),
  }));
  assert.notEqual(err, 'hung', 'caller abort never reached the stream reader');
  assert.match(err.message, /cancelled/i);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(disconnects > beforeDisconnects, 'provider socket was not closed on abort');
});

test('stalled non-streaming body times out as a provider error', async () => {
  const err = await outcome(ask('stall-json'));
  assert.notEqual(err, 'hung', 'stalled JSON body hung');
  assert.equal(err.provider, true);
  assert.match(err.message, /timed out|stopped responding/i);
});

test('stalled error body still surfaces the status, promptly', async () => {
  const started = Date.now();
  const err = await outcome(ask('stall-error'));
  assert.notEqual(err, 'hung', 'stalled error body hung');
  assert.equal(err.providerStatus, 400);
  assert.ok(Date.now() - started < 3000, 'error-body stall guard took too long');
});

test('stalled 503 error body does not block the retry', async () => {
  const started = Date.now();
  const res = await Promise.race([
    ask('busy-then-ok'),
    new Promise((r) => setTimeout(() => r('hung'), 4000)),
  ]);
  assert.notEqual(res, 'hung');
  assert.equal(res.content, 'recovered');
  assert.equal(busyHits, 2);
  assert.ok(Date.now() - started < 3000, 'retry waited on the stalled error body');
});

test('throwing onDelta propagates and closes the stream', async () => {
  const beforeDisconnects = disconnects;
  const err = await outcome(ask('stall-stream', {
    stream: true,
    onDelta: () => { throw new Error('consumer boom'); },
  }));
  assert.notEqual(err, 'hung');
  assert.equal(err.message, 'consumer boom');
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(disconnects > beforeDisconnects, 'stream socket left open after onDelta threw');
});

test('caller abort during stalled non-streaming body cancels', async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  const err = await outcome(ask('stall-json', { signal: controller.signal }));
  assert.notEqual(err, 'hung');
  assert.match(err.message, /cancelled/i);
});

test('normal reply still passes through', async () => {
  const res = await ask('ok-model');
  assert.equal(res.content, 'hello');
});
