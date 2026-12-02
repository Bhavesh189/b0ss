/*
  The AI provider can answer 503 "high demand" for a while (Gemini does this).
  chatCompletions must retry, then fall back to the other configured model.
*/
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

let server;
const seen = [];

before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const { model } = JSON.parse(raw);
      seen.push(model);
      if (model === 'busy-model') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        return res.end('{"error":{"code":503,"message":"high demand"}}');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: `hello from ${model}` }, finish_reason: 'stop' }] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.AI_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;
  process.env.AI_API_KEY = 'test';
  process.env.AI_MODEL = 'busy-model';
  process.env.AI_FAST_MODEL = 'spare-model';
});

after(() => server.close());

test('busy model is retried, then the fast model answers', async () => {
  const { chatCompletions } = await import('../src/services/llm.js');
  const res = await chatCompletions({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.content, 'hello from spare-model');
  assert.equal(res.model, 'spare-model');
  assert.deepEqual(seen, ['busy-model', 'busy-model', 'busy-model', 'spare-model']);
});
