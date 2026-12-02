import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRelay } from '../src/relay.mjs';

const TOKEN = 'r'.repeat(40);
let upstream;
let relay;
let base;
const seenAuth = [];
const logs = [];

before(async () => {
  upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seenAuth.push(req.headers.authorization);
      const body = JSON.parse(raw);
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"hel"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"content":"lo"}}]}\n\n');
        return res.end('data: [DONE]\n\n');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'secret prompt answered' } }] }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  relay = createRelay({ token: TOKEN, upstream: `http://127.0.0.1:${upstream.address().port}/v1`, apiKey: 'laptop-key', maxBodyBytes: 2000, perMinute: 8, log: (l) => logs.push(l) });
  await new Promise((r) => relay.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${relay.address().port}/ai/v1`;
});

after(() => {
  relay.close();
  upstream.close();
});

const post = (body, token = TOKEN) => fetch(`${base}/chat/completions`, { method: 'POST', headers: { 'x-relay-token': token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('wrong or missing token -> 401, nothing forwarded', async () => {
  assert.equal((await post({ messages: [] }, 'wrong')).status, 401);
  assert.equal((await fetch(`${base}/health`)).status, 401);
  assert.equal(seenAuth.length, 0);
});

test('health with the right token', async () => {
  const res = await fetch(`${base}/health`, { headers: { 'x-relay-token': TOKEN } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test('forwards with the laptop key; prompts are not logged', async () => {
  const res = await post({ model: 'm', messages: [{ role: 'user', content: 'TOP-SECRET-PROMPT' }] });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).choices[0].message.content, 'secret prompt answered');
  assert.equal(seenAuth.at(-1), 'Bearer laptop-key');
  assert.ok(!logs.join('\n').includes('TOP-SECRET-PROMPT'));
});

test('streams SSE through', async () => {
  const res = await post({ model: 'm', stream: true, messages: [] });
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const text = await res.text();
  assert.match(text, /hel[\s\S]*lo[\s\S]*\[DONE\]/);
});

test('body limit and other routes', async () => {
  assert.equal((await post({ messages: [{ role: 'user', content: 'x'.repeat(5000) }] })).status, 413);
  const other = await fetch(`${base}/embeddings`, { method: 'POST', headers: { 'x-relay-token': TOKEN }, body: '{}' });
  assert.equal(other.status, 404);
});

test('rate limit -> 429', async () => {
  let last;
  for (let i = 0; i < 8; i += 1) last = await post({ messages: [] });
  assert.equal(last.status, 429);
});
