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
  closeFrontierCellsIn, closeFrontierCells, frontierBlocksCompletion, frontierNudgeText,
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
  assert.throws(() => closeHypothesisIn(g, node.id, { status: 'refuted', reason: '' }), /concrete reason/);
  assert.throws(() => closeHypothesisIn(g, node.id, { status: 'open', reason: 'nope nope' }), /Closing status/);
  const closed = closeHypothesisIn(g, node.id, { status: 'refuted', reason: 'internal URL refused with 400 on both probes; SSRF did not occur' });
  assert.equal(closed.changed, true);
  assert.equal(node.status, 'refuted');
  const reclose = closeHypothesisIn(g, node.id, { status: 'confirmed', reason: 'changed my mind after re-reading the earlier test evidence', evidenceRefs: ['ev-1'] });
  assert.equal(reclose.changed, false);
  assert.equal(node.status, 'refuted');
  assert.throws(() => reopenHypothesisIn(g, node.id, { reason: '' }), /concrete reason/);
  reopenHypothesisIn(g, node.id, { reason: 'new redirect parameter found on the login route' });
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
  // Endpoint test rolls up to its parent host cell (Cycle 1), so both the
  // endpoint cell and the host cell for xss/unauth are tested.
  assert.equal(status.tested, 2);
  assert.equal(status.remaining, 22);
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
  closeHypothesisIn(g, node.id, { status: 'refuted', reason: 'lockout after 5 attempts on the login form; rate limit exists' });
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
  await closeHypothesis(USER, chatId, node.id, { status: 'confirmed', reason: 'B got A profile JSON and the retest reproduced it again', evidenceRefs: ['ev-1'] });
  guard = await guardStateFor(USER, chatId, { phase: 1 });
  assert.equal(guard.openHypothesisCount, 0);
  const loaded = await loadGraph(USER, chatId);
  assert.equal(loaded.version, 1);
  // Another hunt of the same user is a different graph.
  const other = await loadGraph(USER, chat());
  assert.equal(Object.keys(other.assets).length, 0);
});

// ---- Cycle 1: coverage-frontier completion policy -------------------------
// A frozen cell is accounted for only when tested or closed WITH a recorded
// reason. Untested cells and legacy reason-less closes block completion.

test('frontier policy: untested cells block completion; recorded group closes unblock', () => {
  const g = emptyGraph('c1');
  upsertAssetIn(g, 'https://api.example.com/login');
  freezePhaseIn(g, { phase: 1, assetKeys: ['host:api.example.com'], riskFamilies: ['auth-session', 'access-control'], actors: ['unauth', 'A', 'B'] });
  let status = frontierStatus(g, { phase: 1 });
  assert.equal(status.total, 6);
  assert.equal(status.unresolved, 6);
  assert.equal(status.complete, false);
  assert.equal(frontierBlocksCompletion(status), true, 'shallow completion is blocked');
  assert.equal(guardState(g, { phase: 1 }).complete, false);

  // Test the unauth cells; A/B remain unaccounted and still block.
  recordTestIn(g, { assetKey: 'host:api.example.com', riskFamily: 'auth-session', actor: 'unauth', outcome: 'no-issue' });
  recordTestIn(g, { assetKey: 'host:api.example.com', riskFamily: 'access-control', actor: 'unauth', outcome: 'no-issue' });
  status = frontierStatus(g, { phase: 1 });
  assert.equal(status.accounted, 2);
  assert.equal(status.unresolved, 4);
  assert.equal(frontierBlocksCompletion(status), true);

  // Close actor groups with recorded reasons: the legitimate exit.
  const closedA = closeFrontierCellsIn(g, { phase: 1, actor: 'A', reason: 'no test account A was provided for this hunt' });
  assert.equal(closedA.closed, 2);
  const closedB = closeFrontierCellsIn(g, { phase: 1, actor: 'B', reason: 'no second test account B was provided for this hunt' });
  assert.equal(closedB.closed, 2);
  status = frontierStatus(g, { phase: 1 });
  assert.equal(status.closedWithReason, 4);
  assert.equal(status.accounted, 6);
  assert.equal(status.unresolved, 0);
  assert.equal(status.complete, true);
  assert.equal(frontierBlocksCompletion(status), false);
  assert.equal(guardState(g, { phase: 1 }).complete, true, 'legitimate completion path works');
  const cell = g.cells['host:api.example.com|auth-session|B'];
  assert.equal(cell.status, 'skipped');
  assert.match(cell.closeReason, /no second test account B/);
  assert.equal(cell.closedBy, 'agent');
  assert.ok(cell.closedAt);
});

test('frontier policy: close requires a reason and a selector; tested cells are never rewritten', () => {
  const g = emptyGraph('c1');
  upsertAssetIn(g, 'https://api.example.com/login');
  freezePhaseIn(g, { phase: 1, assetKeys: ['host:api.example.com'], riskFamilies: ['xss'], actors: ['unauth', 'A'] });
  assert.throws(() => closeFrontierCellsIn(g, { actor: 'A', reason: '' }), /concrete reason/);
  assert.throws(() => closeFrontierCellsIn(g, { reason: 'closing everything because the hunt looks done now' }), /without a selector/);
  assert.throws(() => closeFrontierCellsIn(g, { actor: 'admin', reason: 'no admin account was provided for this hunt at all' }), /Unknown actor/);
  assert.throws(() => closeFrontierCellsIn(g, { actor: 'A', status: 'tested', reason: 'trust me, this group was definitely tested earlier' }), /only be closed as blocked or skipped/);

  recordTestIn(g, { assetKey: 'host:api.example.com', riskFamily: 'xss', actor: 'unauth', outcome: 'no-issue' });
  const out = closeFrontierCellsIn(g, { asset: 'api.example.com', riskFamily: 'xss', reason: 'host retired mid-hunt and DNS no longer resolves for this asset' });
  assert.equal(out.matched, 2);
  assert.equal(out.closed, 1, 'only the untested cell closes');
  assert.equal(out.testedUntouched, 1, 'tested work stays tested');
  assert.equal(g.cells['host:api.example.com|xss|unauth'].status, 'tested');
  assert.equal(g.cells['host:api.example.com|xss|unauth'].closeReason, null);

  // First recorded reason wins.
  const again = closeFrontierCellsIn(g, { actor: 'A', reason: 'a different story about why this actor group was not tested' });
  assert.equal(again.alreadyClosed, 1);
  assert.match(g.cells['host:api.example.com|xss|A'].closeReason, /host retired/);
});

test('frontier policy: legacy reason-less closes do not complete; reason backfill repairs them', () => {
  const g = emptyGraph('c1');
  upsertAssetIn(g, 'https://api.example.com/login');
  freezePhaseIn(g, { phase: 1, assetKeys: ['host:api.example.com'], riskFamilies: ['xss'], actors: ['unauth'] });
  // Simulate a pre-policy graph document: skipped with no reason recorded.
  const cell = g.cells['host:api.example.com|xss|unauth'];
  cell.status = 'skipped';
  delete cell.closeReason;
  let status = frontierStatus(g, { phase: 1 });
  assert.equal(status.resolved, 1, 'historical display meaning kept');
  assert.equal(status.closedWithoutReason, 1);
  assert.equal(status.unresolved, 1);
  assert.equal(status.complete, false, 'a reason-less skip is not accounted for');
  assert.equal(frontierBlocksCompletion(status), true);
  assert.equal(status.next[0].status, 'skipped', 'nudge surface names the unexplained close');

  const out = closeFrontierCellsIn(g, { asset: 'api.example.com', riskFamily: 'xss', reason: 'no reflected-input surface exists anywhere on this host asset' });
  assert.equal(out.backfilled, 1);
  status = frontierStatus(g, { phase: 1 });
  assert.equal(status.complete, true);
  assert.equal(frontierBlocksCompletion(status), false);
});

test('frontier policy: no frozen frontier keeps old semantics; hypotheses still block independently', () => {
  const g = emptyGraph('c1');
  assert.equal(frontierBlocksCompletion(frontierStatus(g, { phase: 9 })), false, 'nothing frozen, nothing blocks');
  assert.equal(frontierBlocksCompletion(null), false, 'unreadable graph never traps a hunt');
  upsertAssetIn(g, 'https://api.example.com/login');
  freezePhaseIn(g, { phase: 1, assetKeys: ['host:api.example.com'], riskFamilies: ['xss'], actors: ['unauth'] });
  const { node } = addNodeIn(g, { kind: 'hypothesis', text: 'reflected q param', anchors: ['api.example.com'] });
  recordTestIn(g, { assetKey: 'host:api.example.com', riskFamily: 'xss', actor: 'unauth', outcome: 'no-issue' });
  assert.equal(frontierStatus(g, { phase: 1 }).complete, true);
  assert.equal(guardState(g, { phase: 1 }).complete, false, 'open hypothesis still blocks on its own');
  closeHypothesisIn(g, node.id, { status: 'refuted', reason: 'q is encoded on every route tested; reflection did not occur' });
  assert.equal(guardState(g, { phase: 1 }).complete, true);
});

test('frontier policy: host selector closes endpoint cells; phase scope is respected; nudge names exits', async () => {
  const g = emptyGraph('c1');
  upsertAssetIn(g, 'https://api.example.com/users/1');
  freezePhaseIn(g, { phase: 1, riskFamilies: ['access-control'], actors: ['B'] });
  // host + endpoint assets => 2 cells.
  assert.equal(frontierStatus(g, { phase: 1 }).total, 2);
  const out = closeFrontierCellsIn(g, { phase: 1, asset: 'api.example.com', actor: 'B', status: 'blocked', reason: 'bot wall 403 captcha on every probe of this asset surface', evidenceRefs: ['ev-1', 'ev-2'], closeEvidence: { validatedBy: 'code', artefactIds: ['ev-1', 'ev-2'], signals: ['status-403'] } });
  assert.equal(out.closed, 2, 'host group includes its endpoint cells');
  assert.equal(frontierStatus(g, { phase: 1 }).complete, true);

  const nudge = frontierNudgeText(
    { total: 30, unresolved: 7, phase: '2', next: [{ assetKey: 'host:api.example.com', riskFamily: 'access-control', actor: 'B', status: 'untested' }] },
    { phase: 2, huntCompleteCalled: true },
  );
  assert.match(nudge, /Frontier cells still unaccounted for/);
  assert.match(nudge, /close_frontier_cells/);
  assert.match(nudge, /api\.example\.com \[access-control\/B\]/);

  // Persistence wrapper round-trips through the locked file store.
  const chatId = chat();
  await freezePhase(USER, chatId, { phase: 1, assetKeys: [], riskFamilies: ['xss'], actors: ['unauth'] }).catch(() => null);
  const persisted = await closeFrontierCells(USER, chatId, { actor: 'B', reason: 'no account B was provided for this hunt at all' });
  assert.equal(persisted.matched, 0, 'no cells frozen yet: honest zero, no invented close');
});

test('frontier policy: endpoint tests roll up to the frozen host cell', () => {
  const g = emptyGraph('c1');
  upsertAssetIn(g, 'api.example.com');
  freezePhaseIn(g, { phase: 1, assetKeys: ['host:api.example.com'], riskFamilies: ['xss'], actors: ['unauth'] });
  assert.equal(frontierStatus(g, { phase: 1 }).unresolved, 1);
  // Real testing hits an endpoint URL, not the bare host.
  recordTestIn(g, { asset: 'https://api.example.com/search?q=1', riskFamily: 'xss', actor: 'unauth', outcome: 'no-issue', tool: 'http_fetch' });
  const status = frontierStatus(g, { phase: 1 });
  assert.equal(status.tested, 1, 'host cell resolved by the endpoint test');
  assert.equal(status.complete, true);
  assert.equal(g.cells['endpoint:api.example.com/search?q|xss|unauth'].status, 'tested');
});

test('frontier policy: freeze inherits endpoint tests recorded before the freeze', () => {
  const g = emptyGraph('c1');
  recordTestIn(g, { asset: 'https://api.example.com/search?q=1', riskFamily: 'xss', actor: 'unauth', outcome: 'no-issue', tool: 'http_fetch' });
  freezePhaseIn(g, { phase: 1, assetKeys: ['host:api.example.com'], riskFamilies: ['xss'], actors: ['unauth', 'B'] });
  const status = frontierStatus(g, { phase: 1 });
  assert.equal(status.tested, 1, 'unauth host cell inherited the endpoint test');
  assert.equal(status.unresolved, 1, 'actor B still unaccounted');
});
