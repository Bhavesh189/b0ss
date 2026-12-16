/**
 * Cycle 19 browse-first mandatory phase: gate, waiver validation,
 * dedup/redaction, scope rejection, flow->intent generation, completion
 * blocking, legacy grandfathering, stall-recovery bounds, manager
 * claimed-vs-tool review, pool/supervisor assignment gating, and
 * observability. Pure + filesystem only; no live AI, no network target.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-browse-first-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');
const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const {
  canonicalBrowsePattern, classifyFlows, ensureBrowseFirstIn,
  recordBrowseObservationIn, waiveBrowseHostIn, browseGate, browseSummary,
  closeStalledBrowseHostsIn, recordBrowseAttemptIn, browseGateBlocksTool,
  detectBrowseSkip, sanitizeBrowseText,
} = await import('../src/services/huntBrowse.js');
const { emptyGraph, ingestToolRoundIn, graphBrief, guardState } =
  await import('../src/services/huntGraph.js');
const { emptyPlan, generateIntents, completionPredicate } =
  await import('../src/services/huntPlan.js');
const { chooseAssignments, workerBriefForIntent, specialistForIntent } =
  await import('../src/services/huntSupervisor.js');
const { planPoolAssignments, resourceNeedForIntent } =
  await import('../src/services/huntPool.js');
const { reviewResult, buildWorkerResult } = await import('../src/services/huntManager.js');
const { supervisorStatus, reportAppendix } = await import('../src/services/huntObservability.js');
const { workerToolAllowlist } = await import('../src/services/tools.js');

function freshGraph(targets = [{ identifier: 'https://shop.example.com', assetType: 'url' }], opts = {}) {
  const graph = emptyGraph('browse-chat');
  ensureBrowseFirstIn(graph, { targets, required: true, ...opts });
  return graph;
}
function browseHost(graph, { provenance = 'tool' } = {}) {
  const pages = [
    { url: 'https://shop.example.com/', title: 'Shop home', flowKinds: [] },
    { url: 'https://shop.example.com/search?q=shoes', title: 'Search', flowKinds: ['search'] },
    { url: 'https://shop.example.com/checkout', title: 'Checkout', flowKinds: ['checkout', 'cart'] },
    { url: 'https://shop.example.com/account/profile', title: 'Profile', flowKinds: ['profile'] },
  ];
  for (const page of pages) {
    recordBrowseObservationIn(graph, { ...page, evidenceRefs: [{ id: 'ev1' }] }, { provenance, tool: 'browser_open' });
  }
  return graph;
}
const completeBase = () => ({
  coverage: { complete: true, total: 42, remaining: 0 },
  scopeAssets: ['shop.example.com'],
  frozenEpochs: [{ total: 10, unresolved: 0 }],
  authzOpen: 0, extractedOpen: 0, boardOpen: 0, hypothesesOpen: 0,
  activeIntents: 0, findings: [],
  lastWiden: { newIntents: 0 }, lastReplan: { newIntents: 0 },
  reportWritten: true,
});

test('canonical pattern strips ids, query values and secrets; dedup by pattern', () => {
  const a = canonicalBrowsePattern('https://shop.example.com/users/42/orders/9f3ac2b1d4e5f60718293a4b?token=sekret&q=shoes#frag');
  assert.equal(a.pattern, 'shop.example.com/users/{id}/orders/{hex}?q&token');
  assert.ok(!a.pattern.includes('sekret'));
  assert.equal(canonicalBrowsePattern('https://user:pass@shop.example.com/'), null, 'credential URL refused');
  assert.equal(canonicalBrowsePattern('javascript:alert(1)'), null);
  const graph = freshGraph();
  recordBrowseObservationIn(graph, { url: 'https://shop.example.com/item/1?ref=a' }, { provenance: 'tool' });
  recordBrowseObservationIn(graph, { url: 'https://shop.example.com/item/999?ref=b' }, { provenance: 'tool' });
  const host = Object.values(graph.browseFirst.hosts)[0];
  assert.equal(host.pages.length, 1, 'same canonical pattern dedupes');
  assert.equal(host.pages[0].visits, 2);
});

test('redaction: titles/snippets/forms never store secrets or PII', () => {
  const graph = freshGraph();
  recordBrowseObservationIn(graph, {
    url: 'https://shop.example.com/account',
    title: 'Welcome jane@example.com Bearer abcdefghijklmnopqrstuvwxyz012345',
    snippet: 'Call +91 98765 43210, card 4111 1111 1111 1111',
    forms: [{ method: 'POST', action: '/login?token=sekret', fields: ['email', 'password', 'csrf_token_value_here_123456'] }],
  }, { provenance: 'tool' });
  const stored = JSON.stringify(graph.browseFirst);
  assert.ok(!stored.includes('jane@example.com'));
  assert.ok(!stored.includes('4111'));
  assert.ok(!stored.includes('sekret'));
  assert.ok(!/Bearer abcdef/.test(stored));
  assert.equal(sanitizeBrowseText('a `code` b'), 'a code b');
});

test('gate: planner emits only browse intents until accounted; claimed browse satisfies nothing', () => {
  const graph = freshGraph();
  const plan = emptyPlan();
  const sources = {
    browseFirst: graph.browseFirst,
    frontierNext: [{
      key: 'host:shop.example.com|injection|unauth', assetKey: 'host:shop.example.com',
      riskFamily: 'injection', actor: 'unauth', priorityScore: 80,
    }],
    boardLeads: [{ id: 'l1', status: 'open', title: 'lead', target: 'https://shop.example.com/x' }],
  };
  let out = generateIntents(sources, { plan });
  assert.deepEqual(out.intents.map((i) => i.kind), ['browse-first'], 'attack intents deferred');
  // Claimed-only browse: pages recorded, gate still blocks.
  browseHost(graph, { provenance: 'claimed' });
  assert.equal(browseGate(graph.browseFirst).accounted, false);
  assert.equal(browseSummary(graph.browseFirst).toolPages, 0);
  // Tool-derived browse accounts the host and unlocks planning.
  browseHost(graph, { provenance: 'tool' });
  assert.equal(browseGate(graph.browseFirst).accounted, true);
  out = generateIntents(sources, { plan });
  assert.ok(out.intents.some((i) => i.kind === 'frontier-cell'), 'attack planning unlocked');
});

test('flow-derived intents: checkout/search/profile anchored, deduped vs frontier', () => {
  const graph = browseHost(freshGraph());
  const plan = emptyPlan();
  const out = generateIntents({
    browseFirst: graph.browseFirst,
    frontierNext: [{
      key: 'host:shop.example.com|injection|unauth', assetKey: 'host:shop.example.com',
      riskFamily: 'injection', actor: 'unauth', priorityScore: 80,
    }],
  }, { plan });
  const flows = out.intents.filter((i) => i.kind === 'flow');
  assert.ok(flows.some((i) => i.family === 'business-logic' && /checkout/.test(i.title)));
  assert.ok(flows.some((i) => i.family === 'access-control'));
  assert.ok(!flows.some((i) => i.family === 'injection'), 'search flow deduped vs frontier injection cell');
  // Regeneration dedupes against the ledger.
  const again = generateIntents({
    browseFirst: graph.browseFirst,
    frontierNext: [{
      key: 'host:shop.example.com|injection|unauth', assetKey: 'host:shop.example.com',
      riskFamily: 'injection', actor: 'unauth', priorityScore: 80,
    }],
  }, { plan });
  assert.equal(again.intents.filter((i) => i.kind === 'flow').length, 0);
});

test('completion predicate blocks unaccounted browse; legacy graph does not', () => {
  const graph = freshGraph();
  const blocked = completionPredicate({ ...completeBase(), browseFirst: graph.browseFirst });
  assert.equal(blocked.complete, false);
  assert.ok(blocked.blockers.some((b) => b.code === 'browse-first-unaccounted'));
  browseHost(graph);
  assert.equal(completionPredicate({ ...completeBase(), browseFirst: graph.browseFirst }).complete, true);
  // Legacy: no browseFirst at all -> old semantics.
  assert.equal(completionPredicate(completeBase()).complete, true);
  const legacy = emptyGraph('legacy');
  ensureBrowseFirstIn(legacy, {
    targets: [{ identifier: 'https://shop.example.com', assetType: 'url' }],
    required: true, legacyActivity: true,
  });
  assert.equal(legacy.browseFirst.status, 'grandfathered');
  assert.equal(browseGate(legacy.browseFirst).accounted, true);
});

test('waiver validation: api-only, unreachable, user-skip bases are code-checked', () => {
  const graph = freshGraph();
  const key = Object.keys(graph.browseFirst.hosts)[0];
  const reason = 'This asset is a JSON API with no web UI to browse at all.';
  assert.throws(() => waiveBrowseHostIn(graph, key, { basis: 'api-only', reason }),
    /api-type asset or captured evidence/);
  assert.throws(() => waiveBrowseHostIn(graph, key, { basis: 'user-skip', reason: 'The user said skip browsing and attack directly please.' }),
    /user to actually skip/);
  assert.throws(() => waiveBrowseHostIn(graph, key, { basis: 'unreachable', reason: 'The host did not respond to any browse attempt at all.' }),
    /tool-recorded blocked evidence/);
  assert.throws(() => waiveBrowseHostIn(graph, key, { basis: 'api-only', reason: 'short' }), /40\+/);
  const api = freshGraph([{ identifier: 'https://api.example.com', assetType: 'api' }]);
  const apiKey = Object.keys(api.browseFirst.hosts)[0];
  waiveBrowseHostIn(api, apiKey, { basis: 'api-only', reason });
  assert.equal(browseGate(api.browseFirst).accounted, true);
  assert.equal(browseSummary(api.browseFirst).waivedHosts, 1);
  // User skip only via code-set flag.
  const skipped = freshGraph(undefined, { userSkip: true });
  const skipKey = Object.keys(skipped.browseFirst.hosts)[0];
  waiveBrowseHostIn(skipped, skipKey, {
    basis: 'user-skip',
    reason: 'The user explicitly instructed skipping browse-first for this hunt.',
  });
  assert.equal(browseGate(skipped.browseFirst).accounted, true);
  assert.equal(detectBrowseSkip('hack kar de, skip browsing direct attack'), true);
  assert.equal(detectBrowseSkip('hack kar de example.com'), false);
});

test('scope rejection: out-of-scope page and state-changing method never record', () => {
  const graph = freshGraph();
  const out = recordBrowseObservationIn(graph,
    { url: 'https://evil.example.net/login' }, { provenance: 'tool' });
  assert.equal(out.recorded, false);
  assert.equal(out.reason, 'out-of-browse-scope');
  assert.throws(() => recordBrowseObservationIn(graph,
    { url: 'https://shop.example.com/checkout', method: 'POST' }, { provenance: 'tool' }),
  /read-only/);
  // Wildcard: apex is not browse surface, subdomain is.
  const wild = freshGraph([{ identifier: '*.example.com', assetType: 'wildcard' }]);
  assert.equal(recordBrowseObservationIn(wild,
    { url: 'https://example.com/' }, { provenance: 'tool' }).recorded, false);
  assert.equal(recordBrowseObservationIn(wild,
    { url: 'https://app.example.com/' }, { provenance: 'tool' }).recorded, true);
});

test('blocked walls and small-site inventory account honestly', () => {
  const graph = freshGraph();
  recordBrowseObservationIn(graph, {
    url: 'https://shop.example.com/login', status: 401, flowKinds: ['auth'],
    blockedReason: 'login-wall',
    blockedDetail: 'Login wall: every page redirects to sign-in, no test account provided yet.',
  }, { provenance: 'tool' });
  assert.equal(browseGate(graph.browseFirst).accounted, true, 'tool page + tool blocked wall accounts');
  assert.equal(browseSummary(graph.browseFirst).hosts[0].status, 'blocked');

  const small = freshGraph();
  recordBrowseObservationIn(small, {
    url: 'https://shop.example.com/', title: 'One page',
    inventory: {
      exhausted: true, noFlows: true,
      reason: 'Single-page site: navigation has no other in-scope pages or flows.',
    },
  }, { provenance: 'tool' });
  assert.equal(browseGate(small.browseFirst).accounted, true);
  // Claimed inventory does not.
  const claimed = freshGraph();
  recordBrowseObservationIn(claimed, {
    url: 'https://shop.example.com/',
    inventory: { exhausted: true, noFlows: true, reason: 'Single-page site with nothing else to browse here.' },
  }, { provenance: 'claimed' });
  assert.equal(browseGate(claimed.browseFirst).accounted, false);
});

test('stall recovery bounds: attempts exhausted closes blocked, never traps', () => {
  const graph = freshGraph();
  const key = Object.keys(graph.browseFirst.hosts)[0];
  recordBrowseAttemptIn(graph, key, { epoch: 0 });
  recordBrowseAttemptIn(graph, key, { epoch: 0 });
  assert.deepEqual(closeStalledBrowseHostsIn(graph), [], 'not yet bounded out');
  recordBrowseAttemptIn(graph, key, { epoch: 1 });
  assert.deepEqual(closeStalledBrowseHostsIn(graph), [key]);
  assert.equal(browseGate(graph.browseFirst).accounted, true);
  const summary = browseSummary(graph.browseFirst);
  assert.equal(summary.hosts[0].status, 'blocked');
  assert.ok(summary.hosts[0].blocked.some((b) => b.reason === 'attempts-exhausted'));
});

test('assignment gating: pool and supervisor assign only browse while active', () => {
  const graph = freshGraph();
  const plan = emptyPlan();
  generateIntents({
    browseFirst: graph.browseFirst,
    frontierNext: [{
      key: 'host:shop.example.com|injection|unauth', assetKey: 'host:shop.example.com',
      riskFamily: 'injection', actor: 'unauth',
    }],
  }, { plan });
  // Simulate an attack intent queued before browse existed.
  const attack = generateIntents({
    frontierNext: [{
      key: 'host:shop.example.com|xss|unauth', assetKey: 'host:shop.example.com',
      riskFamily: 'xss', actor: 'unauth',
    }],
  }, { plan: emptyPlan() }).intents[0];
  plan.intents[attack.id] = attack;
  const pool = planPoolAssignments(plan, {});
  assert.ok(pool.assign.length >= 1);
  assert.ok(pool.assign.every((a) => a.intent.kind === 'browse-first'));
  assert.ok(pool.skipped.some((s) => s.reason === 'browse-first-gate'));
  const chosen = chooseAssignments(plan, { maxWorkers: 3 });
  assert.ok(chosen.assign.every((i) => i.kind === 'browse-first'));
  assert.equal(specialistForIntent(pool.assign[0].intent), 'recon');
  assert.equal(resourceNeedForIntent(pool.assign[0].intent).browser, true);
  assert.ok(workerToolAllowlist({ family: 'recon', kind: 'browse-first' }).has('record_browse_observation'));
  assert.ok(workerToolAllowlist({ family: 'recon', kind: 'browse-first' }).has('browser_open'));
  const brief = workerBriefForIntent(pool.assign[0].intent, {});
  assert.match(brief, /Browse-first work/);
  assert.match(brief, /never submit|Never submit/i);
});

test('manager review: claimed browse rejected, tool-accounted browse accepted', () => {
  const graph = freshGraph();
  const plan = emptyPlan();
  const [intent] = generateIntents({ browseFirst: graph.browseFirst }, { plan }).intents;
  intent.status = 'running';
  const claimedResult = buildWorkerResult({
    title: 'browse', intentId: intent.id, outcome: 'negative',
    summary: 'Browsed the whole site, all flows understood.',
    coverageActivity: [], toolLog: [],
  });
  let review = reviewResult(intent, { result: claimedResult, browseFirst: graph.browseFirst });
  assert.notEqual(review.verdict, 'accept');
  browseHost(graph);
  const toolResult = buildWorkerResult({
    title: 'browse', intentId: intent.id, outcome: 'negative',
    summary: 'Browsed read-only; search and checkout flows recorded with evidence.',
    coverageActivity: [{ tool: 'http_fetch', host: 'shop.example.com', method: 'GET' }],
    toolLog: [{ tool: 'http_fetch', host: 'shop.example.com', ok: true },
      { tool: 'record_browse_observation', host: 'shop.example.com', ok: true }],
  });
  review = reviewResult(intent, { result: toolResult, browseFirst: graph.browseFirst });
  assert.equal(review.verdict, 'accept', JSON.stringify(review.checks));
});

test('ingest auto-records tool browse from read-only rounds only', () => {
  const graph = freshGraph();
  ingestToolRoundIn(graph, {
    roundId: 'r1',
    calls: [
      {
        name: 'http_fetch', args: { url: 'https://shop.example.com/', method: 'GET' },
        result: {
          ok: true, status: 200,
          body: '<title>Shop</title><a href="/search">Search</a><form method="post" action="/login"><input name="email"><input name="password"></form>',
          evidenceRef: { id: 'ev-home' },
        },
      },
      {
        name: 'http_fetch', args: { url: 'https://shop.example.com/checkout', method: 'POST' },
        result: { ok: true, status: 200, body: 'paid' },
      },
    ],
  });
  const summary = browseSummary(graph.browseFirst);
  assert.equal(summary.toolPages, 1, 'POST never counts as browsing');
  assert.ok(summary.hosts[0].flowKinds.includes('auth'), 'login form classified');
  assert.match(graphBrief(graph), /Browse-first/);
  assert.equal(guardState(graph).browseFirst.accounted, false);
});

test('tool gate predicate: attack tools blocked, browsing passes', () => {
  assert.equal(browseGateBlocksTool('http_fetch', { method: 'POST' }), true);
  assert.equal(browseGateBlocksTool('http_fetch', { method: 'GET' }), false);
  assert.equal(browseGateBlocksTool('browser_open', { steps: [{ action: 'goto', url: 'https://x/' }] }), false);
  assert.equal(browseGateBlocksTool('browser_open', { steps: [{ action: 'click', selector: '#pay' }] }), true);
  assert.equal(browseGateBlocksTool('differential_test', {}), true);
  assert.equal(browseGateBlocksTool('record_browse_observation', {}), false);
  assert.deepEqual(classifyFlows({ url: 'https://x/upload', title: 'Upload avatar' }), ['upload']);
});

test('observability: status + appendix show browse accounting, anti-spoof', () => {
  const graph = browseHost(freshGraph());
  const plan = emptyPlan();
  const status = supervisorStatus({ plan, browseFirst: graph.browseFirst, running: true });
  assert.equal(status.browseFirst.accounted, true);
  assert.equal(status.browseFirst.toolPages, 4);
  const appendix = reportAppendix({ plan, browseFirst: graph.browseFirst });
  assert.match(appendix, /Browse-first \(real-user exploration/);
  assert.match(appendix, /checkout/);
  const pending = supervisorStatus({ plan, browseFirst: freshGraph().browseFirst, running: true });
  assert.match(pending.chat.label, /Browse-first/);
});
