/*
  Hybrid AI routing: laptop relay first (paid key), this server's own key as backup.
  relay up -> relay answers; relay 429/5xx/down -> direct answers; /health reports it.
*/
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const TOKEN = 'x'.repeat(40);
let relayServer;
let directServer;
let relayMode = 'ok'; // ok | 429 | 503 | hang
const relayHits = [];
const directHits = [];

function fakeProvider(name, hits, decide) {
  return http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      hits.push({ path: req.url, token: req.headers['x-relay-token'] ?? null, auth: req.headers.authorization ?? null });
      decide(req, res, raw);
    });
  });
}

before(async () => {
  relayServer = fakeProvider('relay', relayHits, (req, res) => {
    if (req.headers['x-relay-token'] !== TOKEN) return res.writeHead(401).end();
    if (req.url.endsWith('/health')) return res.writeHead(relayMode === 'hang' ? 503 : 200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    if (relayMode === '429') return res.writeHead(429).end('{"error":"quota"}');
    if (relayMode === '503') return res.writeHead(503).end('{"error":"busy"}');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'from relay' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  directServer = fakeProvider('direct', directHits, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'from direct' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  await Promise.all([new Promise((r) => relayServer.listen(0, '127.0.0.1', r)), new Promise((r) => directServer.listen(0, '127.0.0.1', r))]);
  process.env.AI_RELAY_URL = `http://127.0.0.1:${relayServer.address().port}/ai/v1`;
  process.env.AI_RELAY_TOKEN = TOKEN;
  process.env.AI_BASE_URL = `http://127.0.0.1:${directServer.address().port}/v1`;
  process.env.AI_API_KEY = 'render-free-key';
  process.env.AI_MODEL = 'm';
});

after(() => {
  relayServer.close();
  directServer.close();
});

const ask = async () => {
  const { chatCompletions } = await import('../src/services/llm.js');
  return chatCompletions({ messages: [{ role: 'user', content: 'hi' }] });
};

test('relay up -> the relay answers, with the relay token and not the direct key', async () => {
  const { resetRelayCache, relayStatus } = await import('../src/services/llm.js');
  resetRelayCache();
  assert.equal(await relayStatus(), 'up');
  const res = await ask();
  assert.equal(res.content, 'from relay');
  assert.equal(res.route, 'relay');
  const hit = relayHits.find((h) => h.path.endsWith('/chat/completions'));
  assert.equal(hit.token, TOKEN);
  assert.equal(hit.auth, null, 'Render key never goes to the relay');
  assert.equal(directHits.length, 0);
});

test('relay 429 -> falls back to the direct key in the same call', async () => {
  const { resetRelayCache } = await import('../src/services/llm.js');
  resetRelayCache();
  relayMode = '429';
  const res = await ask();
  assert.equal(res.content, 'from direct');
  assert.equal(res.route, 'direct');
  assert.equal(directHits.at(-1).auth, 'Bearer render-free-key');
});

test('after a failure the relay is skipped (cached down) until the next health check', async () => {
  const before = relayHits.length;
  const res = await ask();
  assert.equal(res.route, 'direct');
  assert.equal(relayHits.length, before, 'no relay traffic while marked down');
});

test('relay 503 -> direct', async () => {
  const { resetRelayCache } = await import('../src/services/llm.js');
  resetRelayCache();
  relayMode = '503';
  assert.equal((await ask()).route, 'direct');
});

test('relay unreachable -> direct; health says down', async () => {
  const { resetRelayCache, relayStatus, relayInfo } = await import('../src/services/llm.js');
  const { config, reloadConfig } = await import('../src/config/env.js');
  process.env.AI_RELAY_URL = 'http://127.0.0.1:9/ai/v1'; // nothing listens on port 9
  reloadConfig();
  resetRelayCache();
  assert.equal((await ask()).route, 'direct');
  assert.equal(await relayStatus(), 'down');
  assert.equal(relayInfo().state, 'down');
  assert.ok(config.aiRelayConfigured);
});

test('wrong relay token -> relay health fails -> direct', async () => {
  const { resetRelayCache, relayStatus } = await import('../src/services/llm.js');
  const { reloadConfig } = await import('../src/config/env.js');
  process.env.AI_RELAY_URL = `http://127.0.0.1:${relayServer.address().port}/ai/v1`;
  process.env.AI_RELAY_TOKEN = 'y'.repeat(40);
  relayMode = 'ok';
  reloadConfig();
  resetRelayCache();
  assert.equal(await relayStatus(), 'down');
  assert.equal((await ask()).route, 'direct');
});

test('no relay configured -> "off" and direct only', async () => {
  const { resetRelayCache, relayStatus } = await import('../src/services/llm.js');
  const { reloadConfig } = await import('../src/config/env.js');
  process.env.AI_RELAY_URL = '';
  reloadConfig();
  resetRelayCache();
  assert.equal(await relayStatus(), 'off');
  assert.equal((await ask()).route, 'direct');
});
