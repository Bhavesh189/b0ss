/**
 * Hunt graph (architecture upgrade worker 1): canonical asset dedup,
 * anchored exploration nodes, hypothesis ledger, frozen frontier,
 * idempotent tool-round ingest, brief/guard. Filesystem + pure only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-hunt-graph-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const {
  canonicalizeTarget, canonicalHost, templatePath, assetKeyFor, normalizeActor,
  emptyGraph, upsertAssetIn, addNodeIn, closeHypothesisIn, reopenHypothesisIn,
  freezePhaseIn, recordTestIn, frontierStatus, ingestToolRoundIn,
  graphBrief, guardState, loadGraph, ingestToolRound, recordHypothesisNode,
  closeHypothesis, freezePhase, recordTest, guardStateFor,
} = await import('../src/services/huntGraph.js');

const USER = '0123456789abcdef01234567';
let chatSeq = 0;
const chat = () => `graph-chat-${++chatSeq}`;

test('canonicalisation: ids templated, query values dropped, host normalised', () => {
  assert.equal(templatePath('/users/42/posts/9f3ac21bd4e5f60718293a4b'), '/users/{id}/posts/{hex}');
  assert.equal(templatePath('/'), '/');
  const a = canonicalizeTarget('https://API.Example.com:443/users/2?token=secret123&q=hi#frag');
  const b = canonicalizeTarget('https://api.example.com/users/99?q=bye&token=other');
  assert.equal(a.key, b.key, 'same endpoint template dedupes');
  assert.equal(a.key, 'endpoint:api.example.com/users/{id}?q&token');
  assert.ok(!a.key.includes('secret123'), 'query values never stored');
  assert.equal(assetKeyFor('example.com'), 'host:example.com');
  assert.equal(canonicalHost('*.Example.com'), 'example.com');
  assert.equal(canonicalizeTarget(''), null);
  assert.equal(normalizeActor('user-b'), 'B');
  assert.equal(normalizeActor('anonymous'), 'unauth');
  assert.equal(normalizeActor('admin'), null);
});

test('asset dedup: endpoint implies host, repeats refresh not duplicate', () => {
  const g = emptyGraph('c1');
  upsertAssetIn(g, 'https://api.example.com/users/1', { source: 'http_fetch' });
  upsertAssetIn(g, 'https://api.example.com/users/2', { source: 'http_fetch' });
  assert.equal(Object.keys(g.assets).length, 2, 'one endpoint + one host');
  const endpoint = g.assets['endpoint:api.example.com/users/{id}'];
  assert.equal(endpoint.seenCount, 2);
});

test('nodes: anchored, deduplicated, hypothesis needs an anchor', () => {
  const g = emptyGraph('c1');
  const first = addNodeIn(g, { kind: 'hypothesis', text: 'IDOR on user ids', anchors: ['https://api.example.com/users/1'] });
  const again = addNodeIn(g, { kind: 'hypothesis', text: '  idor   on user ids ', anchors: ['https://api.example.com/users/7'] });
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.equal(again.node.id, first.node.id);
  assert.throws(() => addNodeIn(g, { kind: 'finding', text: 'orphan claim' }), /anchored/);
  const fact = addNodeIn(g, { kind: 'fact', text: 'Server header: nginx' });
  assert.equal(fact.created, true, 'facts may be unanchored');
});

test('hypothesis ledger: close/reopen require a reason, first close wins', () => {
  const g = emptyGraph('c1');
  const { node } = addNodeIn(g, { kind: 'hypothesis', text: 'SSRF via webhook url', anchors: ['api.example.com'] });
  assert.throws(() => closeHypothesisIn(g, node.id, { status: 'refuted', reason: '' }), /reason is required/);
  assert.throws(() => closeHypothesisIn(g, node.id, { status: 'open', reason: 'nope nope' }), /Closing status/);
  const closed = closeHypothesisIn(g, node.id, { status: 'refuted', reason: 'internal URL refused with 400 twice' });
  assert.equal(closed.changed, true);
  assert.equal(node.status, 'refuted');
  const reclose = closeHypothesisIn(g, node.id, { status: 'confirmed', reason: 'changed my mind' });
  assert.equal(reclose.changed, false);
  assert.equal(node.status, 'refuted');
  assert.throws(() => reopenHypothesisIn(g, node.id, { reason: '' }), /reason is required/);
  reopenHypothesisIn(g, node.id, { reason: 'new redirect parameter found' });
  assert.equal(node.status, 'open');
  assert.equal(node.ledger.length, 3, 'open + close + reopen all recorded');
});

test('frontier: frozen denominator never drifts, rotation picks least-covered asset', () => {
  const g = emptyGraph('c1');
  upsertAssetIn(g, 'https://a.example.com/login');
  upsertAssetIn(g, 'https://b.example.com/login');
  const { phase, frozen } = freezePhaseIn(g, { phase: 1, riskFamilies: ['access-control', 'xss'], actors: ['unauth', 'A', 'B'] });
  assert.equal(frozen, true);
  // 2 endpoints + 2 hosts = 4 assets x 2 families x 3 actors
  assert.equal(phase.denominator, 24);
  // New asset + test outside the frozen set: denominator must not move.
  recordTestIn(g, { asset: 'https://c.example.com/new', riskFamily: 'xss', actor: 'A', outcome: 'no-issue' });
  const again = freezePhaseIn(g, { phase: 1, riskFamilies: ['injection'] });
  assert.equal(again.frozen, false);
  assert.equal(again.phase.denominator, 24);
  let status = frontierStatus(g, { phase: 1 });
  assert.equal(status.total, 24);
  assert.equal(status.remaining, 24, 'outside-set test does not resolve frozen cells');
  recordTestIn(g, { asset: 'https://a.example.com/login', riskFamily: 'xss', actor: 'unauth', outcome: 'no-issue' });
  status = frontierStatus(g, { phase: 1 });
  assert.equal(status.tested, 1);
  assert.equal(status.remaining, 23);
  assert.ok(!status.next[0].assetKey.includes('a.example.com/login') || status.next[0].riskFamily !== 'xss');
});

test('frontier cap: maxCells truncates assets, denominator stays bounded', () => {
  const g = emptyGraph('c1');
  for (let i = 0; i < 20; i += 1) upsertAssetIn(g, `https://h${i}.example.com/x`);
  const { phase } = freezePhaseIn(g, { phase: 0, maxCells: 60 });
  assert.ok(phase.denominator <= 60);
  assert.ok(phase.truncatedAssets > 0);
});

test('ingest: settled round extracts assets/tests, idempotent by roundId, result URLs gated to known hosts', () => {
  const g = emptyGraph('c1');
  const round = {
    roundId: 'round-1',
    phase: 1,
    calls: [
      { name: 'http_fetch', args: { url: 'https://api.example.com/users/5', method: 'GET', riskFamily: 'access-control', actor: 'B' }, result: { ok: true, body: 'see https://api.example.com/users/5/orders and https://evil.example.net/x' } },
      { name: 'get_playbook', args: { bugClass: 'xss', target: 'api.example.com' }, result: { ok: true } },
      { name: 'http_fetch', args: { url: 'https://api.example.com/down', riskFamily: 'xss' }, ok: false, result: { ok: false } },
    ],
  };
  const summary = ingestToolRoundIn(g, round);
  assert.equal(summary.ingested, 3);
  assert.ok(g.assets['endpoint:api.example.com/users/{id}']);
  assert.ok(g.assets['endpoint:api.example.com/users/{id}/orders'], 'same-host result URL ingested');
  assert.ok(!Object.keys(g.assets).some((k) => k.includes('evil.example.net')), 'unknown host from result text refused');
  const cell = g.cells['endpoint:api.example.com/users/{id}|access-control|B'];
  assert.equal(cell?.status, 'tested');
  assert.equal(cell?.testCount, 1);
  const dup = ingestToolRoundIn(g, round);
  assert.equal(dup.skippedDuplicateRound, true);
  assert.equal(g.cells['endpoint:api.example.com/users/{id}|access-control|B'].testCount, 1, 'no double-count on replay');
});

test('brief + guard: compact, bounded, complete only when frontier resolved and hypotheses closed', () => {
  const g = emptyGraph('c1');
  upsertAssetIn(g, 'https://api.example.com/login');
  freezePhaseIn(g, { phase: 2, assetKeys: ['host:api.example.com'], riskFamilies: ['auth-session'], actors: ['unauth'] });
  const { node } = addNodeIn(g, { kind: 'hypothesis', text: 'login rate limit missing', anchors: ['api.example.com'] });
  let guard = guardState(g, { phase: 2 });
  assert.equal(guard.complete, false);
  assert.equal(guard.openHypothesisCount, 1);
  recordTestIn(g, { assetKey: 'host:api.example.com', riskFamily: 'auth-session', actor: 'unauth', outcome: 'no-issue' });
  guard = guardState(g, { phase: 2 });
  assert.equal(guard.frontier.complete, true);
  assert.equal(guard.complete, false, 'open hypothesis still blocks completion');
  closeHypothesisIn(g, node.id, { status: 'refuted', reason: 'lockout after 5 attempts' });
  assert.equal(guardState(g, { phase: 2 }).complete, true);
  const brief = graphBrief(g, { phase: 2, maxChars: 300 });
  assert.ok(brief.length <= 300);
  assert.match(brief, /frontier=1\/1/);
});

test('persistence: per-user/per-hunt file, locked wrappers round-trip', async () => {
  const chatId = chat();
  await ingestToolRound(USER, chatId, {
    roundId: 'r1',
    calls: [{ name: 'http_fetch', args: { url: 'https://api.example.com/me', riskFamily: 'access-control', actor: 'A' }, result: { ok: true } }],
  });
  const { node } = await recordHypothesisNode(USER, chatId, { text: 'B can read A profile', anchors: ['https://api.example.com/me'] });
  await freezePhase(USER, chatId, { phase: 1, riskFamilies: ['access-control'], actors: ['unauth', 'A', 'B'] });
  await recordTest(USER, chatId, { asset: 'https://api.example.com/me', riskFamily: 'access-control', actor: 'B', outcome: 'interesting' });
  let guard = await guardStateFor(USER, chatId, { phase: 1 });
  assert.equal(guard.openHypothesisCount, 1);
  assert.ok(guard.frontier.tested >= 1);
  await closeHypothesis(USER, chatId, node.id, { status: 'confirmed', reason: 'B got A profile JSON, retested' });
  guard = await guardStateFor(USER, chatId, { phase: 1 });
  assert.equal(guard.openHypothesisCount, 0);
  const loaded = await loadGraph(USER, chatId);
  assert.equal(loaded.version, 1);
  // Another hunt of the same user is a different graph.
  const other = await loadGraph(USER, chat());
  assert.equal(Object.keys(other.assets).length, 0);
});
