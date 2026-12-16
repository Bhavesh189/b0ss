/**
 * Cycle 7 planner intent ledger + deterministic planner (SHADOW only):
 * generation from every source, dedup (active / dropped / refuted ledger /
 * changed mutation), lifecycle table + illegal moves, completion predicate
 * truth table (incl. vacuous empty scope), caps + terminal pruning,
 * graph.plan backfill/persistence, and shadow wiring beside the guard
 * (board leads shadow-counted, huntMayComplete unchanged).
 * Pure + filesystem only; no live AI, no hunt, no network target.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-hunt-plan-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');
const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore, getStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const {
  PLAN_CAPS, INTENT_KINDS, INTENT_STATUSES, emptyPlan, ensurePlan, createIntent,
  dedupKeyFor, generateIntents, transitionIntent, completionPredicate,
  prunePlan, planSummary, activeIntents,
} = await import('../src/services/huntPlan.js');
const { emptyGraph, loadGraph, withHuntGraph, graphPath } =
  await import('../src/services/huntGraph.js');
const { shadowPlanIntents } = await import('../src/services/agent.js');
const { readHuntLog } = await import('../src/services/huntLog.js');

const USER = '0123456789abcdef01234567';
let seq = 0;
const chat = () => `plan-chat-${++seq}`;

const frontierCell = {
  key: 'endpoint:api.example.com/users/{id}|access-control|B',
  assetKey: 'endpoint:api.example.com/users/{id}',
  riskFamily: 'access-control', actor: 'B', status: 'untested',
  priorityScore: 77.5, priorityReasons: ['program-economics', 'endpoint-surface'],
};
const boardLead = {
  id: 'lead_board1', status: 'escalated', title: 'IDOR on profile?',
  hypothesis: 'change the user id and read another profile',
  target: 'https://api.example.com/users/2', severityGuess: 'high',
  playbookId: 'idor-access-control', family: 'access-control', assignee: 'specialist-1',
};
const extractedLead = {
  id: 'lead_ext1', kind: 'param', status: 'open', priority: 1,
  target: 'https://api.example.com/search?q=x', detail: 'q', source: 'discover_params',
};

function allSources() {
  return {
    phase: 2,
    frontier: { total: 30, unresolved: 12, next: [frontierCell] },
    authzNext: [
      {
        resourceKey: 'authz_leak', host: 'api.example.com', pathTemplate: '/users/{id}',
        method: 'GET', actor: 'B', state: 'leak', expected: 'deny', unverified: true,
        feeder: { evidenceRefs: [{ id: 'ev_owner' }, { id: 'ev_treat' }], sensitiveFieldNames: ['email'] },
      },
      {
        resourceKey: 'authz_sus', host: 'api.example.com', pathTemplate: '/orders/{id}',
        method: 'GET', actor: 'unauth', state: 'suspected', expected: 'deny', unverified: true,
      },
      {
        resourceKey: 'authz_unk', host: 'api.example.com', pathTemplate: '/admin/users',
        method: 'GET', actor: 'A', state: 'unknown', expected: 'unknown', unverified: false,
      },
    ],
    extractedLeads: [extractedLead, { ...extractedLead, id: 'lead_done', status: 'followed' }],
    boardLeads: [
      boardLead,
      { ...boardLead, id: 'lead_board2', status: 'assigned', title: 'Assigned lead' },
      { ...boardLead, id: 'lead_board3', status: 'open', title: 'Open lead' },
      { ...boardLead, id: 'lead_board4', status: 'dropped', title: 'Dropped lead' },
      { ...boardLead, id: 'lead_board5', status: 'confirmed', title: 'Confirmed lead' },
    ],
    graphHypotheses: [{
      id: 'node_h1', kind: 'hypothesis', status: 'open',
      text: 'SSRF via webhook url', anchors: ['endpoint:api.example.com/webhook'],
    }],
    logHypotheses: [
      { hypothesis: 'SSRF via webhook url', target: 'endpoint:api.example.com/webhook', status: 'open' },
      { hypothesis: 'JWT alg confusion', target: 'https://api.example.com/auth', status: 'open' },
      { hypothesis: 'already refuted idea', target: 'https://api.example.com/x', status: 'refuted' },
    ],
    coverage: {
      complete: false, total: 42, remaining: 40, covered: 2, assets: ['api.example.com'],
      candidates: [{
        id: 'xss@api.example.com', playbookId: 'xss', playbookName: 'XSS',
        asset: 'api.example.com', tools: ['get_playbook', 'http_fetch'],
        priorityScore: 61, priorityReasons: ['coverage-gap'],
      }],
    },
    findings: [
      { id: 'f_cand', title: 'Candidate IDOR', target: 'https://api.example.com/users/2', bugClass: 'idor-access-control', ...{ status: 'unverified', reproduction: 'steps', evidenceRefs: [{ id: 'ev_1', hash: 'h', tool: 'differential' }], retest: { scopeChecked: true, outcome: 'reproduced', expect: { status: 200 } } } },
      { id: 'f_leg', title: 'Legacy XSS', target: 'https://api.example.com/search', bugClass: 'xss', status: 'verified', reproduction: 'steps', reproduced: true },
      { id: 'f_sus', title: 'Suspected SSRF', target: 'https://api.example.com/fetch', bugClass: 'ssrf', verificationClass: 'suspected', severity: 'high' },
      { id: 'f_conf', title: 'Confirmed IDOR', target: 'https://api.example.com/users/2', bugClass: 'idor-access-control', status: 'verified', reproduction: 'steps', evidenceRefs: [{ id: 'ev_2', hash: 'h', tool: 'differential' }], retest: { scopeChecked: true, outcome: 'reproduced', blind: true }, blindCheck: { outcome: 'passed', boundEvidenceId: 'ev_2', checks: { scopeChecked: true } } },
    ],
    // Cycle 23: one checkout workflow with an unaccounted high-risk
    // abuse case -> a logic intent.
    logic: {
      version: 1,
      workflows: {
        wf_checkout: {
          id: 'wf_checkout', kind: 'checkout', host: 'api.example.com',
          pattern: 'api.example.com/checkout', states: ['cart', 'paid'],
          transitions: [], invariants: [], provenance: 'browse',
        },
      },
      cases: {
        case_skip: {
          id: 'case_skip', workflowId: 'wf_checkout', kind: 'skip-step',
          risk: 'high', status: 'open', plan: [], invariantIds: [],
          attempts: 0, evidenceRefs: [], history: [],
        },
      },
    },
    reconWiden: { anchors: ['api.example.com'], reason: 'known surface exhausted' },
    reportNeeded: true,
  };
}

test('generation: every deterministic source produces its intent kind', () => {
  const plan = emptyPlan();
  const { intents, candidates, byKind, skipped } = generateIntents(allSources(), { plan });
  const kinds = new Set(intents.map((i) => i.kind));
  // browse-first/flow are phase-exclusive (gate vs accounted) and are
  // covered end-to-end in browse-first.test.js.
  for (const kind of INTENT_KINDS.filter((k) => !['browse-first', 'flow'].includes(k))) {
    assert.ok(kinds.has(kind), `kind ${kind} generated`);
  }
  // Cycle 11: the graph/log hypothesis twin dedups twice — once as a
  // hypothesis intent, once as a confirmed+hypothesis chain intent.
  assert.equal(candidates, intents.length + 2, 'only the graph/log hypothesis twin dedups (hypothesis + chain)');
  assert.equal(skipped.length, 2);
  assert.ok(byKind.blind >= 2, 'authz leak + evidence-candidate both blind');
  assert.ok(byKind.chain >= 1, 'confirmed finding + open lead chains');
  assert.equal(plan.epoch, 2, 'epoch follows the hunt phase');
  assert.equal(plan.lastReplan.newIntents, intents.length);
  assert.equal(plan.lastWiden.newIntents, 1);

  const bySource = (source) => intents.filter((i) => i.source === source);
  // Frontier: priorityContext score/reasons carried, cell identity kept.
  const frontier = bySource('frontier')[0];
  assert.equal(frontier.priorityScore, 77.5);
  assert.ok(frontier.priorityReasons.includes('program-economics'));
  assert.deepEqual(frontier.cellKeys, [frontierCell.key]);
  assert.equal(frontier.actor, 'B');
  assert.equal(frontier.family, 'access-control');
  // Authz leak -> blind with feeder evidence; suspected/unknown -> authz-cell.
  const leak = bySource('authz-leak')[0];
  assert.equal(leak.kind, 'blind');
  assert.ok(leak.evidenceRequired.some((e) => e.includes('ev_owner')), 'blind feeder evidenceRefs ride along');
  assert.equal(bySource('authz').length, 2);
  assert.ok(bySource('authz').every((i) => i.kind === 'authz-cell'));
  // Leads: extracted open only; board open/assigned/escalated only.
  assert.equal(bySource('lead-extracted').length, 1);
  assert.deepEqual(bySource('lead-extracted')[0].leadRef, { store: 'extracted', id: 'lead_ext1' });
  assert.equal(bySource('lead-board').length, 3, 'dropped/confirmed board leads excluded');
  assert.ok(bySource('lead-board').every((i) => i.leadRef.store === 'board'));
  const escalated = bySource('lead-board').find((i) => i.leadRef.id === 'lead_board1');
  assert.ok(escalated.priorityReasons.includes('board-escalated'));
  // Hypotheses: graph + log twin dedups to one; refuted log entry excluded.
  const hyps = intents.filter((i) => i.kind === 'hypothesis');
  assert.equal(hyps.length, 2);
  // Coverage: success requires a testing tool, never get_playbook alone.
  const coverage = bySource('coverage')[0];
  assert.ok(coverage.successCriteria.some((c) => c.includes('family-relevant')));
  assert.ok(coverage.successCriteria.some((c) => c.includes('does NOT satisfy this intent')));
  assert.equal(coverage.playbookId, 'xss');
  // Findings mapping.
  assert.equal(bySource('finding-candidate')[0].kind, 'blind');
  assert.equal(bySource('finding-legacy')[0].kind, 'verify');
  assert.ok(bySource('finding-legacy')[0].successCriteria.some((c) => c.includes('never reported as confirmed')));
  assert.equal(bySource('finding-suspected')[0].kind, 'verify');
  const chain = bySource('finding-chain')[0];
  assert.equal(chain.kind, 'chain');
  assert.equal(chain.sourceRef.store, 'finding');
  assert.ok(chain.leadRef, 'chain carries the lead it pairs with');
  // Report intent keeps submission approval brakes explicit.
  assert.ok(bySource('report')[0].successCriteria.some((c) => c.includes('no submission without')));
});

test('intent shape: every ledger field present with sane defaults', () => {
  const intent = createIntent({
    kind: 'lead', title: 't', hypothesis: 'h', anchors: ['a.example.com'],
    leadRef: { store: 'board', id: 'l1' }, playbookId: 'xss', family: 'xss',
    actor: 'A', mutation: 'inject a marker', expectedSignal: 'reflection',
  }, { epoch: 3 });
  for (const field of [
    'id', 'dedupKey', 'kind', 'title', 'hypothesis', 'anchors', 'cellKeys',
    'leadRef', 'playbookId', 'family', 'actor', 'mutation', 'expectedSignal',
    'successCriteria', 'evidenceRequired', 'priorityScore', 'priorityReasons',
    'estTokens', 'estRequests', 'status', 'attempts', 'assignee', 'leaseUntil',
    'deferUntil', 'deferReason', 'createdBy', 'epoch', 'parentIntentId',
    'history', 'result',
  ]) assert.ok(field in intent, `field ${field}`);
  assert.equal(intent.status, 'queued');
  assert.equal(intent.attempts, 0);
  assert.equal(intent.epoch, 3);
  assert.equal(intent.createdBy, 'planner');
  assert.ok(intent.estTokens > 0 && intent.estRequests > 0);
  assert.equal(intent.history.length, 1);
  assert.throws(() => createIntent({ kind: 'nonsense' }), /Unknown intent kind/);
});

test('dedup: active suppresses, dropped/refuted ledger suppresses, done replans, changed mutation is new', () => {
  const plan = emptyPlan();
  const sources = { boardLeads: [boardLead] };
  const first = generateIntents(sources, { plan });
  assert.equal(first.intents.length, 1);
  const again = generateIntents(sources, { plan });
  assert.equal(again.intents.length, 0, 'active intent suppresses regeneration');
  assert.equal(again.skipped[0].reason, 'duplicate-active');

  // Changed mutation -> new dedupKey -> new intent.
  const changed = generateIntents(
    { boardLeads: [{ ...boardLead, mutation: 'swap the method to DELETE instead' }] },
    { plan },
  );
  assert.equal(changed.intents.length, 1, 'changed mutation is new work');
  assert.notEqual(changed.intents[0].dedupKey, first.intents[0].dedupKey);
  assert.equal(
    dedupKeyFor({ kind: 'lead', mutation: 'Change the ID!' }),
    dedupKeyFor({ kind: 'lead', mutation: 'change  the id' }),
    'mutation identity is case/punctuation-insensitive',
  );

  // Dropped (inapplicable) suppresses forever, including via the ledger.
  const droppedPlan = emptyPlan();
  const [intent] = generateIntents(sources, { plan: droppedPlan }).intents;
  transitionIntent(droppedPlan, intent.id, 'dropped', {
    reason: 'target is out of scope for this program', inapplicable: true,
  });
  assert.equal(generateIntents(sources, { plan: droppedPlan }).intents.length, 0);
  assert.equal(generateIntents(sources, { plan: droppedPlan }).skipped[0].reason, 'dropped-or-refuted');
  assert.ok(droppedPlan.ledger.some((e) => e.intentId === intent.id && e.status === 'dropped'));

  // Refuted result suppresses even though the intent finished as done.
  const refutedPlan = emptyPlan();
  const [r] = generateIntents(sources, { plan: refutedPlan }).intents;
  transitionIntent(refutedPlan, r.id, 'assigned', { assignee: 'worker-1' });
  transitionIntent(refutedPlan, r.id, 'running', {});
  transitionIntent(refutedPlan, r.id, 'review', { result: { outcome: 'refuted', summary: '403 both actors' } });
  transitionIntent(refutedPlan, r.id, 'accepted', { by: 'manager' });
  transitionIntent(refutedPlan, r.id, 'done', {});
  assert.equal(generateIntents(sources, { plan: refutedPlan }).intents.length, 0,
    'refuted work is never replanned');

  // Done with a non-refuted outcome does NOT suppress: source still open
  // means the planner replans (never-stops), with a fresh id.
  const donePlan = emptyPlan();
  const [d] = generateIntents(sources, { plan: donePlan }).intents;
  transitionIntent(donePlan, d.id, 'assigned', { assignee: 'worker-1' });
  transitionIntent(donePlan, d.id, 'running', {});
  transitionIntent(donePlan, d.id, 'review', { result: { outcome: 'inconclusive', summary: 'rate limited' } });
  transitionIntent(donePlan, d.id, 'accepted', { by: 'manager' });
  transitionIntent(donePlan, d.id, 'done', {});
  const replanned = generateIntents(sources, { plan: donePlan });
  assert.equal(replanned.intents.length, 1, 'still-open source replans after done');
  assert.notEqual(replanned.intents[0].id, d.id);
  assert.equal(replanned.intents[0].dedupKey, d.dedupKey);
});

test('lifecycle: happy path, reject/requeue cycle, blocked/deferred, reviews recorded', () => {
  const plan = emptyPlan();
  const [intent] = generateIntents({ boardLeads: [boardLead] }, { plan }).intents;
  transitionIntent(plan, intent.id, 'assigned', { assignee: 'worker-1', leaseUntil: '2026-12-16T12:00:00Z' });
  assert.equal(intent.assignee, 'worker-1');
  transitionIntent(plan, intent.id, 'running', {});
  assert.equal(intent.attempts, 1, 'attempts increments on running');
  transitionIntent(plan, intent.id, 'review', { result: { outcome: 'confirmed', summary: 'B read A profile', evidenceRefs: [{ id: 'ev1' }] } });
  transitionIntent(plan, intent.id, 'rejected', { by: 'manager', reason: 'evidence does not show owner data' });
  assert.equal(plan.reviews.length, 1);
  assert.equal(plan.reviews[0].decision, 'rejected');
  transitionIntent(plan, intent.id, 'requeued', { by: 'planner' });
  transitionIntent(plan, intent.id, 'queued', { by: 'planner' });
  assert.equal(intent.assignee, null, 'requeue releases the assignee/lease');
  assert.equal(intent.leaseUntil, null);
  transitionIntent(plan, intent.id, 'blocked', { reason: 'no test account B provided' });
  assert.equal(intent.deferReason, 'no test account B provided');
  transitionIntent(plan, intent.id, 'deferred', {
    reason: 'governor backoff on this host', deferUntil: '2026-12-16T13:00:00Z',
    at: '2026-12-16T12:00:00Z',
  });
  assert.equal(intent.deferUntil, '2026-12-16T13:00:00.000Z');
  transitionIntent(plan, intent.id, 'queued', {});
  transitionIntent(plan, intent.id, 'assigned', { assignee: 'worker-2' });
  transitionIntent(plan, intent.id, 'running', {});
  assert.equal(intent.attempts, 2);
  transitionIntent(plan, intent.id, 'review', { result: { outcome: 'confirmed', summary: 'blind pair passed' } });
  transitionIntent(plan, intent.id, 'accepted', { by: 'manager' });
  transitionIntent(plan, intent.id, 'done', {});
  assert.equal(intent.status, 'done');
  assert.equal(plan.reviews.length, 2);
  assert.ok(intent.history.length <= PLAN_CAPS.historyPerIntent);
  assert.equal(activeIntents(plan).length, 0);
});

test('lifecycle: illegal transitions and missing requirements throw, changing nothing', () => {
  const plan = emptyPlan();
  const [intent] = generateIntents({ boardLeads: [boardLead] }, { plan }).intents;
  const illegal = [
    ['running', {}], ['review', { result: { outcome: 'x' } }], ['accepted', {}],
    ['rejected', { reason: 'nope nope' }], ['done', {}], ['queued', {}], ['requeued', {}],
  ];
  for (const [to, opts] of illegal) {
    assert.throws(() => transitionIntent(plan, intent.id, to, opts), /Illegal intent transition/, `queued->${to}`);
    assert.equal(intent.status, 'queued', 'failed transition changes nothing');
  }
  assert.throws(() => transitionIntent(plan, intent.id, 'assigned', {}), /assignee is required/);
  assert.throws(() => transitionIntent(plan, intent.id, 'blocked', {}), /concrete reason/);
  assert.throws(() => transitionIntent(plan, intent.id, 'deferred', { reason: 'governor braked this host for a while' }), /deferUntil/);
  assert.throws(() => transitionIntent(plan, intent.id, 'deferred', {
    reason: 'governor braked this host for a while', deferUntil: '2026-12-16T11:00:00Z', at: '2026-12-16T12:00:00Z',
  }), /in the future/);
  assert.throws(() => transitionIntent(plan, intent.id, 'dropped', { reason: 'this work is simply too hard to do' }),
    /attempts exhausted or an inapplicable/, 'work is not dropped for being hard');
  assert.throws(() => transitionIntent(plan, 'intent_missing', 'assigned', { assignee: 'w' }), /not found/i);
  assert.throws(() => transitionIntent(plan, intent.id, 'sideways', {}), /Unknown intent status/);

  transitionIntent(plan, intent.id, 'assigned', { assignee: 'worker-1' });
  assert.throws(() => transitionIntent(plan, intent.id, 'review', { result: { outcome: 'x' } }),
    /Illegal intent transition/, 'assigned cannot skip running');
  transitionIntent(plan, intent.id, 'running', {});
  assert.throws(() => transitionIntent(plan, intent.id, 'review', {}), /result is required/);
  assert.throws(() => transitionIntent(plan, intent.id, 'accepted', {}), /Illegal intent transition/,
    'worker cannot accept its own work');
  transitionIntent(plan, intent.id, 'review', { result: { outcome: 'confirmed', summary: 'proof' } });
  assert.throws(() => transitionIntent(plan, intent.id, 'done', {}), /Illegal intent transition/,
    'review cannot skip the manager');
  assert.throws(() => transitionIntent(plan, intent.id, 'rejected', {}), /concrete reason/);
  transitionIntent(plan, intent.id, 'accepted', { by: 'manager' });
  transitionIntent(plan, intent.id, 'done', {});
  assert.throws(() => transitionIntent(plan, intent.id, 'queued', {}), /terminal/, 'done is terminal');

  // Attempts-exhausted drop basis.
  const plan2 = emptyPlan();
  const [tired] = generateIntents({ boardLeads: [boardLead] }, { plan: plan2 }).intents;
  tired.attempts = tired.maxAttempts;
  transitionIntent(plan2, tired.id, 'dropped', { reason: 'three attempts, governor-blocked every time' });
  assert.equal(tired.status, 'dropped');
  assert.throws(() => transitionIntent(plan2, tired.id, 'queued', { inapplicable: true }), /terminal/);
  for (const status of INTENT_STATUSES) assert.ok(status, 'status list exported');
});

test('completionPredicate: truth table incl. vacuous empty scope', () => {
  const completeState = () => ({
    coverage: { complete: true, total: 84, remaining: 0, assets: ['api.example.com'] },
    frozenEpochs: [{ phase: '1', total: 60, unresolved: 0 }],
    authzOpen: 0, extractedOpen: 0, boardOpen: 0, hypothesesOpen: 0,
    activeIntents: 0, findings: [], lastWiden: { newIntents: 0 },
    lastReplan: { newIntents: 0 }, reportWritten: true,
  });
  const ok = completionPredicate(completeState());
  assert.equal(ok.complete, true, JSON.stringify(ok.blockers));
  assert.deepEqual(ok.blockers, []);

  const cases = [
    [{ coverage: { complete: false, total: 84, remaining: 3 } }, 'coverage-incomplete'],
    // Vacuous: coverage "complete" over an empty denominator never completes,
    // however satisfied everything else is.
    [{ coverage: { complete: true, total: 0, remaining: 0, assets: [] } }, 'vacuous-scope'],
    [{ frozenEpochs: [] }, 'frozen-epochs-missing'],
    [{ frozenEpochs: [{ total: 0, unresolved: 0 }] }, 'frozen-epochs-missing'],
    [{ frozenEpochs: [{ total: 60, unresolved: 2 }] }, 'frozen-epochs-unaccounted'],
    [{ authzOpen: 1 }, 'authz-open'],
    [{ extractedOpen: 1 }, 'extracted-leads-open'],
    [{ boardOpen: 1 }, 'board-leads-open'],
    [{ hypothesesOpen: 1 }, 'hypotheses-open'],
    [{ activeIntents: 1 }, 'active-intents'],
    [{ findings: [{ title: 'c', ...{ status: 'unverified', reproduction: 'steps', evidenceRefs: [{ id: 'ev_1', hash: 'h', tool: 'differential' }], retest: { scopeChecked: true, outcome: 'reproduced', expect: { status: 200 } } } }] }, 'candidates-unresolved'],
    [{ lastWiden: { newIntents: 2 } }, 'widen-replan-new-work'],
    [{ lastReplan: { newIntents: 1 } }, 'widen-replan-new-work'],
    [{ lastWiden: null, lastReplan: null }, 'widen-replan-not-run'],
    [{ reportWritten: false }, 'report-not-written'],
  ];
  for (const [patch, code] of cases) {
    const verdict = completionPredicate({ ...completeState(), ...patch });
    assert.equal(verdict.complete, false, code);
    assert.ok(verdict.blockers.some((b) => b.code === code),
      `${code} in ${JSON.stringify(verdict.blockers.map((b) => b.code))}`);
  }

  // Candidate carried with a CONCRETE blocker resolves; blind-failed
  // never resolves (Cycle 15); legacy-verified is not a candidate.
  for (const finding of [
    { ...{ status: 'unverified', reproduction: 'steps', evidenceRefs: [{ id: 'ev_1', hash: 'h', tool: 'differential' }], retest: { scopeChecked: true, outcome: 'reproduced', expect: { status: 200 } } }, carriedReason: 'blind marker pair needs account B credential from the vault gate' },
    { status: 'verified', reproduction: 'steps', reproduced: true },
  ]) {
    assert.equal(completionPredicate({ ...completeState(), findings: [finding] }).complete, true,
      JSON.stringify(finding));
  }
  const blindFailed = completionPredicate({ ...completeState(), findings: [
    { status: 'unverified', reproduction: 'steps', evidenceRefs: [{ id: 'ev_1', hash: 'h', tool: 'differential' }], retest: { scopeChecked: true, outcome: 'reproduced', expect: { status: 200 } }, blindCheck: { outcome: 'failed' } },
  ] });
  assert.equal(blindFailed.complete, false, 'blind-failed candidate stays unresolved');
  assert.ok(blindFailed.blockers.some((b) => b.code === 'candidates-unresolved'));
  // Board leads as a list: open/assigned/escalated count, closed do not.
  assert.equal(completionPredicate({
    ...completeState(), boardOpen: undefined,
    boardLeads: [{ status: 'assigned' }, { status: 'dropped' }],
  }).checks.boardOpen, 1);
  // Plan-driven active intents + lastReplan.
  const plan = emptyPlan();
  generateIntents({ boardLeads: [boardLead] }, { plan });
  const verdict = completionPredicate({ ...completeState(), activeIntents: undefined, lastReplan: undefined, plan });
  assert.ok(verdict.blockers.some((b) => b.code === 'active-intents'));
  assert.ok(verdict.blockers.some((b) => b.code === 'widen-replan-new-work'));
  // Graph-shaped frozen epochs: reason-less close is unaccounted.
  const graphVerdict = completionPredicate({
    ...completeState(), frozenEpochs: undefined,
    graph: {
      phases: { 1: { phase: '1', denominator: 2, cellKeys: ['a', 'b'] } },
      cells: {
        a: { status: 'tested' },
        b: { status: 'skipped', closeReason: null },
      },
    },
  });
  assert.ok(graphVerdict.blockers.some((b) => b.code === 'frozen-epochs-unaccounted'));
});

test('caps: history/reviews ring-trimmed, terminal pruning keeps dedup tombstones, admission cap', () => {
  const plan = emptyPlan();
  // 1005 terminal intents -> prune to the 1000 cap, oldest first, ledgered.
  for (let i = 0; i < PLAN_CAPS.intents + 5; i += 1) {
    const intent = createIntent({
      kind: 'lead', title: `lead ${i}`, anchors: [`h${i}.example.com`],
      leadRef: { store: 'board', id: `l${i}` }, mutation: `mutate ${i}`,
      status: i < 5 ? 'dropped' : 'done',
    }, { at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() });
    intent.updatedAt = intent.createdAt;
    intent.history = Array.from({ length: 25 }, (_, h) => ({ at: intent.createdAt, from: 'queued', to: 'assigned', by: 't', reason: `${h}` }));
    plan.intents[intent.id] = intent;
  }
  plan.reviews = Array.from({ length: PLAN_CAPS.reviews + 5 }, (_, i) => ({ intentId: `x${i}`, decision: 'accepted' }));
  const pruned = prunePlan(plan);
  assert.equal(pruned.intents, PLAN_CAPS.intents);
  assert.equal(pruned.pruned, 5);
  assert.equal(pruned.reviews, PLAN_CAPS.reviews);
  assert.equal(plan.ledger.length, 5, 'pruned terminal intents tombstoned');
  assert.ok(Object.values(plan.intents).every((i) => i.history.length <= PLAN_CAPS.historyPerIntent));
  // The 5 pruned were the dropped ones: regeneration stays suppressed by
  // the ledger even though the intents themselves are gone.
  const regen = generateIntents({
    proposedIntents: [{
      kind: 'lead', title: 'lead 0', anchors: ['h0.example.com'],
      leadRef: { store: 'board', id: 'l0' }, mutation: 'mutate 0',
    }],
  }, { plan });
  assert.equal(regen.intents.length, 0);
  assert.equal(regen.skipped[0].reason, 'dropped-or-refuted');

  // Admission cap: a plan full of active work admits nothing new and
  // prunes nothing active to make room.
  const full = emptyPlan();
  for (let i = 0; i < PLAN_CAPS.intents; i += 1) {
    const intent = createIntent({
      kind: 'coverage', title: `c${i}`, anchors: [`a${i}.example.com`],
      playbookId: 'xss', mutation: `run xss on a${i}`,
    });
    full.intents[intent.id] = intent;
  }
  const refused = generateIntents({ boardLeads: [boardLead] }, { plan: full });
  assert.equal(refused.intents.length, 0);
  assert.equal(refused.skipped[0].reason, 'cap');
  assert.equal(Object.keys(full.intents).length, PLAN_CAPS.intents);
  assert.equal(planSummary(full).active, PLAN_CAPS.intents);
  assert.equal(ensurePlan({ intents: [] }).version, 1, 'malformed plan normalises');
});

test('graph.plan: additive backfill (version stays 1) and locked persistence', async () => {
  const graph = emptyGraph('c-plan');
  assert.equal(graph.version, 1);
  assert.equal(graph.plan.version, 1);
  assert.deepEqual(graph.plan.intents, {});

  // Legacy graph document without plan/authz backfills on load.
  const chatId = chat();
  const legacy = { version: 1, chatId, assets: {}, nodes: {}, cells: {}, phases: {}, ingestedRounds: [], counters: { toolCalls: 0, tests: 0 } };
  await getStore().writeJsonFile(graphPath(USER, chatId), legacy);
  const loaded = await loadGraph(USER, chatId);
  assert.equal(loaded.plan.version, 1);
  assert.deepEqual(loaded.plan.intents, {});

  // Generation under withHuntGraph's lock persists; reload sees the ledger.
  await withHuntGraph(USER, chatId, (g) => generateIntents({ boardLeads: [boardLead] }, { plan: g.plan, epoch: 1 }));
  const reloaded = await loadGraph(USER, chatId);
  assert.equal(Object.keys(reloaded.plan.intents).length, 1);
  assert.equal(Object.values(reloaded.plan.intents)[0].leadRef.id, 'lead_board1');
  assert.equal(reloaded.version, 1);
});

test('supervisor planner wiring: generates + logs intents, dedups on repeat, board blocks predicate', async () => {
  const chatId = chat();
  const sources = {
    phase: 0,
    frontier: { total: 30, unresolved: 5, next: [frontierCell] },
    boardLeads: [boardLead],
    coverage: { complete: false, total: 42, remaining: 40, assets: ['api.example.com'], candidates: [] },
  };
  const completion = {
    coverage: sources.coverage, frontier: sources.frontier,
    boardOpen: 1, extractedOpen: 0, hypothesesOpen: 0, findings: [], reportWritten: false,
  };
  const first = await shadowPlanIntents(USER, chatId, sources, { epoch: 0, completion });
  assert.equal(first.generated, 2, 'frontier + board lead intents');
  assert.equal(first.summary.active, 2);
  // The future predicate already blocks on the board lead + active intents…
  assert.ok(first.completion.blockers.some((b) => b.code === 'board-leads-open'));
  assert.ok(first.completion.blockers.some((b) => b.code === 'active-intents'));
  const log = await readHuntLog(USER, chatId);
  const shadowLines = log.filter((l) => l.kind === 'plan-shadow');
  assert.equal(shadowLines.length, 1, 'one planner log line');
  assert.equal(shadowLines[0].shadow, false);
  assert.equal(shadowLines[0].supervisor, true);
  assert.equal(shadowLines[0].boardOpenShadowCount, 1);
  assert.ok(shadowLines[0].note.includes('strict predicate'));

  const second = await shadowPlanIntents(USER, chatId, sources, { epoch: 0, completion });
  assert.equal(second.generated, 0, 'dedup: repeat guard reads add nothing');
  assert.equal((await readHuntLog(USER, chatId)).filter((l) => l.kind === 'plan-shadow').length, 1,
    'no log spam on repeat reads');
  const graph = await loadGraph(USER, chatId);
  assert.equal(Object.keys(graph.plan.intents).length, 2, 'ledger persisted in graph.plan');
});

test('supervisor wiring: strict predicate is the live gate — board/plan block completion', () => {
  const agentSource = fs.readFileSync(new URL('../src/services/agent.js', import.meta.url), 'utf8');
  assert.ok(!agentSource.includes('const huntMayComplete'), 'old completion gate removed');
  assert.ok(agentSource.includes('completionPredicate({'), 'supervisor tick evaluates the strict predicate');
  assert.ok(agentSource.includes('supervisorTick'), 'supervisor loop wired in runTurn');
  assert.ok(!agentSource.includes('KEEP_HUNTING_MAX_NUDGES'), 'nudge bound no longer terminates hunts');
});
