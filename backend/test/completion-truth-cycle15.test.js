/**
 * Cycle 15 Fix C — completion truth.
 *
 * A hunt must never complete on: assets beyond the coverage window,
 * non-web assets silently skipped, consult + one generic fetch,
 * model-asserted reproduction, self-waivers (blocked/refusal/close
 * selectors without code evidence), cap truncation that lost work,
 * stale widen/replan, a 3-char carried candidate, a failed blind pair,
 * or planner slices that starve findings beyond the first page.
 * Pure + filesystem only; no live AI, no hunt, no network target.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-cycle15-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');
const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const {
  buildCoverageChecklist, coverageStatus, isItemCovered, relevantTestsForItem,
  resolvedCoverageAssets, toolActivityFromCall, validCoverageSkip,
} = await import('../src/services/huntCoverage.js');
const { PLAYBOOKS } = await import('../src/services/playbooks.js');
const {
  candidateCarried, candidateResolved, completionPredicate, emptyPlan,
  generateIntents, recordUnadmitted,
} = await import('../src/services/huntPlan.js');
const {
  cellAccountedFor, closeFrontierCellsIn, emptyGraph, freezePhaseIn, upsertAssetIn,
} = await import('../src/services/huntGraph.js');
const {
  authzCompletionBlockers, closeAuthzCellsIn, registerActorIn, upsertResourceIn,
} = await import('../src/services/authzMatrix.js');
const authzDiscoveryHelpers = await import('../src/services/authzMatrix.js');
const { refreshWidenAccounting, widenEpochIn } = await import('../src/services/huntReplan.js');
const { reviewResult } = await import('../src/services/huntManager.js');
const { shadowPlanIntents } = await import('../src/services/agent.js');
const { withHuntGraph, loadGraph } = await import('../src/services/huntGraph.js');

const USER = '0123456789abcdef01234567';
let seq = 0;
const chat = () => `c15-chat-${++seq}`;

const scopeOf = (assets) => ({
  assets: assets.map((a) => (typeof a === 'string' ? { identifier: a, assetType: 'url' } : a)),
  scopeSource: 'program',
});

function predicateBase(overrides = {}) {
  return {
    coverage: { complete: true, total: 42, remaining: 0, assets: ['example.com'] },
    frozenEpochs: [{ total: 30, unresolved: 0 }],
    authzOpen: 0, extractedOpen: 0, boardOpen: 0, hypothesesOpen: 0,
    activeIntents: 0, findings: [],
    lastWiden: { newIntents: 0 }, lastReplan: { newIntents: 0 },
    reportWritten: true,
    ...overrides,
  };
}

test('11 assets: resolving only the first 10 cannot complete; window rotates', () => {
  const assets = Array.from({ length: 11 }, (_, i) => `asset${i}.example.com`);
  const scope = scopeOf(assets);
  const checklist = buildCoverageChecklist(scope);
  assert.equal(checklist.assets.length, 10);
  assert.equal(checklist.scopeAccounting.overCapAssets.length, 1);

  // Predicate blocks even when the window itself is complete.
  const status = coverageStatus(checklist, [], []);
  const blocked = completionPredicate(predicateBase({
    coverage: { ...status, complete: true, remaining: 0 },
  }));
  assert.equal(blocked.complete, false);
  assert.ok(blocked.blockers.some((b) => b.code === 'coverage-overcap-assets'));

  // Validated blocked skips for the first 10 slide the window to asset 11.
  const skips = checklist.assets.map((asset) => ({
    asset, reason: 'blocked',
    detail: 'DataDome 403 captcha on every probe of this asset, artefacts captured',
    botwallEvidence: {
      validatedBy: 'code', artefactIds: [`ev-${asset}-1`, `ev-${asset}-2`],
      signals: ['status-403', 'botwall-body'],
    },
  }));
  assert.ok(skips.every((s) => validCoverageSkip(s)));
  const completed = resolvedCoverageAssets(scope, [], skips);
  assert.equal(completed.length, 10);
  const rotated = buildCoverageChecklist(scope, { completedAssets: completed });
  assert.equal(rotated.assets.length, 1);
  assert.equal(rotated.scopeAccounting.overCapAssets.length, 0);
  assert.ok(!checklist.assets.includes(rotated.assets[0]));
});

test('non-web assets block completion until explicitly excluded', () => {
  const scope = scopeOf([
    'example.com',
    { identifier: 'com.example.app', assetType: 'android' },
  ]);
  const checklist = buildCoverageChecklist(scope);
  assert.equal(checklist.scopeAccounting.nonWebAssets.length, 1);
  const status = coverageStatus(checklist, [], []);
  const blocked = completionPredicate(predicateBase({
    coverage: { ...status, complete: true, remaining: 0 },
  }));
  assert.equal(blocked.complete, false);
  assert.ok(blocked.blockers.some((b) => b.code === 'nonweb-assets-unaccounted'));

  const excluded = completionPredicate(predicateBase({
    coverage: { ...status, complete: true, remaining: 0 },
    scopeExclusions: [{
      identifier: 'com.example.app', basis: 'program-rules',
      reason: 'Program rules exclude mobile binary testing for this hunt; web surface only',
    }],
  }));
  assert.ok(!excluded.blockers.some((b) => b.code === 'nonweb-assets-unaccounted'));
});

test('42 consults + 1 generic fetch covers nothing', () => {
  const checklist = buildCoverageChecklist(scopeOf(['example.com']));
  const activity = [
    ...PLAYBOOKS.map((p) => ({
      tool: 'get_playbook', playbookId: p.id, host: 'example.com',
      target: 'https://example.com/',
    })),
    toolActivityFromCall('http_fetch', { url: 'https://example.com/' }, { status: 200 }),
  ];
  const status = coverageStatus(checklist, activity, []);
  assert.equal(status.covered, 0);
  assert.equal(status.complete, false);
});

test('family-relevant distinct tests cover; model-asserted reproduced does not', () => {
  const checklist = buildCoverageChecklist(scopeOf(['example.com']));
  const xss = checklist.items.find((i) => i.playbookId === 'xss');
  const consult = {
    tool: 'get_playbook', playbookId: 'xss', host: 'example.com',
    target: 'https://example.com/search',
  };
  const generic = [
    consult,
    toolActivityFromCall('http_fetch', { url: 'https://example.com/' }, { status: 200 }),
    toolActivityFromCall('http_fetch', { url: 'https://example.com/about' }, { status: 200 }),
  ];
  assert.equal(isItemCovered(xss, generic), false);
  const relevant = [
    consult,
    toolActivityFromCall('http_fetch', { url: 'https://example.com/search?q=hello' }, { status: 200 }),
    toolActivityFromCall('http_fetch', { url: 'https://example.com/search?q=%3Cscript%3Ealert(1)%3C/script%3E' }, { status: 200 }),
  ];
  assert.equal(relevantTestsForItem(xss, relevant).signatures.length, 2);
  assert.equal(isItemCovered(xss, relevant), true);
  // Identical repeat is one test, not two.
  const repeated = [consult, relevant[1], relevant[1]];
  assert.equal(isItemCovered(xss, repeated), false);

  const legacy = toolActivityFromCall('verify_finding',
    { bugClass: 'xss', target: 'https://example.com/search', reproduced: true },
    { record: { status: 'verified', verificationClass: 'legacy-verified' } });
  assert.equal(legacy.reproduced, false);
  assert.equal(isItemCovered(xss, [consult, legacy]), false);
});

test('unvalidated skips do not waive and block the predicate', () => {
  assert.equal(validCoverageSkip({
    asset: 'example.com', reason: 'blocked', detail: 'DataDome everywhere, trust me',
  }), false);
  assert.equal(validCoverageSkip({
    asset: 'example.com', reason: 'out-of-scope',
    detail: 'This asset is outside the program scope for this hunt',
  }), false);
  const checklist = buildCoverageChecklist(scopeOf(['example.com']));
  const status = coverageStatus(checklist, [], [{
    asset: 'example.com', reason: 'blocked', detail: 'DataDome everywhere, trust me',
  }]);
  assert.equal(status.blocked, 0);
  assert.equal(status.invalidSkips.length, 1);
  const pred = completionPredicate(predicateBase({
    coverage: { ...status, complete: true, remaining: 0 },
  }));
  assert.ok(pred.blockers.some((b) => b.code === 'coverage-invalid-skips'));
});

test('frontier close selector abuse is rejected; narrow closes work', () => {
  const graph = emptyGraph(chat());
  upsertAssetIn(graph, 'example.com', { source: 'scope' });
  freezePhaseIn(graph, { phase: 0 });
  const reason = 'No second test account was provided for this hunt, so actor B cannot be tested';
  assert.throws(
    () => closeFrontierCellsIn(graph, { riskFamily: 'file-handling', reason }),
    /too broad/);
  assert.throws(
    () => closeFrontierCellsIn(graph, { asset: 'example.com', reason }),
    /too broad/);
  assert.throws(
    () => closeFrontierCellsIn(graph, { actor: 'unauth', reason }),
    /testable/);
  assert.throws(
    () => closeFrontierCellsIn(graph, { actor: 'B', reason: 'hard' }),
    /40\+/);
  const out = closeFrontierCellsIn(graph, { actor: 'B', reason });
  assert.ok(out.closed > 0);
  const bCell = Object.values(graph.cells).find((c) => c.actor === 'B');
  assert.equal(cellAccountedFor(bCell), true);
  // Blocked without artefacts is rejected.
  assert.throws(
    () => closeFrontierCellsIn(graph, {
      asset: 'example.com', riskFamily: 'xss', status: 'blocked',
      reason: 'Bot wall answered 403 captcha on every probe of this asset surface',
    }),
    /evidenceRefs/);
});

test('authz close: actor-specific, registered/unauth need bot-wall evidence', () => {
  const graph = emptyGraph(chat());
  upsertAssetIn(graph, 'https://example.com/api/users/42', { source: 'scope' });
  const resource = upsertResourceIn(graph, {
    url: 'https://example.com/api/users/42', ownerActor: 'A', sensitivity: 'private',
  });
  registerActorIn(graph, { label: 'A', vaultRef: 'vault:test', authKind: 'vault', host: 'example.com' });
  const reason = 'No second test account was provided for this hunt, so this actor cannot be tested';
  assert.throws(
    () => closeAuthzCellsIn(graph, { resourceKey: resource.key, reason }),
    /one actor/);
  assert.throws(
    () => closeAuthzCellsIn(graph, { resourceKey: resource.key, actor: 'unauth', reason }),
    /testable/);
  assert.throws(
    () => closeAuthzCellsIn(graph, { resourceKey: resource.key, actor: 'A', reason }),
    /testable/);
  const out = closeAuthzCellsIn(graph, { resourceKey: resource.key, actor: 'B', reason });
  assert.equal(out.closed, 1);
  // Missing actor cells are blockers, not invisible.
  delete graph.authz.cells[`${resource.key}|unauth`];
  const blockers = authzCompletionBlockers(graph);
  assert.ok(blockers.missingCells.length >= 1);
  assert.equal(blockers.blocks, true);
});

test('truncation unadmitted blocks completion; dropped is accounted', () => {
  const graph = emptyGraph(chat());
  recordUnadmitted(graph, 'asset', 'host:extra.example.com',
    'graph asset cap reached; asset not admitted');
  const pred = completionPredicate(predicateBase({ graph }));
  assert.equal(pred.complete, false);
  assert.ok(pred.blockers.some((b) => b.code === 'truncation-unadmitted'));

  const plan = emptyPlan();
  recordUnadmitted(plan, 'intent-candidate', 'coverage_deadbeef',
    'planner admission cap refused coverage candidate');
  const pred2 = completionPredicate(predicateBase({ plan }));
  assert.ok(pred2.blockers.some((b) => b.code === 'truncation-unadmitted'));
});

test('candidate carried needs concrete blocker; blind-failed never resolves', () => {
  const candidate = {
    status: 'verified', reproduction: 'steps', reproduced: true,
    evidenceRefs: [{ id: 'ev1', hash: 'h1', tool: 'http_fetch' }],
    retest: { scopeChecked: true, outcome: 'reproduced', blind: true },
  };
  assert.equal(candidateResolved({ ...candidate, carriedReason: 'abc' }), false);
  assert.equal(candidateCarried({ ...candidate, carriedReason: 'abc' }), false);
  const concrete = 'Blind marker pair cannot run: no second account credential in the vault gate yet';
  assert.equal(candidateResolved({ ...candidate, carriedReason: concrete }), true);
  assert.equal(candidateResolved({
    ...candidate, carriedReason: concrete, blindCheck: { outcome: 'failed' },
  }), false);
  const pred = completionPredicate(predicateBase({
    findings: [{ ...candidate, carriedReason: concrete, blindCheck: { outcome: 'failed' } }],
  }));
  assert.ok(pred.blockers.some((b) => b.code === 'candidates-unresolved'));
});

test('widen/replan freshness: new discovery after the pass blocks', () => {
  const stale = completionPredicate(predicateBase({
    lastWiden: { newIntents: 0, discoveryWatermark: 'a' },
    lastReplan: { newIntents: 0, discoveryWatermark: 'a' },
    discoveryWatermark: 'b',
  }));
  assert.ok(stale.blockers.some((b) => b.code === 'widen-replan-stale'));
  const fresh = completionPredicate(predicateBase({
    lastWiden: { newIntents: 0, discoveryWatermark: 'b' },
    lastReplan: { newIntents: 0, discoveryWatermark: 'b' },
    discoveryWatermark: 'b',
  }));
  assert.equal(fresh.complete, true);
});

test('guard read is idempotent: no generation, no stamp overwrite', async () => {
  const chatId = chat();
  await withHuntGraph(USER, chatId, (graph) => {
    graph.plan.lastReplan = { at: '2026-01-01T00:00:00.000Z', epoch: 0, newIntents: 0, candidates: 0 };
    graph.plan.lastWiden = { at: '2026-01-01T00:00:00.000Z', epoch: 0, newIntents: 0 };
    return graph;
  });
  const before = JSON.stringify((await loadGraph(USER, chatId)).plan);
  const sources = {
    coverageCandidates: [{
      playbookId: 'xss', asset: 'example.com', covered: false,
    }],
  };
  const first = await shadowPlanIntents(USER, chatId, sources, { readOnly: true, completion: {} });
  const second = await shadowPlanIntents(USER, chatId, sources, { readOnly: true, completion: {} });
  assert.equal(first.readOnly, true);
  assert.equal(first.generated, 0);
  assert.equal(second.generated, 0);
  const after = JSON.stringify((await loadGraph(USER, chatId)).plan);
  assert.equal(after, before);
});

test('planner fairness: 40 findings are all reachable across generations', () => {
  const findings = Array.from({ length: 40 }, (_, i) => ({
    id: `f${i}`, fingerprint: `fp${i}`, title: `Suspected issue ${i}`,
    target: 'https://example.com/api/item', status: 'suspected',
  }));
  const plan = emptyPlan();
  const seen = new Set();
  for (let round = 0; round < 10 && seen.size < 40; round += 1) {
    const out = generateIntents({ findings }, { plan, maxNew: 8 });
    for (const intent of out.intents) {
      if (intent.sourceRef?.store === 'finding') seen.add(intent.sourceRef.id);
    }
    // Complete admitted work so the next generation rotates onward.
    for (const intent of Object.values(plan.intents)) {
      if (intent.status === 'queued') intent.status = 'done';
    }
  }
  assert.equal(seen.size, 40);
});

test('widen truncation is recorded and refresh does not stamp exhausted', () => {
  const graph = emptyGraph(chat());
  upsertAssetIn(graph, 'example.com', { source: 'scope' });
  for (let i = 0; i < 30; i += 1) {
    upsertAssetIn(graph, `https://example.com/api/resource${i}/123`, { source: 'recon' });
  }
  const out = widenEpochIn(graph, {
    epoch: 0,
    scopeAssets: [{ identifier: 'example.com', assetType: 'url' }],
    maxCells: 60,
  });
  assert.ok(out.truncatedAssets > 0);
  assert.ok(graph.truncation.unadmitted.some((e) => e.kind === 'widen-endpoint'));
  // Account every frozen widen cell, refresh still refuses (truncated).
  for (const cell of Object.values(graph.cells)) cell.status = 'tested';
  const refresh = refreshWidenAccounting(graph, {});
  assert.equal(refresh.accounted, false);
  assert.ok(refresh.truncatedAssets > 0);
});

test('manager rejects self-waiver and shallow coverage intent', () => {
  const intent = {
    id: 'intent_1', kind: 'coverage', playbookId: 'xss',
    anchors: ['example.com'], title: 'Cover xss on example.com',
    mutation: 'run xss checks', expectedSignal: 'reflection',
    evidenceRequired: ['testing tool result'],
  };
  const waiver = reviewResult(intent, {
    result: {
      summary: 'Blocked, cannot test this asset at all, moving on now',
      outcome: 'blocked', closeReason: 'blocked by bot wall everywhere on this asset surface',
      coverageDelta: [], toolLog: [],
    },
  });
  assert.notEqual(waiver.verdict, 'accept');
  assert.ok(waiver.codes.includes('shallow'));

  const shallow = reviewResult(intent, {
    result: {
      summary: 'Consulted xss playbook and fetched the homepage once, all clean',
      outcome: 'done', claimedTested: true,
      coverageDelta: [
        { tool: 'get_playbook', playbookId: 'xss', host: 'example.com', target: 'https://example.com/search' },
        toolActivityFromCall('http_fetch', { url: 'https://example.com/' }, { status: 200 }),
      ],
      toolLog: [
        { tool: 'get_playbook', target: 'https://example.com/search', ok: true },
        { tool: 'http_fetch', target: 'https://example.com/', ok: true },
      ],
    },
  });
  assert.notEqual(shallow.verdict, 'accept');

  const deep = reviewResult(intent, {
    result: {
      summary: 'Ran two distinct reflected-xss probes on the search parameter, both clean negatives',
      outcome: 'done', claimedTested: true,
      coverageDelta: [
        { tool: 'get_playbook', playbookId: 'xss', host: 'example.com', target: 'https://example.com/search' },
        toolActivityFromCall('http_fetch', { url: 'https://example.com/search?q=hello' }, { status: 200 }),
        toolActivityFromCall('http_fetch', { url: 'https://example.com/search?q=%3Cscript%3E' }, { status: 200 }),
      ],
      toolLog: [
        { tool: 'get_playbook', target: 'https://example.com/search', ok: true },
        { tool: 'http_fetch', target: 'https://example.com/search?q=hello', ok: true },
        { tool: 'http_fetch', target: 'https://example.com/search?q=%3Cscript%3E', ok: true },
      ],
    },
  });
  assert.equal(deep.verdict, 'accept', JSON.stringify(deep.checks));
});

test('completed-only scope keeps its denominator (never vacuous)', () => {
  const scope = scopeOf(['example.com']);
  const checklist = buildCoverageChecklist(scope, { completedAssets: ['example.com'] });
  assert.equal(checklist.total, PLAYBOOKS.length);
  assert.deepEqual(checklist.assets, ['example.com']);
  assert.equal(checklist.scopeAccounting.overCapAssets.length, 0);
});

test('stale unadmitted intent-candidate prunes when its source resolves', () => {
  const plan = emptyPlan();
  recordUnadmitted(plan, 'intent-candidate', 'coverage_deadbeef',
    'planner admission cap refused coverage candidate');
  assert.equal(plan.truncation.unadmitted.length, 1);
  generateIntents({}, { plan });
  assert.equal(plan.truncation.unadmitted.length, 0,
    'candidate no longer generated => no longer unadmitted work');
});

test('scarce specialized signatures allocate to subdomain-takeover first', () => {
  const checklist = buildCoverageChecklist(scopeOf(['example.com']));
  const activity = [
    ...PLAYBOOKS.map((p) => ({
      tool: 'get_playbook', playbookId: p.id, host: 'example.com',
      target: 'https://example.com/',
    })),
    toolActivityFromCall('dns_lookup', { host: 'example.com', record: 'CNAME' }, { ok: true }),
    toolActivityFromCall('port_scan', { host: 'example.com', ports: [443] }, { ok: true }),
  ];
  const status = coverageStatus(checklist, activity, []);
  const takeover = status.plannerCandidates.find((i) => i.playbookId === 'subdomain-takeover')
    ?? { covered: true, relevantTests: 2 };
  assert.equal(takeover.covered, true, 'takeover covered by its only relevant tools');
});

test('signed capability URLs are not authz resources; credential-less actor is unregistered', () => {
  const graph = emptyGraph('c15-signed');
  upsertAssetIn(graph, 'https://example.com/v1/files/file_abc/download/xyz?exp=1&sig=abc');
  const { discoverFromAssetsIn, actorRegistered } = authzDiscoveryHelpers;
  discoverFromAssetsIn(graph);
  assert.equal(Object.keys(graph.authz?.resources ?? {}).length, 0);
  registerActorIn(graph, { label: 'A' });
  assert.equal(actorRegistered(graph, 'A'), false,
    'no vault/headers => not testable-as-registered, close on reason allowed');
});
