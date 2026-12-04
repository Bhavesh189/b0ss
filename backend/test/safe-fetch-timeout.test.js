/**
 * safeFetch's timeout must cover the BODY read, not just the headers
 * (infinity round fix).
 *
 * fetch() resolves as soon as headers arrive, and the old code cleared the
 * abort timer right there — so a server that streams forever (an SSE turn
 * queued behind the running hunt did this for 77 min in hunt 2) hung the
 * tool call indefinitely. A timeout during the body read must surface as
 * 'The request timed out', not a swallowed empty body.
 *
 * No harness needed: safeFetch only needs config (test env) + a local
 * server; private targets are allowed for this file only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.NODE_ENV = 'test';
process.env.ALLOW_PRIVATE_NETWORK_TARGETS = 'true';

const { safeFetch } = await import('../src/services/scope.js');

let server;
let base;
test.before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/never-ends') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: hello\n\n');
      // Never ends: the old code waited on this forever.
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('hello');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => { await new Promise((r) => server.close(r)); });

test('a never-ending body times out instead of hanging', async () => {
  const started = Date.now();
  await assert.rejects(
    () => safeFetch(`${base}/never-ends`, { timeoutMs: 200 }),
    (err) => /timed out/i.test(err.message),
  );
  assert.ok(Date.now() - started < 5000, `timed out in ${Date.now() - started}ms`);
});

test('a normal fast response still works', async () => {
  const res = await safeFetch(`${base}/ok`, { timeoutMs: 5000 });
  assert.equal(res.status, 200);
  assert.equal(res.text(), 'hello');
});
