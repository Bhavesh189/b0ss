/**
 * Cycle 5 systematic authorization matrix: classification table, redeclare
 * reclassification with zero requests, discovery dedup/caps/known-host,
 * credential-epoch staleness, close accounting, completion guard, unauth
 * strip, 429 not frontier-tested, state-changing guard, duplicate actors,
 * legacy graph backfill, redaction, blind feeder/outcome regression.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-authz-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');
const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const {
  applyBlindOutcomeIn, authzBrief, authzCompletionBlockers, authzNext, authzSummary,
  classifyObservation, closeAuthzCellsIn, deriveExpected, discoverFromAssetsIn,
  ensureAuthz, publicAuthzView, recordObservationIn, registerActorIn,
  stripAuthHeaders, syncLeadsIn, upsertResourceIn, AUTHZ_CAPS,
} = await import('../src/services/authzMatrix.js');
const { emptyGraph, graphBrief, guardState, ingestToolRoundIn, loadGraph, upsertAssetIn, withHuntGraph } =
  await import('../src/services/huntGraph.js');
const { runDifferential } = await import('../src/services/differential.js');
const { stripAuthHeaders: blindStrip } = await import('../src/services/blindCheck.js');
const { errors } = await import('../src/lib/errors.js');

const USER = '0123456789abcdef01234567';
let seq = 0;
const chat = () => `authz-chat-${++seq}`;
const URL1 = 'https://api.example.com/users/987654/profile';

function declaredGraph() {
  const graph = emptyGraph('c1');
  const resource = upsertResourceIn(graph, {
    url: URL1, method: 'GET', ownerActor: 'A', sensitivity: 'private', source: 'test',
  });
  return { graph, resource };
}
const obs = (over = {}) => ({
  status: 200, dataClass: 'own', dataSameAsOwner: false,
  sensitiveFieldNames: [], fieldPaths: ['id'], bodyLength: 20, ...over,
});

test('expectations: private/public/shared/unknown/admin-function + overrides', () => {
  assert.deepEqual(deriveExpected({ ownerActor: 'A', sensitivity: 'private', functionKind: 'object-read' }),
    { unauth: 'deny', A: 'allow', B: 'deny', admin: 'unknown' });
  assert.deepEqual(deriveExpected({ ownerActor: 'B', sensitivity: 'private', functionKind: 'object-read' }),
    { unauth: 'deny', B: 'allow', A: 'deny', admin: 'unknown' });
  assert.equal(deriveExpected({ ownerActor: 'public', sensitivity: 'public', functionKind: 'collection' }).unauth, 'allow');
  assert.deepEqual(deriveExpected({ ownerActor: 'shared', sensitivity: 'shared', functionKind: 'collection' }),
    { unauth: 'deny', A: 'allow', B: 'allow', admin: 'allow' });
  assert.deepEqual(deriveExpected({ ownerActor: 'unknown', sensitivity: 'unknown', functionKind: 'unknown' }),
    { unauth: 'unknown', A: 'unknown', B: 'unknown', admin: 'unknown' });
  assert.deepEqual(deriveExpected({ ownerActor: 'unknown', sensitivity: 'unknown', functionKind: 'admin-function' }),
    { unauth: 'deny', A: 'deny', B: 'deny', admin: 'allow' });
  // Overrides tighten only: a model can never override deny -> allow.
  assert.equal(deriveExpected({
    ownerActor: 'A', sensitivity: 'private', functionKind: 'object-read',
    expectedOverrides: { B: 'allow' },
  }).B, 'deny');
  assert.equal(deriveExpected({
    ownerActor: 'public', sensitivity: 'public', functionKind: 'collection',
    expectedOverrides: { unauth: 'deny' },
  }).unauth, 'deny');
});

test('classification table: denied/allowed/leak/suspected/unknown/errors', () => {
  const { resource } = declaredGraph();
  // Classification table assumes code-verified private sensitivity.
  resource.effectiveSensitivity = 'private';
  resource.expected = deriveExpected(resource);
  const ownerObs = obs({ dataClass: 'owner', sensitiveFieldNames: ['email', 'phone'] });
  const cases = [
    ['B', obs({ status: 403, dataClass: 'error' }), 'denied'],
    ['unauth', obs({ status: 401, dataClass: 'error' }), 'denied'],
    ['B', obs({ status: 404, dataClass: 'error' }), 'denied'], // owner 200
    ['unauth', obs({ dataClass: 'login' }), 'denied'],
    ['B', obs({ dataClass: 'empty', bodyLength: 2 }), 'denied'],
    ['B', obs({ dataClass: 'error' }), 'denied'],
    ['A', obs({ dataClass: 'owner' }), 'allowed'],
    ['B', obs({ dataSameAsOwner: true, dataClass: 'owner' }), 'leak'],
    ['B', obs({ sensitiveFieldNames: ['email', 'phone'] }), 'leak'], // full owner sensitive match
    ['B', obs({ sensitiveFieldNames: ['email'] }), 'suspected'], // partial overlap, different data
    ['B', obs({}), 'suspected'], // expected deny, different data
    ['B', obs({ status: 429, errorKind: 'rate-limited' }), 'unknown'],
    ['B', obs({ status: 503 }), 'unknown'],
    ['B', obs({ status: null, errorKind: 'transport' }), 'unknown'],
    ['B', obs({ status: 500, dataClass: 'error' }), 'unknown'],
  ];
  for (const [actor, o, expected] of cases) {
    assert.equal(classifyObservation(resource, actor, o, ownerObs), expected, `${actor} ${JSON.stringify(o)}`);
  }
  // Owner also 401/403 -> whole row unknown (bad credentials prove nothing).
  const ownerDenied = obs({ status: 403, dataClass: 'error' });
  assert.equal(classifyObservation(resource, 'B', obs({ status: 403, dataClass: 'error' }), ownerDenied), 'unknown');
  assert.equal(classifyObservation(resource, 'A', ownerDenied, ownerDenied), 'unknown');
  // Unknown expectation + same data = suspected, own data = allowed.
  const unknownRes = { ...resource, ownerActor: 'unknown', sensitivity: 'unknown', effectiveSensitivity: 'unknown', expected: deriveExpected({ ownerActor: 'unknown', sensitivity: 'unknown', functionKind: 'object-read' }) };
  assert.equal(classifyObservation(unknownRes, 'B', obs({ dataSameAsOwner: true }), ownerObs), 'suspected');
  assert.equal(classifyObservation(unknownRes, 'B', obs({}), ownerObs), 'allowed');
});

test('collection B own-data reclassifies to shared with provenance', () => {
  const graph = emptyGraph('c2');
  const resource = upsertResourceIn(graph, {
    url: 'https://api.example.com/orders', method: 'GET',
    ownerActor: 'A', sensitivity: 'private', functionKind: 'collection', source: 'test',
  });
  recordObservationIn(graph, resource.key, 'A', obs({ dataClass: 'owner', bodyHash: 'a-hash' }));
  recordObservationIn(graph, resource.key, 'unauth', obs({ status: 401, dataClass: 'error' }));
  recordObservationIn(graph, resource.key, 'B', obs({ dataClass: 'own', bodyHash: 'b-hash' }));
  assert.equal(resource.sensitivity, 'shared');
  assert.equal(resource.ownerActor, 'shared');
  assert.equal(resource.expected.B, 'allow');
  assert.ok(resource.provenance.some((p) => p.basis === 'collection-own-data'));
  assert.equal(ensureAuthz(graph).cells[`${resource.key}|B`].state, 'allowed');
});

test('redeclare reclassifies stored observations, zero requests', async () => {
  const chatId = chat();
  let fetched = 0;
  const out = await runDifferential(USER, chatId, {
    request: { method: 'GET', url: URL1 },
    actors: [{ label: 'unauth' }, { label: 'A', headers: { Authorization: 'Bearer a' } }, { label: 'B', headers: { Authorization: 'Bearer b' } }],
    assertScope: async () => {},
    transport: async (url, opts) => {
      fetched += 1;
      if (!opts.headers.Authorization) return { status: 401, headers: {}, body: '{"error":"login"}' };
      return { status: 200, headers: {}, body: '{"id":987654,"email":"a@example.com"}' };
    },
  });
  assert.equal(fetched, 3);
  // Undeclared: B same data = suspected at most.
  assert.equal(out.authz.cells.find((c) => c.actor === 'B').state, 'suspected');
  const before = fetched;
  const graph = await withHuntGraph(USER, chatId, (g) => {
    upsertResourceIn(g, { url: URL1, method: 'GET', ownerActor: 'A', sensitivity: 'private', source: 'declare' });
    return g;
  });
  assert.equal(fetched, before, 'redeclare made no requests');
  const cells = Object.values(ensureAuthz(graph).cells);
  assert.equal(cells.find((c) => c.actor === 'B').state, 'leak');
  assert.equal(cells.find((c) => c.actor === 'unauth').state, 'denied');
  assert.equal(cells.find((c) => c.actor === 'A').state, 'allowed');
});

test('discovery: dedup, caps, known-host guard, leads sync', () => {
  const graph = emptyGraph('c3');
  upsertAssetIn(graph, 'https://api.example.com/users/42/profile', { source: 'test' });
  upsertAssetIn(graph, 'https://api.example.com/users/43/profile', { source: 'test' });
  upsertAssetIn(graph, 'https://api.example.com/admin/users', { source: 'test' });
  upsertAssetIn(graph, 'https://api.example.com/about', { source: 'test' });
  const first = discoverFromAssetsIn(graph);
  assert.equal(first.added, 3, 'every non-static endpoint is a candidate, deduped by template');
  assert.equal(discoverFromAssetsIn(graph).added, 0, 'idempotent');
  const resources = Object.values(ensureAuthz(graph).resources);
  assert.ok(resources.some((r) => r.functionKind === 'admin-function'));
  assert.ok(resources.every((r) => r.sensitivity === 'unknown' && !r.declared));
  // Leads: known host only.
  const synced = syncLeadsIn(graph, [
    { kind: 'endpoint', target: 'https://api.example.com/orders/7', status: 'open' },
    { kind: 'endpoint', target: 'https://evil.example.net/orders/7', status: 'open' },
    { kind: 'endpoint', target: 'https://api.example.com/orders/8', status: 'dropped' },
    { kind: 'param', target: 'https://api.example.com/search?user_id=5', status: 'open' },
  ]);
  assert.equal(synced.added, 2);
  assert.ok(!Object.values(ensureAuthz(graph).resources).some((r) => r.host.includes('evil')));
  // Caps.
  const big = emptyGraph('c4');
  for (let i = 0; i < AUTHZ_CAPS.resources + 20; i += 1) {
    upsertResourceIn(big, { url: `https://h${i}.example.com/users/1`, method: 'GET', source: 'test' });
  }
  assert.equal(Object.keys(ensureAuthz(big).resources).length, AUTHZ_CAPS.resources);
  assert.ok(Object.keys(ensureAuthz(big).cells).length <= AUTHZ_CAPS.cells);
});

test('ingest discovers candidates; legacy graph backfills authz, version stays 1', async () => {
  const graph = emptyGraph('c5');
  ingestToolRoundIn(graph, {
    roundId: 'r1',
    calls: [{ name: 'http_fetch', args: { url: 'https://api.example.com/users/42' }, result: 'ok' }],
  });
  assert.equal(Object.keys(ensureAuthz(graph).resources).length, 1);
  const chatId = chat();
  await withHuntGraph(USER, chatId, (g) => { delete g.authz; g.version = 1; });
  const loaded = await loadGraph(USER, chatId);
  assert.equal(loaded.version, 1);
  assert.deepEqual(Object.keys(loaded.authz.resources), []);
  assert.ok(graphBrief(loaded).length > 0);
});

test('credential epoch: vaultRef change stales cells; 72h staleness', () => {
  const { graph, resource } = declaredGraph();
  registerActorIn(graph, { label: 'B', vaultRef: 'vault:one', host: 'api.example.com' });
  recordObservationIn(graph, resource.key, 'B', obs({ status: 403, dataClass: 'error', credentialEpoch: 1 }));
  const cell = ensureAuthz(graph).cells[`${resource.key}|B`];
  assert.equal(cell.state, 'denied');
  assert.equal(authzSummary(graph).stale, 0);
  const pub = registerActorIn(graph, { label: 'B', vaultRef: 'vault:two', host: 'api.example.com' });
  assert.equal(pub.credentialEpoch, 2);
  assert.ok(!JSON.stringify(pub).includes('vault:two'), 'vaultRef never rendered');
  assert.equal(authzSummary(graph).stale, 1);
  // 72h: fresh observation, summary far in the future counts stale.
  recordObservationIn(graph, resource.key, 'B', obs({ status: 403, dataClass: 'error', credentialEpoch: 2 }));
  assert.equal(authzSummary(graph, { now: Date.now() + 73 * 3600 * 1000 }).stale, 1);
});

test('close accounting + completion guard: leak/stale/unknown/sensitivity block, close only accounts unknown', () => {
  const { graph, resource } = declaredGraph();
  registerActorIn(graph, { label: 'B', vaultRef: 'vault:b' });
  // Declared-private unknown B + unauth block.
  let blockers = authzCompletionBlockers(graph);
  assert.equal(blockers.blocks, true);
  assert.equal(blockers.unknownPrivate.length, 3, 'A (owner) unknown blocks too');
  assert.equal(guardState(graph).complete, false);
  // Close requires a reason.
  assert.throws(() => closeAuthzCellsIn(graph, { resourceKey: resource.key, actor: 'B', reason: '' }), /reason/i);
  // B is registered, hence testable: closing it on prose is rejected;
  // a denied observation accounts for the cell instead.
  assert.throws(
    () => closeAuthzCellsIn(graph, { resourceKey: resource.key, actor: 'B', reason: 'no second account was provided for this hunt at all' }),
    /testable/);
  recordObservationIn(graph, resource.key, 'B', obs({ status: 403, dataClass: 'error' }));
  recordObservationIn(graph, resource.key, 'unauth', obs({ status: 401, dataClass: 'error' }));
  recordObservationIn(graph, resource.key, 'A', obs({ dataClass: 'owner' }));
  assert.equal(authzCompletionBlockers(graph).blocks, false, 'tested cells account for the row');
  // Leak blocks until closed or linked.
  recordObservationIn(graph, resource.key, 'B', obs({ dataSameAsOwner: true, dataClass: 'owner' }));
  assert.equal(ensureAuthz(graph).cells[`${resource.key}|B`].state, 'leak');
  assert.equal(authzCompletionBlockers(graph).leakSuspected.length, 1);
  applyBlindOutcomeIn(graph, { target: URL1, actor: 'B', outcome: 'passed', fingerprint: 'fp1' });
  assert.equal(authzCompletionBlockers(graph).blocks, false, 'linked finding accounts for leak');
  assert.equal(ensureAuthz(graph).cells[`${resource.key}|B`].state, 'leak', 'blind pass keeps leak');
  // Undeclared/discovered unknowns block until tested or closed with reason.
  const g2 = emptyGraph('c6');
  const discovered = upsertResourceIn(g2, { url: URL1, method: 'GET', source: 'discovery' });
  assert.equal(authzCompletionBlockers(g2).blocks, true);
  assert.ok(authzNext(g2).length > 0, 'and they are next-work nudges');
  // Per-actor closes for unregistered A/B; unauth is testable and tested.
  closeAuthzCellsIn(g2, { resourceKey: discovered.key, actor: 'B', reason: 'no test account B was provided for this hunt at all' });
  recordObservationIn(g2, discovered.key, 'unauth', obs({ status: 401, dataClass: 'error' }));
  upsertResourceIn(g2, { url: URL1, method: 'GET', ownerActor: 'A', sensitivity: 'private' });
  recordObservationIn(g2, discovered.key, 'A', obs({ dataClass: 'owner', sensitiveFieldNames: ['email'] }));
  assert.equal(authzCompletionBlockers(g2).blocks, false, 'closed + tested unknowns are accounted for');
});

test('not-found for every actor accounts the row (denied, not unknown forever)', () => {
  const graph = emptyGraph('c15-404');
  const resource = upsertResourceIn(graph, {
    url: 'https://api.example.com/admin', method: 'GET',
    ownerActor: 'A', sensitivity: 'private', source: 'test',
  });
  assert.equal(resource.functionKind, 'admin-function');
  recordObservationIn(graph, resource.key, 'A', obs({ status: 404, dataClass: 'error' }));
  recordObservationIn(graph, resource.key, 'unauth', obs({ status: 404, dataClass: 'error' }));
  closeAuthzCellsIn(graph, {
    resourceKey: resource.key, actor: 'B',
    reason: 'no test account B was provided for this hunt at all',
  });
  const cells = ensureAuthz(graph).cells;
  assert.equal(cells[`${resource.key}|A`].state, 'denied');
  assert.equal(cells[`${resource.key}|unauth`].state, 'denied');
  assert.equal(authzCompletionBlockers(graph).blocks, false,
    'a nonexistent endpoint must not block completion forever');
});

test('admin-function redeclare: verified-public data reclassifies, sensitive leak cannot be redeclared away', () => {
  // Public data on an admin-looking path: unauth and A get the same
  // non-sensitive body, code verifies public, redeclare updates the
  // SAME row (functionKind is a declaration, not resource identity).
  const graph = emptyGraph('c15-admin-public');
  const resource = upsertResourceIn(graph, {
    url: 'https://api.example.com/api/admin/debug', method: 'GET',
    ownerActor: 'A', sensitivity: 'private', source: 'test',
  });
  recordObservationIn(graph, resource.key, 'A', obs({ dataClass: 'owner', bodyHash: 'same' }));
  recordObservationIn(graph, resource.key, 'unauth', obs({ dataClass: 'owner', dataSameAsOwner: true, bodyHash: 'same' }));
  assert.equal(ensureAuthz(graph).cells[`${resource.key}|unauth`].state, 'leak');
  const redeclared = upsertResourceIn(graph, {
    url: 'https://api.example.com/api/admin/debug', method: 'GET',
    ownerActor: 'public', sensitivity: 'public', functionKind: 'function', source: 'declare',
  });
  assert.equal(redeclared.key, resource.key, 'redeclare updates the same row, no orphan duplicate');
  assert.equal(Object.keys(ensureAuthz(graph).resources).length, 1);
  assert.equal(redeclared.functionKind, 'function');
  assert.equal(ensureAuthz(graph).cells[`${resource.key}|unauth`].state, 'allowed');
  assert.equal(ensureAuthz(graph).cells[`${resource.key}|A`].state, 'allowed');

  // Sensitive admin data: the downgrade is refused in code, leak stands.
  const g2 = emptyGraph('c15-admin-sensitive');
  const r2 = upsertResourceIn(g2, {
    url: 'https://api.example.com/api/admin/users', method: 'GET',
    ownerActor: 'A', sensitivity: 'private', source: 'test',
  });
  recordObservationIn(g2, r2.key, 'A', obs({ dataClass: 'owner', sensitiveFieldNames: ['email'], bodyHash: 'same' }));
  recordObservationIn(g2, r2.key, 'unauth', obs({ dataClass: 'owner', dataSameAsOwner: true, sensitiveFieldNames: ['email'], bodyHash: 'same' }));
  const refused = upsertResourceIn(g2, {
    url: 'https://api.example.com/api/admin/users', method: 'GET',
    ownerActor: 'public', sensitivity: 'public', functionKind: 'function', source: 'declare',
  });
  assert.equal(refused.functionKind, 'admin-function', 'sensitive admin leak cannot be redeclared away');
  assert.equal(ensureAuthz(g2).cells[`${r2.key}|unauth`].state, 'leak');
  assert.equal(authzCompletionBlockers(g2).blocks, true);
});

test('blind fail downgrades leak to suspected; feeder carries evidence pair', async () => {
  const { graph, resource } = declaredGraph();
  recordObservationIn(graph, resource.key, 'A', obs({
    dataClass: 'owner', sensitiveFieldNames: ['email'],
    evidenceRef: { id: 'ev-a', path: 'evidence/x/http/ev-a.json' },
  }));
  recordObservationIn(graph, resource.key, 'unauth', obs({ status: 401, dataClass: 'error' }));
  recordObservationIn(graph, resource.key, 'B', obs({
    dataSameAsOwner: true, dataClass: 'owner', sensitiveFieldNames: ['email'],
    evidenceRef: { id: 'ev-b', path: 'evidence/x/http/ev-b.json' },
  }));
  const { blindFeederFor } = await import('../src/services/authzMatrix.js');
  const feeder = blindFeederFor(graph, resource.key, 'B');
  assert.equal(feeder.unverified, true);
  assert.deepEqual(feeder.evidenceRefs.map((r) => r.id), ['ev-a', 'ev-b']);
  assert.deepEqual(feeder.sensitiveFieldNames, ['email']);
  const out = applyBlindOutcomeIn(graph, { target: URL1, actor: 'B', outcome: 'failed', fingerprint: 'fp2' });
  assert.equal(out.updated, 1);
  const cell = ensureAuthz(graph).cells[`${resource.key}|B`];
  assert.equal(cell.state, 'suspected');
  assert.equal(cell.blindOutcome, 'failed');
  assert.equal(cell.findingFingerprint, null, 'failed blind never links/waives');
  assert.equal(authzCompletionBlockers(graph).blocks, true, 'failed leak still blocks completion');
});

test('unauth strip + shared-auth warning + duplicate actor + admin rejected', async () => {
  assert.deepEqual(stripAuthHeaders({ Authorization: 'x', Cookie: 'y', 'X-Trace': '1' }), { 'X-Trace': '1' });
  assert.deepEqual(blindStrip({ Authorization: 'x', Accept: 'json' }), { Accept: 'json' });
  const chatId = chat();
  const seenAuth = {};
  const out = await runDifferential(USER, chatId, {
    request: { method: 'GET', url: URL1, headers: { Authorization: 'Bearer shared-secret', 'X-Trace': '1' } },
    actors: [{ label: 'unauth' }, { label: 'A', headers: { Authorization: 'Bearer a-secret' } }],
    ownerActor: 'A', sensitivity: 'private',
    assertScope: async () => {},
    transport: async (url, opts) => {
      seenAuth[opts.headers.Authorization ?? 'none'] = true;
      if (!opts.headers.Authorization) return { status: 401, headers: {}, body: '{"error":"login"}' };
      return { status: 200, headers: {}, body: '{"id":987654,"email":"a@example.com"}' };
    },
  });
  assert.ok(seenAuth.none, 'unauth sent no Authorization despite shared headers');
  assert.ok(out.warnings.some((w) => w.startsWith('shared-auth-headers')));
  assert.ok(!JSON.stringify(out).includes('shared-secret'));
  await assert.rejects(runDifferential(USER, chat(), {
    request: { url: URL1 }, actors: [{ label: 'A' }, { label: 'A' }],
    assertScope: async () => {}, transport: async () => ({ status: 200, headers: {}, body: '{}' }),
  }), /Duplicate/);
  await assert.rejects(runDifferential(USER, chat(), {
    request: { url: URL1 }, actors: [{ label: 'admin' }, { label: 'A' }],
    assertScope: async () => {}, transport: async () => ({ status: 200, headers: {}, body: '{}' }),
  }), /registry-only/);
});

test('429/governor errors: state unchanged, frontier NOT tested; scope throws', async () => {
  const chatId = chat();
  const out = await runDifferential(USER, chatId, {
    request: { method: 'GET', url: URL1 },
    actors: [{ label: 'A', headers: { Authorization: 'Bearer a' } }, { label: 'B', headers: { Authorization: 'Bearer b' } }],
    ownerActor: 'A', sensitivity: 'private',
    assertScope: async () => {},
    transport: async (url, opts) => (opts.headers.Authorization.includes('Bearer a')
      ? { status: 200, headers: {}, body: '{"id":987654,"email":"a@example.com"}' }
      : { status: 429, headers: {}, body: '{"error":"slow down"}' }),
  });
  assert.equal(out.authz.cells.find((c) => c.actor === 'B').state, 'unknown');
  const graph = await loadGraph(USER, chatId);
  const frontier = Object.values(graph.cells).filter((c) => c.riskFamily === 'access-control');
  assert.deepEqual(frontier.map((c) => c.actor), ['A'], '429 actor did not mark frontier tested');
  // Scope refusal throws, never a denied cell.
  await assert.rejects(runDifferential(USER, chat(), {
    request: { url: 'https://outside.example.net/users/1' },
    actors: [{ label: 'A' }, { label: 'B' }],
    assertScope: async () => { throw errors.forbidden('not in scope'); },
    transport: async () => ({ status: 200, headers: {}, body: '{}' }),
  }), /not in scope/);
});

test('state-changing guard + POST warning + owner-first order', async () => {
  let fetched = [];
  const transport = async (url, opts) => {
    fetched.push(opts.headers.Authorization ?? 'none');
    return { status: 200, headers: {}, body: '{"id":987654}' };
  };
  await assert.rejects(runDifferential(USER, chat(), {
    request: { method: 'DELETE', url: URL1 },
    actors: [{ label: 'unauth' }, { label: 'A', headers: { Authorization: 'Bearer a' } }, { label: 'B', headers: { Authorization: 'Bearer b' } }],
    assertScope: async () => {}, transport,
  }), /confirmOwnObject/);
  assert.equal(fetched.length, 0, 'refused before any request');
  fetched = [];
  const out = await runDifferential(USER, chat(), {
    request: { method: 'DELETE', url: URL1 },
    actors: [{ label: 'B', headers: { Authorization: 'Bearer b' } }, { label: 'unauth' }, { label: 'A', headers: { Authorization: 'Bearer a' } }],
    ownerActor: 'A', sensitivity: 'private', confirmOwnObject: true,
    assertScope: async () => {}, transport,
  });
  assert.deepEqual(fetched, ['Bearer a', 'none', 'Bearer b'], 'owner -> unauth -> B');
  assert.equal(out.reference, 'A');
  const post = await runDifferential(USER, chat(), {
    request: { method: 'POST', url: 'https://api.example.com/users/987654/transfer' },
    actors: [{ label: 'unauth' }, { label: 'A', headers: { Authorization: 'Bearer a' } }],
    assertScope: async () => {}, transport,
  });
  assert.ok(post.warnings.some((w) => w.startsWith('state-changing-post')));
});

test('fresh cells short-circuit cached zero requests; force re-runs; epoch change re-runs', async () => {
  const chatId = chat();
  let fetched = 0;
  const run = (extra = {}) => runDifferential(USER, chatId, {
    request: { method: 'GET', url: URL1 },
    actors: [
      { label: 'unauth' },
      { label: 'A', headers: { Authorization: 'Bearer a' }, vaultRef: extra.vaultRef ?? 'vault:a1' },
      { label: 'B', headers: { Authorization: 'Bearer b' } },
    ],
    ownerActor: 'A', sensitivity: 'private', force: extra.force,
    assertScope: async () => {},
    transport: async (url, opts) => {
      fetched += 1;
      if (!opts.headers.Authorization) return { status: 401, headers: {}, body: '{"error":"login"}' };
      if (opts.headers.Authorization.includes('Bearer a')) return { status: 200, headers: {}, body: '{"id":987654,"email":"a@example.com"}' };
      return { status: 403, headers: {}, body: '{"error":"forbidden"}' };
    },
  });
  await run();
  assert.equal(fetched, 3);
  const cached = await run();
  assert.equal(cached.cached, true);
  assert.equal(cached.requestsMade, 0);
  assert.equal(fetched, 3, 'zero requests on fresh same-epoch cells');
  await run({ force: true });
  assert.equal(fetched, 6);
  await run({ vaultRef: 'vault:a2' });
  assert.equal(fetched, 9, 'credential epoch change stales cache');
});

test('default actors: unauth+A + no-account-b hint, then B once registered', async () => {
  const chatId = chat();
  const transport = async (url, opts) => (opts.headers.Authorization
    ? { status: 200, headers: {}, body: '{"id":987654}' }
    : { status: 401, headers: {}, body: '{"error":"login"}' });
  const first = await runDifferential(USER, chatId, {
    request: { url: URL1 }, assertScope: async () => {}, transport,
  });
  assert.deepEqual(first.results.map((r) => r.label).sort(), ['A', 'unauth']);
  assert.ok(first.warnings.some((w) => w.startsWith('no-account-b')));
  await withHuntGraph(USER, chatId, (g) => registerActorIn(g, { label: 'B', vaultRef: 'vault:b1' }));
  const second = await runDifferential(USER, chatId, {
    request: { url: URL1 }, force: true, assertScope: async () => {}, transport,
  });
  assert.deepEqual(second.results.map((r) => r.label).sort(), ['A', 'B', 'unauth']);
});

test('redaction: serialized graph/brief/API view carry no secret, raw id, marker, vaultRef in views', async () => {
  const chatId = chat();
  const out = await runDifferential(USER, chatId, {
    request: { method: 'GET', url: URL1 },
    actors: [
      { label: 'unauth' },
      { label: 'A', headers: { Authorization: 'Bearer topsecret-a' }, vaultRef: 'vault:internal-a' },
      { label: 'B', headers: { Authorization: 'Bearer topsecret-b' } },
    ],
    ownerActor: 'A', sensitivity: 'private',
    assertScope: async () => {},
    transport: async (url, opts) => {
      if (!opts.headers.Authorization) return { status: 401, headers: {}, body: '{"error":"login"}' };
      return { status: 200, headers: {}, body: '{"id":987654,"email":"marker-value@example.com"}' };
    },
  });
  const graph = await loadGraph(USER, chatId);
  const serialized = JSON.stringify(graph.authz);
  assert.ok(!serialized.includes('topsecret'), 'no raw headers/secrets in graph authz');
  assert.ok(!serialized.includes('987654'), 'no raw object id in graph authz');
  assert.ok(!serialized.includes('marker-value'), 'no marker/body values in graph authz');
  const view = JSON.stringify(publicAuthzView(graph));
  const brief = authzBrief(graph);
  const toolAuthz = JSON.stringify(out.authz);
  for (const surface of [view, brief, toolAuthz]) {
    assert.ok(!surface.includes('vault:internal-a'), 'vaultRef never rendered');
    assert.ok(!surface.includes('987654'), 'raw id never rendered');
    assert.ok(!surface.includes('marker-value'), 'marker never rendered');
    assert.ok(!surface.includes('topsecret'), 'secret never rendered');
  }
  assert.match(brief, /leak=1 \(unverified\)/);
  assert.ok(authzNext(graph)[0].state === 'leak');
});

test('next ordering: leak > suspected > unknown-private > unknown, host interleaved', () => {
  const graph = emptyGraph('c7');
  const mk = (host, path, declare) => upsertResourceIn(graph, {
    url: `https://${host}${path}`, method: 'GET', source: 'test',
    ...(declare ? { ownerActor: 'A', sensitivity: 'private' } : {}),
  });
  const leakRes = mk('b.example.com', '/users/1', true);
  recordObservationIn(graph, leakRes.key, 'A', obs({ dataClass: 'owner' }));
  recordObservationIn(graph, leakRes.key, 'unauth', obs({ status: 401, dataClass: 'error' }));
  recordObservationIn(graph, leakRes.key, 'B', obs({ dataSameAsOwner: true }));
  mk('a.example.com', '/users/2', true); // unknown-private
  mk('a.example.com', '/orders/3', false); // unknown
  const next = authzNext(graph, { limit: 10 });
  assert.equal(next[0].state, 'leak');
  const tiers = next.map((n) => n.tier);
  assert.deepEqual(tiers, [...tiers].sort((a, b) => a - b), 'tiers ordered leak<suspected<unknown-private<unknown');
  assert.ok(next.some((n) => n.tier === 2 && n.sensitivity === 'private'));
  assert.ok(next.some((n) => n.tier === 3 && n.sensitivity === 'unknown'));
  assert.ok(next.findIndex((n) => n.tier === 2) < next.findIndex((n) => n.tier === 3));
});

test('report appendix + graph brief label leak unverified', async () => {
  const { graph, resource } = declaredGraph();
  recordObservationIn(graph, resource.key, 'A', obs({ dataClass: 'owner' }));
  recordObservationIn(graph, resource.key, 'unauth', obs({ status: 401, dataClass: 'error' }));
  recordObservationIn(graph, resource.key, 'B', obs({ dataSameAsOwner: true }));
  const { buildHuntReport } = await import('../src/services/verification.js');
  const report = buildHuntReport({ title: 'Hunt', findings: [], authzGraph: graph });
  assert.match(report, /Authorization matrix appendix/);
  assert.match(report, /leak — UNVERIFIED/);
  assert.ok(!report.includes('987654'));
  assert.match(graphBrief(graph), /Authz matrix:/);
  assert.match(graphBrief(graph), /Authz next:/);
});

test('authz_matrix tool: register/list/close, mandatory reason, no secrets rendered', async () => {
  const { buildTools } = await import('../src/services/tools.js');
  const chatId = chat();
  await withHuntGraph(USER, chatId, (graph) => {
    const resource = upsertResourceIn(graph, {
      url: URL1, method: 'GET', ownerActor: 'A', sensitivity: 'private', source: 'test',
    });
    recordObservationIn(graph, resource.key, 'A', obs({ dataClass: 'owner' }));
    recordObservationIn(graph, resource.key, 'unauth', obs({ status: 401, dataClass: 'error' }));
    recordObservationIn(graph, resource.key, 'B', obs({ dataSameAsOwner: true }));
  });
  const tools = buildTools({ userId: USER, chatId, job: null });
  const tool = tools.find((t) => t.name === 'authz_matrix');
  assert.ok(tool);
  const registered = await tool.handler({ action: 'register', actorLabel: 'admin', vaultRef: 'vault:admin-ref' });
  assert.equal(registered.ok, true);
  assert.ok(!JSON.stringify(registered).includes('vault:admin-ref'));
  const list = await tool.handler({ action: 'list' });
  assert.equal(list.ok, true, JSON.stringify(list));
  assert.equal(list.summary.leak, 1);
  assert.ok(list.summary.next.length >= 1);
  assert.ok(!JSON.stringify(list).includes('987654'));
  assert.ok(!JSON.stringify(list).includes('vault:'));
  const noReason = await tool.handler({ action: 'close', url: URL1, actor: 'B' });
  assert.equal(noReason.ok, false);
  const closed = await tool.handler({ action: 'close', url: URL1, actor: 'B', reason: 'public by design, confirmed with owner' });
  assert.equal(closed.ok, false, 'a leak cell cannot be closed away with a reason');
});
