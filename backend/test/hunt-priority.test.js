/**
 * Cycle 4 — program-economics frontier/coverage ordering.
 * Pure + filesystem only: no Mongo, no LLM, no real hunt. The priority
 * score orders work; it never changes denominators, accounting or
 * completion, and never surfaces amounts/instructions/lead or finding text.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-hunt-priority-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');
const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const {
  buildPriorityContext, scoreFrontierCell, scoreCoverageItem,
  scoreExtractedLead, comparePriorityCandidates, interleaveByAsset,
  staticAssetPriority, PLAYBOOK_SEVERITY, PLAYBOOK_COST, PRIORITY_REASONS,
  normalizeBountyRange,
} = await import('../src/services/huntPriority.js');
const { PLAYBOOKS } = await import('../src/services/playbooks.js');
const {
  emptyGraph, upsertAssetIn, freezePhaseIn, recordTestIn, frontierStatus,
  graphBrief, guardState, frontierNudgeText, frontierBlocksCompletion,
} = await import('../src/services/huntGraph.js');
const {
  buildCoverageChecklist, coverageStatus, coverageNudgeText, toolActivityFromCall,
} = await import('../src/services/huntCoverage.js');
const { sortOpenLeads, nextLead } = await import('../src/services/huntLeads.js');
const { saveHuntScope, getHuntScope } = await import('../src/services/publicPrograms.js');

const NOW = Date.parse('2026-12-16T00:00:00.000Z');
const DAY = 86400000;
const ctx = (extra = {}) => buildPriorityContext({ now: NOW, ...extra });
const asset = (identifier, extra = {}) => ({ identifier, assetType: 'url', ...extra });

test('determinism, bounds, fixed reasons, malformed input is neutral and never throws', () => {
  const context = ctx({ scopeAssets: [asset('api.example.com', { assetType: 'api', eligibleForBounty: true, offersBounties: true, maxSeverity: 'critical' })] });
  const cell = { assetKey: 'host:api.example.com', riskFamily: 'injection', actor: 'unauth', status: 'untested' };
  const a = scoreFrontierCell(cell, context);
  const b = scoreFrontierCell(cell, context);
  assert.deepEqual(a, b, 'same inputs, same score');
  assert.equal(a.label, 'priority score');
  assert.ok(a.score >= 0 && a.score <= 100);
  assert.equal(Math.round(a.score * 10) / 10, a.score, 'one decimal');
  assert.ok(a.reasons.length <= 3);
  assert.ok(a.reasons.every((r) => PRIORITY_REASONS.includes(r)));
  assert.deepEqual(Object.keys(a.breakdown).sort(),
    ['actor', 'cost', 'coverageGap', 'penalty', 'program', 'severity', 'signal', 'surface']);
  for (const bad of [null, undefined, 42, 'x', [], { assetKey: {} }, { riskFamily: [] }]) {
    assert.doesNotThrow(() => scoreFrontierCell(bad, null));
    assert.doesNotThrow(() => scoreCoverageItem(bad, 'junk'));
    assert.doesNotThrow(() => scoreExtractedLead(bad, undefined));
    assert.doesNotThrow(() => staticAssetPriority(bad, null));
    assert.doesNotThrow(() => buildPriorityContext(bad));
  }
  const neutral = scoreFrontierCell(cell, ctx());
  assert.ok(neutral.reasons.includes('unknown-economics'));
  assert.equal(neutral.breakdown.program, 9, 'unknown eligible/offers/range = midpoint 3.5+2+3.5');
});

test('all 42 playbooks have severity overrides and explicit costs 2..10', () => {
  assert.equal(PLAYBOOKS.length, 42);
  for (const p of PLAYBOOKS) {
    assert.ok(PLAYBOOK_SEVERITY[p.id] !== undefined, `${p.id} severity override`);
    assert.ok(PLAYBOOK_COST[p.id] >= 2 && PLAYBOOK_COST[p.id] <= 10, `${p.id} cost`);
    const scored = scoreCoverageItem({ playbookId: p.id, asset: 'example.com', tools: [] }, ctx());
    assert.equal(scored.breakdown.severity, PLAYBOOK_SEVERITY[p.id], `${p.id} uncapped severity`);
  }
  assert.equal(PLAYBOOK_SEVERITY.sqli, 38);
  assert.equal(PLAYBOOK_SEVERITY['logging-monitoring'], 8);
});

test('severity cap: known caps bind, legacy none is unknown, explicit none+ineligible is 0', () => {
  const score = (extra) => scoreFrontierCell(
    { assetKey: 'host:api.example.com', riskFamily: 'injection', actor: 'unauth' },
    ctx({ scopeAssets: [asset('api.example.com', extra)] }),
  );
  assert.equal(score({ maxSeverity: 'critical' }).breakdown.severity, 38);
  assert.equal(score({ maxSeverity: 'high' }).breakdown.severity, 30);
  assert.equal(score({ maxSeverity: 'medium' }).breakdown.severity, 20);
  assert.equal(score({ maxSeverity: 'low' }).breakdown.severity, 10);
  assert.equal(score({ maxSeverity: 'info' }).breakdown.severity, 2);
  assert.equal(score({ maxSeverity: 'none' }).breakdown.severity, 38, 'legacy none = unknown, no cap');
  assert.equal(score({ maxSeverity: 'none', eligibleForBounty: true }).breakdown.severity, 38);
  assert.equal(score({ maxSeverity: 'none', eligibleForBounty: false }).breakdown.severity, 0);
  assert.equal(score({}).breakdown.severity, 38, 'missing severity = unknown');
  // Conservative: lowest known cap among exact-host matches wins.
  const two = ctx({
    scopeAssets: [
      asset('api.example.com', { maxSeverity: 'critical', programId: 'p1' }),
      asset('api.example.com', { maxSeverity: 'low', programId: 'p2' }),
      asset('*.example.com', { assetType: 'wildcard', maxSeverity: 'info', programId: 'p3' }),
    ],
  });
  assert.equal(
    scoreFrontierCell({ assetKey: 'host:api.example.com', riskFamily: 'injection', actor: 'unauth' }, two).breakdown.severity,
    10, 'lowest exact-host cap, wildcard cap does not drag it lower',
  );
});

test('program economics: eligible/offers tri-state and range normalisation rules', () => {
  const program = (extra, peers = []) => scoreCoverageItem(
    { playbookId: 'xss', asset: 'api.example.com', tools: [] },
    ctx({ scopeAssets: [asset('api.example.com', extra)], programs: peers }),
  ).breakdown.program;
  assert.equal(program({ eligibleForBounty: true, offersBounties: true }), 14.5, '7+4+neutral range 3.5');
  assert.equal(program({ eligibleForBounty: false, offersBounties: false }), 0);
  assert.equal(program({}), 9, 'unknown = 3.5+2+3.5');
  assert.ok(program({ eligibleForBounty: true, offersBounties: true })
    > program({}) && program({}) > program({ eligibleForBounty: false, offersBounties: false }));

  const range = (max, currency = 'USD') => ({ min: 100, max, currency });
  const mine = { eligibleForBounty: true, offersBounties: true, platform: 'hackerone', programId: 'mine', bountyRange: range(10000) };
  const peer = (id, max, currency = 'USD', platform = 'hackerone') => ({
    id, platform, offersBounties: true, bountyRange: range(max, currency),
  });
  // Same platform + currency: ranked on the log metric.
  assert.ok(program(mine, [peer('a', 500), peer('b', 1000)]) > 14.5, 'top of its group ranks up');
  assert.ok(program({ ...mine, bountyRange: range(200) }, [peer('a', 5000), peer('b', 10000)]) < 14.5);
  // Single program / mixed currency / other platform: neutral, no FX.
  assert.equal(program(mine, []), 14.5, 'single = neutral');
  assert.equal(program(mine, [peer('a', 500, 'EUR'), peer('b', 1000, 'EUR')]), 14.5, 'mixed currency = neutral');
  assert.equal(program(mine, [peer('a', 500, 'USD', 'bugcrowd')]), 14.5, 'other platform = neutral');
  // Invalid ranges are unknown; offers=false ignores any range.
  assert.equal(program({ ...mine, bountyRange: { min: 5, max: 1, currency: 'USD' } }), 14.5);
  assert.equal(program({ ...mine, bountyRange: { min: 100, max: 10000, currency: 'dollars' } }), 14.5);
  assert.equal(program({ ...mine, offersBounties: false }, [peer('a', 500)]), 7, 'offers false: range ignored');
  assert.equal(normalizeBountyRange({ min: '100', max: 200, currency: 'USD' }), null, 'string amounts are not verified numbers');
  assert.equal(normalizeBountyRange('up to $10,000 in policy text'), null, 'policy text never parsed');
});

test('actor matrix and coverage actor potential (best actor - 1)', () => {
  const frontier = (family, actor) => scoreFrontierCell(
    { assetKey: 'host:example.com', riskFamily: family, actor }, ctx(),
  ).breakdown.actor;
  assert.equal(frontier('access-control', 'B'), 8, 'B is the IDOR actor');
  assert.equal(frontier('access-control', 'A'), 5);
  assert.equal(frontier('auth-session', 'unauth'), 8);
  assert.equal(frontier('business-logic', 'A'), 8);
  assert.equal(frontier('business-logic', 'unauth'), 4);
  const coverage = scoreCoverageItem({ playbookId: 'idor-access-control', asset: 'example.com', tools: [] }, ctx());
  assert.equal(coverage.breakdown.actor, 7, 'coverage potential = max(7,5,8)-1');
});

test('surface: type, endpoint richness (log2 cap 4), sensitive categories', () => {
  const bare = scoreCoverageItem({ playbookId: 'xss', asset: 'example.com', tools: [] }, ctx({ scopeAssets: [asset('example.com')] }));
  assert.equal(bare.breakdown.surface, 4, 'url type only');
  const rich = scoreCoverageItem(
    { playbookId: 'xss', asset: 'api.example.com', tools: [] },
    ctx({
      scopeAssets: [asset('api.example.com', { assetType: 'api' })],
      endpoints: Array.from({ length: 15 }, (_, i) => `endpoint:api.example.com/admin/auth/payment/upload/users/${i}`),
    }),
  );
  assert.equal(rich.breakdown.surface, 12, 'api 5 + richness 4 + sensitive 3 (capped)');
  assert.ok(rich.reasons.includes('sensitive-surface') || rich.reasons.includes('rich-surface'));
});

test('positive signals: sources, exact path, dedup, strongest + 25% rest, cap 16', () => {
  const base = scoreCoverageItem({ playbookId: 'idor-access-control', asset: 'api.example.com', tools: [] }, ctx());
  assert.equal(base.breakdown.signal, 0);
  const withBoard = scoreCoverageItem(
    { playbookId: 'idor-access-control', asset: 'api.example.com', tools: [] },
    ctx({ boardLeads: [{ target: 'https://api.example.com/users/1', status: 'escalated', playbookId: 'idor-access-control', severityGuess: 'high', hasEvidence: true }] }),
  );
  assert.ok(withBoard.breakdown.signal > 10);
  assert.ok(withBoard.reasons.includes('board-lead'));
  const consulted = scoreCoverageItem(
    { playbookId: 'xss', asset: 'api.example.com', tools: [] },
    ctx({ coverageActivity: [{ tool: 'get_playbook', playbookId: 'xss', host: 'api.example.com' }] }),
  );
  assert.equal(consulted.breakdown.signal, 3, 'consulted playbook +3');
  const differential = scoreCoverageItem(
    { playbookId: 'idor-access-control', asset: 'api.example.com', tools: [] },
    ctx({ coverageActivity: [{ tool: 'differential_test', host: 'api.example.com', riskFamily: 'access-control', hintCount: 2 }] }),
  );
  assert.ok(differential.breakdown.signal >= 10);
  assert.ok(differential.reasons.includes('differential-hint'));
  // Everything at once still caps at 16; duplicates do not stack.
  const many = {
    boardLeads: Array.from({ length: 5 }, () => ({ target: 'https://api.example.com/users/1', status: 'confirmed', playbookId: 'idor-access-control', severityGuess: 'critical', hasEvidence: true })),
    extractedLeads: [{ kind: 'api-key', target: 'https://api.example.com/app.js', status: 'open', priority: 1 }],
    hypotheses: [{ target: 'https://api.example.com/users/1', status: 'open', family: 'access-control', severity: 'critical' }],
    findings: [{ target: 'https://api.example.com/users/1', bugClass: 'idor-access-control', severity: 'critical', verificationClass: 'evidence-verified' }],
    differentialHints: [{ target: 'https://api.example.com/users/1', family: 'access-control' }],
  };
  const capped = scoreCoverageItem({ playbookId: 'idor-access-control', asset: 'api.example.com', tools: [] }, ctx(many));
  assert.equal(capped.breakdown.signal, 16);
  // Exact-path extracted lead beats host-only for a frontier endpoint cell.
  const leadCtx = ctx({ extractedLeads: [{ kind: 'endpoint', target: 'https://api.example.com/admin/export', status: 'open', priority: 1 }] });
  const exact = scoreFrontierCell({ assetKey: 'endpoint:api.example.com/admin/export', riskFamily: 'access-control', actor: 'B' }, leadCtx);
  const hostOnly = scoreFrontierCell({ assetKey: 'endpoint:api.example.com/other', riskFamily: 'access-control', actor: 'B' }, leadCtx);
  assert.ok(exact.breakdown.signal > hostOnly.breakdown.signal);
});

test('penalties: refuted/dropped decay, failed retest/blind, submissions, governor; cap 16, never exclude', () => {
  const item = { playbookId: 'xss', asset: 'api.example.com', tools: [] };
  const clean = scoreCoverageItem(item, ctx());
  const refuted = scoreCoverageItem(item, ctx({
    hypotheses: [{ target: 'https://api.example.com/search', status: 'refuted', family: 'xss', updatedAt: NOW }],
  }));
  assert.ok(refuted.breakdown.penalty > 0 && refuted.score < clean.score);
  const oldRefuted = scoreCoverageItem(item, ctx({
    hypotheses: [{ target: 'https://api.example.com/search', status: 'refuted', family: 'xss', updatedAt: NOW - 180 * DAY }],
  }));
  assert.ok(oldRefuted.breakdown.penalty < refuted.breakdown.penalty, 'age decay');
  const failed = scoreCoverageItem(item, ctx({
    findings: [{ target: 'https://api.example.com/search', bugClass: 'xss', verificationClass: 'suspected', retestOutcome: 'not-reproduced', blindOutcome: 'failed', updatedAt: NOW }],
  }));
  assert.ok(failed.breakdown.penalty >= 7);
  const governor = scoreCoverageItem(item, ctx({
    governor: { hosts: { 'api.example.com': { tokens: 0, strikes: 3, blockedUntil: NOW + 60000, updatedAt: NOW } } },
  }));
  assert.ok(governor.breakdown.penalty >= 8);
  assert.ok(governor.reasons.includes('governor-backoff'));
  const dupRate = scoreCoverageItem(item, ctx({
    scopeAssets: [asset('api.example.com', { programId: 'prog1' })],
    submissions: [
      { asset: 'api.example.com', programId: 'prog1', platformState: 'duplicate', updatedAt: NOW },
      { asset: 'other.example.com', programId: 'prog1', platformState: 'duplicate', updatedAt: NOW },
      { asset: 'other.example.com', programId: 'prog1', platformState: 'not-applicable', updatedAt: NOW },
      { asset: 'other.example.com', programId: 'prog1', platformState: 'informative', updatedAt: NOW },
    ],
  }));
  assert.ok(dupRate.breakdown.penalty > 6, 'duplicate + program duplicate rate');
  const everything = scoreCoverageItem(item, ctx({
    hypotheses: [{ target: 'https://api.example.com/search', status: 'refuted', family: 'xss', updatedAt: NOW }],
    boardLeads: [{ target: 'https://api.example.com/search', status: 'refuted', playbookId: 'xss', updatedAt: NOW }],
    extractedLeads: [{ kind: 'url', target: 'https://api.example.com/search', status: 'dropped', droppedAt: NOW }],
    findings: [{ target: 'https://api.example.com/search', bugClass: 'xss', retestOutcome: 'failed', blindOutcome: 'failed', updatedAt: NOW }],
    submissions: [{ asset: 'api.example.com', platformState: 'duplicate', updatedAt: NOW }],
    governor: { hosts: { 'api.example.com': { tokens: 0, strikes: 9, blockedUntil: NOW + 60000, updatedAt: NOW } } },
  }));
  assert.ok(everything.breakdown.penalty <= 16, 'penalty cap');
  assert.ok(everything.score >= 0, 'penalised, never excluded or negative');
});

test('cost: frontier family costs and playbook expensive-tool additions cap at +3', () => {
  assert.equal(scoreFrontierCell({ assetKey: 'host:example.com', riskFamily: 'injection', actor: 'unauth' }, ctx()).breakdown.cost, 10);
  assert.equal(scoreFrontierCell({ assetKey: 'host:example.com', riskFamily: 'headers-config', actor: 'unauth' }, ctx()).breakdown.cost, 2);
  const expensive = scoreCoverageItem(
    { playbookId: 'info-disclosure', asset: 'example.com', tools: ['ffuf', 'nuclei', 'http_fetch', 'browser_open', 'dalfox'] },
    ctx(),
  );
  assert.equal(expensive.breakdown.cost, PLAYBOOK_COST['info-disclosure'] + 3);
});

test('compare tuple + interleave: fairness first, deterministic tiebreaks', () => {
  const cand = (extra) => ({
    assetKey: 'host:a.example.com', riskFamily: 'xss', actor: 'unauth',
    status: 'untested', accountedCount: 0,
    priority: { score: 50, breakdown: { severity: 22, signal: 0, cost: 6 } },
    key: 'k', ...extra,
  });
  // Least-accounted beats higher score; untested beats legacy close.
  assert.ok(comparePriorityCandidates(cand({ accountedCount: 0 }), cand({ accountedCount: 5, priority: { score: 99, breakdown: { severity: 38, signal: 16, cost: 2 } } })) < 0);
  assert.ok(comparePriorityCandidates(cand({}), cand({ status: 'skipped', priority: { score: 99, breakdown: { severity: 38, signal: 16, cost: 2 } } })) < 0);
  // Then score, severity, signal, cost, asset, family, actor unauth<A<B, key.
  assert.ok(comparePriorityCandidates(cand({ actor: 'unauth' }), cand({ actor: 'A' })) < 0);
  assert.ok(comparePriorityCandidates(cand({ actor: 'A' }), cand({ actor: 'B' })) < 0);
  assert.ok(comparePriorityCandidates(cand({ assetKey: 'host:a.example.com' }), cand({ assetKey: 'host:b.example.com' })) < 0);
  const interleaved = interleaveByAsset([
    { asset: 'a', n: 1 }, { asset: 'a', n: 2 }, { asset: 'b', n: 3 }, { asset: 'a', n: 4 }, { asset: 'b', n: 5 },
  ]);
  assert.deepEqual(interleaved.map((x) => x.n), [1, 3, 2, 5, 4]);
  assert.deepEqual(interleaveByAsset(null), []);
});

test('frontier ordering: counts/completion unchanged, least-covered first, interleave, legacy closes last', () => {
  const g = emptyGraph('c1');
  upsertAssetIn(g, 'a.example.com');
  upsertAssetIn(g, 'b.example.com');
  freezePhaseIn(g, { phase: 1, assetKeys: ['host:a.example.com', 'host:b.example.com'], riskFamilies: ['injection', 'headers-config'], actors: ['unauth'] });
  const context = ctx({
    scopeAssets: [
      asset('a.example.com', { eligibleForBounty: true, offersBounties: true, maxSeverity: 'critical' }),
      asset('b.example.com', { eligibleForBounty: false, offersBounties: false, maxSeverity: 'low' }),
    ],
  });
  const legacy = frontierStatus(g, { phase: 1 });
  const ordered = frontierStatus(g, { phase: 1, priorityContext: context, nextLimit: 4 });
  for (const k of ['total', 'tested', 'blocked', 'skipped', 'accounted', 'unresolved', 'resolved', 'remaining', 'complete']) {
    assert.equal(ordered[k], legacy[k], `${k} unchanged by ordering`);
  }
  assert.equal(ordered.next[0].assetKey, 'host:a.example.com');
  assert.equal(ordered.next[0].riskFamily, 'injection', 'high-value family first on the eligible asset');
  assert.ok(Number.isFinite(ordered.next[0].priorityScore));
  assert.equal(ordered.next[1].assetKey, 'host:b.example.com', 'interleaved by asset before slice');
  assert.equal(frontierBlocksCompletion(ordered), true);

  // Least-covered asset leads even when the other asset scores higher.
  recordTestIn(g, { assetKey: 'host:a.example.com', riskFamily: 'injection', actor: 'unauth', outcome: 'no-issue' });
  recordTestIn(g, { assetKey: 'host:a.example.com', riskFamily: 'headers-config', actor: 'unauth', outcome: 'no-issue' });
  const after = frontierStatus(g, { phase: 1, priorityContext: context });
  assert.equal(after.next[0].assetKey, 'host:b.example.com', 'a is fully accounted; b leads');
  assert.equal(after.accounted, 2);

  // Legacy reason-less close sorts after untested cells.
  const g2 = emptyGraph('c2');
  upsertAssetIn(g2, 'a.example.com');
  freezePhaseIn(g2, { phase: 1, assetKeys: ['host:a.example.com'], riskFamilies: ['injection', 'xss'], actors: ['unauth'] });
  g2.cells['host:a.example.com|injection|unauth'].status = 'skipped'; // legacy, no reason
  const status2 = frontierStatus(g2, { phase: 1, priorityContext: context });
  assert.equal(status2.next[0].riskFamily, 'xss', 'untested before legacy reason-less close');
  assert.equal(status2.next[1].status, 'skipped');
  assert.equal(status2.complete, false);
  assert.equal(guardState(g2, { phase: 1, priorityContext: context }).complete, false);

  // Brief + nudge carry score/reasons, bounded, no amounts.
  const brief = graphBrief(g, { phase: 1, priorityContext: context, maxChars: 2000 });
  assert.match(brief, /Frontier next \(priority score \d+\.\d; reasons: [a-z-]+/);
  const nudge = frontierNudgeText(ordered, { phase: 1 });
  assert.match(nudge, /priority score \d+\.\d; reasons:/);
  assert.doesNotMatch(brief + nudge, /\$\d|USD|bountyRange/);
});

test('coverage ordering: high-value first, interleave, rotation, counts unchanged', () => {
  const scope = {
    assets: [
      asset('low.example.com', { eligibleForBounty: false, offersBounties: false, maxSeverity: 'low' }),
      asset('api.example.com', { assetType: 'api', eligibleForBounty: true, offersBounties: true, maxSeverity: 'critical' }),
    ],
    huntProgram: null,
  };
  const checklist = buildCoverageChecklist(scope);
  const context = ctx({ scope });
  const legacy = coverageStatus(checklist, []);
  const ordered = coverageStatus(checklist, [], [], { priorityContext: context });
  assert.equal(ordered.total, legacy.total);
  assert.equal(ordered.covered, legacy.covered);
  assert.equal(ordered.complete, legacy.complete);
  assert.equal(ordered.next.asset, 'api.example.com', 'eligible critical api asset first');
  assert.ok(ordered.next.priority.breakdown.severity >= 36, 'a highest-severity playbook first (cost breaks the 38 vs 36 tie)');
  assert.ok(Number.isFinite(ordered.next.priorityScore));
  assert.notEqual(ordered.candidates[1].asset, ordered.candidates[0].asset, 'candidates interleaved by asset');
  // Rotation: picking a candidate whose asset differs from the last nudge.
  const rotated = ordered.candidates.find((c) => c.asset !== ordered.next.asset);
  assert.ok(rotated && rotated.asset === 'low.example.com');
  const nudge = coverageNudgeText(ordered);
  assert.match(nudge, /priority score \d+\.\d; reasons:/);
  assert.doesNotMatch(nudge, /\$\d|USD/);
  // Least-covered asset still leads after the high-value asset is resolved.
  // Resolve api.example.com with real work: consult every playbook, then
  // 28 distinct family-relevant tests (allocation cap 3/signature) plus
  // specialized tools for subdomain-takeover.
  const activity = [
    ...PLAYBOOKS.map((p) => ({ tool: 'get_playbook', playbookId: p.id, host: 'api.example.com', target: 'https://api.example.com/' })),
    ...Array.from({ length: 28 }, (_, i) => toolActivityFromCall('http_fetch', {
      url: `https://api.example.com/target?q=probe${i}&id=${100 + i}&url=https://example.invalid/${i}&file=report${i}.txt`,
      method: 'POST',
      headers: { Authorization: 'Bearer mock', 'X-Forwarded-Host': `p${i}.example.invalid`, Origin: 'https://example.invalid', Upgrade: 'websocket' },
      body: JSON.stringify({ query: `{ f${i} }`, file: `u${i}.txt`, price: i + 1 }),
    }, { status: 200 })),
    ...Array.from({ length: 4 }, (_, i) => toolActivityFromCall('dns_lookup', { host: 'api.example.com', record: ['A', 'AAAA', 'CNAME', 'TXT'][i] }, { ok: true })),
    ...Array.from({ length: 4 }, (_, i) => toolActivityFromCall('port_scan', { host: 'api.example.com', ports: [80 + i] }, { ok: true })),
  ];
  const after = coverageStatus(checklist, activity, [], { priorityContext: context });
  assert.equal(after.next.asset, 'low.example.com');
  assert.equal(after.covered, PLAYBOOKS.length);
});

test('static selection: hunt-program rank/cap, account group round-robin, dynamic signals never alter membership', () => {
  const huntScope = {
    huntProgram: { name: 'Prog', url: 'https://hackerone.com/prog', platform: 'hackerone', handle: 'prog', offersBounties: true },
    assets: [
      asset('low.example.com', { huntProgram: true, eligibleForBounty: false, offersBounties: true, maxSeverity: 'low' }),
      asset('api.example.com', { huntProgram: true, assetType: 'api', eligibleForBounty: true, offersBounties: true, maxSeverity: 'critical' }),
      asset('mid.example.com', { huntProgram: true, eligibleForBounty: true, offersBounties: true, maxSeverity: 'medium' }),
      asset('owned.example.com', {}),
    ],
  };
  const capped = buildCoverageChecklist(huntScope, { maxAssets: 2 });
  assert.deepEqual(capped.assets, ['api.example.com', 'mid.example.com'], 'static rank decides the cap');
  assert.equal(capped.skipped.overCap, 1);
  assert.deepEqual(capped.skipped.accountAssets, ['owned.example.com']);
  assert.equal(capped.assetMeta.length, 2);
  assert.ok(capped.assetMeta.every((m) => !('bountyRange' in m) && !('instruction' in m)), 'no amounts/instructions in assetMeta');
  assert.ok(capped.items.every((i) => i.assetMeta && Array.isArray(i.tools)));

  // Account scope: two programs + owned round-robin under the cap.
  const accountScope = {
    assets: [
      ...[1, 2, 3].map((i) => asset(`a${i}.example.com`, { programId: 'p1', platform: 'hackerone', eligibleForBounty: true, offersBounties: true, maxSeverity: 'critical' })),
      asset('b1.example.com', { programId: 'p2', platform: 'bugcrowd', eligibleForBounty: true, offersBounties: true, maxSeverity: 'high' }),
      asset('owned.example.com', {}),
    ],
    huntProgram: null,
  };
  const account = buildCoverageChecklist(accountScope, { maxAssets: 3 });
  assert.equal(account.assets.length, 3);
  assert.ok(account.assets.includes('b1.example.com'), 'second program not monopolised out');
  assert.ok(account.assets.includes('owned.example.com'), 'owned group gets a slot');
  assert.equal(account.skipped.overCap, 2);

  // Dynamic signals in the context do not change static membership.
  const noisy = ctx({
    scope: huntScope,
    boardLeads: [{ target: 'https://low.example.com/x', status: 'confirmed', severityGuess: 'critical', hasEvidence: true }],
    findings: [{ target: 'https://low.example.com/x', verificationClass: 'evidence-verified', severity: 'critical' }],
  });
  assert.deepEqual(buildCoverageChecklist(huntScope, { maxAssets: 2, priorityContext: noisy }).assets, capped.assets);
  const statik = staticAssetPriority(huntScope.assets[1], noisy);
  assert.ok(statik.score > staticAssetPriority(huntScope.assets[0], noisy).score);
});

test('extracted leads: legacy default unchanged; context ordering uses economics + ageing', () => {
  const leads = [
    { id: 'l1', kind: 'url', target: 'https://low.example.com/x', detail: 'd', status: 'open', priority: 3, at: new Date(NOW - 20 * DAY).toISOString() },
    { id: 'l2', kind: 'api-key', target: 'https://api.example.com/app.js', detail: 'd', status: 'open', priority: 1, at: new Date(NOW).toISOString() },
    { id: 'l3', kind: 'endpoint', target: 'https://api.example.com/admin', detail: 'd', status: 'open', priority: 1, at: new Date(NOW - 5 * DAY).toISOString() },
  ];
  assert.deepEqual(sortOpenLeads(leads).map((l) => l.id), ['l3', 'l2', 'l1'], 'legacy priority, then oldest first');
  const context = ctx({
    scopeAssets: [
      asset('api.example.com', { assetType: 'api', eligibleForBounty: true, offersBounties: true, maxSeverity: 'critical' }),
      asset('low.example.com', { eligibleForBounty: false, offersBounties: false, maxSeverity: 'low' }),
    ],
  });
  const ordered = sortOpenLeads(leads, context);
  assert.equal(ordered[0].id, 'l2');
  assert.ok(ordered.every((l) => Number.isFinite(l.priorityScore) && Number.isFinite(l.orderingScore)));
  assert.equal(nextLead(leads, context).id, 'l2');
  // Ageing: same lead, older, gains up to +12 ordering bonus.
  const young = scoreExtractedLead({ ...leads[2], at: new Date(NOW).toISOString() }, context);
  const old = scoreExtractedLead({ ...leads[2], at: new Date(NOW - 30 * DAY).toISOString() }, context);
  assert.equal(old.ageBonus, 12);
  assert.ok(old.orderingScore > young.orderingScore);
  assert.ok(old.reasons.includes('ageing-lead'));
  // Originals are not mutated by context ordering.
  assert.equal(leads[0].priorityScore, undefined);
});

test('saveHuntScope preserves economics; range only when verified-normalised', async () => {
  const record = await saveHuntScope('0123456789abcdef01234567', 'chat-priority', {
    platform: 'hackerone', handle: 'prog', name: 'Prog', url: 'https://hackerone.com/prog',
    offersBounties: true,
    bountyRange: { min: 100, max: 5000, currency: 'usd' },
    inScope: [{ identifier: 'api.example.com', assetType: 'api', maxSeverity: 'HIGH', eligibleForBounty: true }],
    outOfScope: [],
    rules: 'Bounties up to $999999 for criticals',
  });
  assert.equal(record.offersBounties, true);
  assert.deepEqual(record.bountyRange, { min: 100, max: 5000, currency: 'USD' });
  assert.equal(record.inScope[0].maxSeverity, 'high');
  assert.equal(record.inScope[0].eligibleForBounty, true);
  const junk = await saveHuntScope('0123456789abcdef01234567', 'chat-priority-2', {
    platform: 'vdp', handle: 'example.com', name: 'VDP', url: 'https://example.com/security',
    offersBounties: undefined,
    bountyRange: 'see policy: $5000',
    inScope: [{ identifier: 'example.com', assetType: 'url' }],
    outOfScope: [],
    rules: 'We pay $5000',
  });
  assert.equal(junk.offersBounties, null, 'unknown stays unknown');
  assert.equal(junk.bountyRange, null, 'policy text never parsed into a range');
  assert.equal(junk.inScope[0].maxSeverity, null);
  assert.equal(junk.inScope[0].eligibleForBounty, null);
  assert.equal((await getHuntScope('0123456789abcdef01234567', 'chat-priority')).handle, 'prog');
});

test('toolActivityFromCall: differential hint presence is bounded, no hint text', () => {
  const act = toolActivityFromCall(
    'differential_test',
    { url: 'https://api.example.com/users/1', riskFamily: 'access-control' },
    { hints: [{ kind: 'x', detail: 'secret detail' }] },
  );
  assert.equal(act.hintCount, 1);
  assert.equal(act.riskFamily, 'access-control');
  assert.ok(!JSON.stringify(act).includes('secret detail'));
});
