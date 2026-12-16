/**
 * A/B differential helper (architecture upgrade worker 1): JSON diff,
 * response comparison, scope-checked replay per actor, redacted evidence,
 * graph frontier/fact integration, hints (never findings).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-differential-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const { diffJson, compareResponses, runDifferential } = await import('../src/services/differential.js');
const { loadGraph } = await import('../src/services/huntGraph.js');
const { readEvidence } = await import('../src/services/evidence.js');

const USER = '0123456789abcdef01234567';
let chatSeq = 0;
const chat = () => `diff-chat-${++chatSeq}`;

test('diffJson: field diffs, volatile keys ignored, secrets redacted', () => {
  const diffs = diffJson(
    { id: 2, email: 'a@example.com', timestamp: 111, token: 'secrettoken123' },
    { id: 2, email: 'b@example.com', timestamp: 222, token: 'othertoken456' },
  );
  assert.deepEqual(diffs.map((d) => d.path), ['email', 'token']);
  assert.equal(diffs[1].a, '[redacted]');
  assert.deepEqual(diffJson({ a: { b: 1 } }, { a: { b: 1 } }), []);
  assert.equal(diffJson({ a: 1 }, { a: 1, b: 2 })[0].a, '(absent)');
});

test('compareResponses: dataSame modulo volatile JSON fields', () => {
  const a = { status: 200, body: '{"id":2,"request_id":"x1"}' };
  const b = { status: 200, body: '{"id":2,"request_id":"y9"}' };
  const cmp = compareResponses(a, b);
  assert.equal(cmp.bodySame, false);
  assert.equal(cmp.dataSame, true);
  assert.equal(cmp.statusSame, true);
  const denied = compareResponses(a, { status: 403, body: '{"error":"forbidden"}' });
  assert.equal(denied.dataSame, false);
  assert.equal(denied.statusB, 403);
});

test('runDifferential: B gets A data -> hint + evidence + frontier cells, credentials never stored', async () => {
  const chatId = chat();
  const scopeChecked = [];
  const out = await runDifferential(USER, chatId, {
    request: { method: 'GET', url: 'https://api.example.com/users/2/profile' },
    actors: [
      { label: 'unauth' },
      { label: 'A', headers: { Authorization: 'Bearer token-for-a-123' } },
      { label: 'B', headers: { Authorization: 'Bearer token-for-b-456' } },
    ],
    assertScope: async (url) => { scopeChecked.push(url); },
    transport: async (url, opts) => {
      const auth = opts.headers.Authorization ?? '';
      if (!auth) return { status: 401, headers: {}, body: '{"error":"login required"}' };
      // Broken access control: any logged-in user gets user 2's profile.
      return { status: 200, headers: {}, body: '{"id":2,"email":"a@example.com"}' };
    },
  });
  assert.equal(scopeChecked.length, 3, 'scope checked per actor replay');
  assert.equal(out.reference, 'A');
  assert.deepEqual(out.hints.map((h) => h.kind), ['possible-broken-access-control']);
  assert.equal(out.evidenceRefs.length, 3);
  assert.ok(!JSON.stringify(out).includes('token-for-a'), 'credentials not in return value');
  for (const ref of out.evidenceRefs) {
    const { evidence, hashOk } = await readEvidence(USER, chatId, ref);
    assert.equal(hashOk, true);
    assert.ok(!JSON.stringify(evidence).includes('token-for-'), 'credentials not in evidence');
  }
  const graph = await loadGraph(USER, chatId);
  const cells = Object.values(graph.cells).filter((c) => c.riskFamily === 'access-control');
  assert.deepEqual(cells.map((c) => c.actor).sort(), ['A', 'B', 'unauth']);
  assert.ok(cells.every((c) => c.status === 'tested'));
  const facts = Object.values(graph.nodes).filter((n) => n.kind === 'fact');
  assert.equal(facts.length, 1);
  assert.match(facts[0].text, /hint only/);
});

test('runDifferential: proper 403 for B and unauth -> no hints', async () => {
  const chatId = chat();
  const out = await runDifferential(USER, chatId, {
    request: { method: 'GET', url: 'https://api.example.com/users/2/profile' },
    actors: [
      { label: 'unauth' },
      { label: 'A', headers: { Authorization: 'Bearer token-for-a-123' } },
      { label: 'B', headers: { Authorization: 'Bearer token-for-b-456' } },
    ],
    assertScope: async () => {},
    transport: async (url, opts) => {
      const auth = opts.headers.Authorization ?? '';
      if (auth.includes('token-for-a')) return { status: 200, headers: {}, body: '{"id":2}' };
      return { status: 403, headers: {}, body: '{"error":"forbidden"}' };
    },
  });
  assert.deepEqual(out.hints, []);
  assert.equal(out.results.find((r) => r.label === 'B').status, 403);
});

test('runDifferential: out-of-scope target throws before any replay (never a denied cell)', async () => {
  const chatId = chat();
  let fetched = 0;
  const { errors } = await import('../src/lib/errors.js');
  await assert.rejects(runDifferential(USER, chatId, {
    request: { method: 'GET', url: 'https://outside.example.net/users/2' },
    actors: [{ label: 'A' }, { label: 'B' }],
    assertScope: async () => { throw errors.forbidden('not in scope'); },
    transport: async () => { fetched += 1; return { status: 200, headers: {}, body: '{}' }; },
  }), /not in scope/);
  assert.equal(fetched, 0);
  const graph = await loadGraph(USER, chatId);
  const cells = Object.values(graph.authz?.cells ?? {});
  assert.ok(cells.every((c) => c.state !== 'denied'), 'scope refusal is not recorded as denied');
});
