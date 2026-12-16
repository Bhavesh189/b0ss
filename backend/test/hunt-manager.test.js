/**
 * Cycle 8 — manager review + structured worker result contract.
 *
 * Pure: verdict taxonomy (untested / wrong-target / no-evidence / shallow /
 * scope-refused / empty / wrong-actor / class-overclaim / waste), evidence
 * binding, earned-vs-claimed class, plan requeue/escalate/drop, semantic
 * reviewer interface (never overrides deterministic failure), advisory
 * no-intent behaviour.
 * Integration (mock LLM only): accept closes intent + board lead, terminal
 * child failure wakes the parent and requeues (no hang), empty worker
 * replies are bounded and honest, checkpoint-every-round + resume delivery,
 * escalate_lead creates a manager intent with assignee/deadline.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.TEST_PORT_BASE = '27434';
const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signup } = t;

const {
  REJECT_CODES, buildWorkerResult, normalizeWorkerResult, reviewResult,
  planManagerAction, escalateLeadIntent, reviewWithOptionalReviewer,
  applySemanticReview, summaryHash,
} = await import('../src/services/huntManager.js');
const { createIntent, emptyPlan } = await import('../src/services/huntPlan.js');
const { Job } = await import('../src/db/models/ops.js');
const { runSubagent, reviewAndApplySubagentResult, mergeSubagentCoverage } =
  await import('../src/services/agent.js');
const { enqueueJob, runWorkerLoop } = await import('../src/services/jobs.js');
const { loadGraph, withHuntGraph } = await import('../src/services/huntGraph.js');
const { postLead, listLeads: listBoardLeads } = await import('../src/services/huntBoard.js');
const { buildTools, runTool } = await import('../src/services/tools.js');
const { addOwnedAsset } = await import('../src/services/scope.js');

const here = path.dirname(fileURLToPath(import.meta.url));

const leadIntent = (over = {}) => createIntent({
  kind: 'lead', title: 'IDOR on profile', hypothesis: 'change the user id and read another profile',
  anchors: ['api.example.com'], leadRef: { store: 'board', id: 'lead_1' },
  mutation: 'change the user id parameter', estTokens: 4000, ...over,
});
const goodResult = (over = {}) => buildWorkerResult({
  title: 'Worker', jobId: 'job_1', summary: 'Changed the user id; server returned 403. Refuted.',
  outcome: 'refuted', closeReason: '403 for another user id while own id returned 200 with profile data',
  coverageActivity: [{ tool: 'http_fetch', host: 'api.example.com' }],
  evidenceRefs: [{ id: 'ev_1', hash: 'hash1', url: 'https://api.example.com/users/2', tool: 'http_fetch' }],
  scopeDecisions: [{ tool: 'http_fetch', target: 'https://api.example.com/users/2', decision: 'allowed', ok: true }],
  tokensUsed: 900, ...over,
});

// ---------------------------------------------------------------------------
// Pure review taxonomy
// ---------------------------------------------------------------------------

test('contract: tested is derived from the delta, claim rides separately, hash + repeat stats', () => {
  const r = normalizeWorkerResult({
    title: 'W', summary: 'did things', tested: true,
    coverageActivity: [{ tool: 'get_playbook', playbookId: 'xss', host: 'api.example.com' }],
    toolLog: [
      { tool: 'http_fetch', target: 'https://api.example.com/a', ok: true },
      { tool: 'http_fetch', target: 'https://api.example.com/a', ok: true, cached: true },
      { tool: 'http_fetch', target: 'https://api.example.com/a', ok: true, cached: true },
    ],
  });
  assert.equal(r.tested, false, 'playbook consult alone is not testing');
  assert.equal(r.summaryHash, summaryHash('did things'));
  assert.equal(r.repeatStats.repeatRatio, 0.667);
  assert.equal(r.repeatStats.cachedCalls, 2);
  assert.equal(r.intentId, null);
});

test('accept: tested on target, bound evidence, closed with reason', () => {
  const review = reviewResult(leadIntent(), { result: goodResult(), chatId: 'chat1' });
  assert.equal(review.verdict, 'accept', JSON.stringify(review.checks));
  assert.deepEqual(review.codes, []);
  assert.equal(review.mergeCoverage.length, 1);
});

test('taxonomy: empty / untested / shallow / wrong-target / wrong-actor', () => {
  const intent = leadIntent();
  let review = reviewResult(intent, { result: goodResult({ summary: '', coverageActivity: [], evidenceRefs: [] }) });
  assert.ok(review.codes.includes('empty'), review.codes.join());
  assert.ok(review.codes.includes('untested'));
  assert.equal(review.verdict, 'reject-requeue');

  review = reviewResult(intent, {
    result: goodResult({
      summary: 'Read the playbook, looks fine.', outcome: 'done',
      coverageActivity: [{ tool: 'get_playbook', playbookId: 'idor-access-control', host: 'api.example.com' }],
      evidenceRefs: [],
    }),
  });
  assert.ok(review.codes.includes('shallow'), review.codes.join());

  review = reviewResult(intent, {
    result: goodResult({ coverageActivity: [{ tool: 'http_fetch', host: 'other.example.net' }] }),
  });
  assert.ok(review.codes.includes('wrong-target'), review.codes.join());

  const authz = createIntent({
    kind: 'authz-cell', title: 'Authz B', anchors: ['api.example.com'], actor: 'B',
    cellKeys: ['authz_1|B'], mutation: 'differential replay as B',
  });
  review = reviewResult(authz, {
    result: goodResult({ actor: 'A' }),
    authzTransitions: [{ actor: 'A', cellKey: 'authz_1|A', state: 'allowed' }],
  });
  assert.ok(review.codes.includes('wrong-actor'), review.codes.join());
  review = reviewResult(authz, {
    result: goodResult({ actor: 'B', cellsAccounted: ['authz_1|B'] }),
    authzTransitions: [{ actor: 'B', cellKey: 'authz_1|B', state: 'denied' }],
    graphTransitions: ['authz_1|B'],
  });
  assert.equal(review.verdict, 'accept', JSON.stringify(review.checks));
});

test('taxonomy: mutation fidelity + claimed cells that never transitioned', () => {
  const intent = leadIntent({ cellKeys: ['host:api.example.com|access-control|unauth'] });
  const review = reviewResult(intent, {
    result: goodResult({ mutation: 'spray passwords at the login form', cellsAccounted: ['host:api.example.com|access-control|unauth'] }),
    graphTransitions: ['host:api.example.com|headers-config|unauth'],
  });
  assert.ok(review.codes.includes('shallow'), review.codes.join());
  assert.ok(review.codes.includes('wrong-target'), review.codes.join());
  assert.deepEqual(review.verifiedCells, []);
});

test('scope: claimed work over a refusal rejects; honest all-refused drops', () => {
  const intent = leadIntent();
  let review = reviewResult(intent, {
    result: goodResult({
      scopeDecisions: [{ tool: 'http_fetch', target: 'https://api.example.com/users/2', decision: 'refused', ok: false }],
    }),
  });
  assert.ok(review.codes.includes('scope-refused'));
  assert.equal(review.verdict, 'reject-requeue');

  review = reviewResult(intent, {
    result: goodResult({
      summary: 'Scope refused api.example.com for this program; did not test it.',
      outcome: 'scope-refused', closeReason: 'target is outside the bound program scope for this hunt',
      coverageActivity: [], evidenceRefs: [],
      scopeDecisions: [{ tool: 'http_fetch', target: 'https://api.example.com/', decision: 'refused', ok: false }],
    }),
  });
  assert.equal(review.verdict, 'drop', JSON.stringify(review.checks));
});

test('evidence binding: missing artefact, hash mismatch, other hunt, unredacted, wrong target', () => {
  const intent = leadIntent();
  const artefact = {
    id: 'ev_1', hash: 'hash1', chatId: 'chat1',
    request: { url: 'https://api.example.com/users/2', headers: { authorization: '[redacted]' } },
  };
  let review = reviewResult(intent, { result: goodResult(), chatId: 'chat1', evidenceArtefacts: [artefact] });
  assert.equal(review.verdict, 'accept', JSON.stringify(review.checks));

  for (const [label, artefacts, result] of [
    ['missing', [], goodResult()],
    ['hash', [{ ...artefact, hash: 'different' }], goodResult()],
    ['other hunt', [{ ...artefact, chatId: 'chat2' }], goodResult()],
    ['unredacted', [{ ...artefact, request: { url: artefact.request.url, headers: { authorization: 'Bearer live-secret' } } }], goodResult()],
    ['no hash on ref', [artefact], goodResult({ evidenceRefs: [{ id: 'ev_1', url: 'https://api.example.com/users/2' }] })],
    ['secret in url', [artefact], goodResult({ evidenceRefs: [{ id: 'ev_1', hash: 'hash1', url: 'https://api.example.com/users/2?token=live-secret' }] })],
  ]) {
    review = reviewResult(intent, { result, chatId: 'chat1', evidenceArtefacts: artefacts });
    assert.ok(review.codes.includes('no-evidence'), `${label}: ${review.codes.join()}`);
    assert.notEqual(review.verdict, 'accept', label);
  }
});

test('class overclaim: claimed class may never exceed earned proof legs', () => {
  const intent = leadIntent();
  // Summary prose claiming confirmed with no proof at all.
  let review = reviewResult(intent, {
    result: goodResult({ summary: 'Confirmed bug, evidence-verified IDOR!', outcome: 'confirmed', evidenceRefs: [] }),
  });
  assert.ok(review.codes.includes('class-overclaim'), review.codes.join());
  assert.ok(review.codes.includes('no-evidence'));

  // Candidate legs earned (evidence + reproduced retest, no blind):
  // claiming candidate is fine, claiming verified is an overclaim.
  const candidate = {
    kind: 'finding', status: 'verified', title: 'IDOR', reproduction: 'change id',
    evidenceRefs: [{ id: 'ev_1', hash: 'hash1', tool: 'http_fetch' }],
    retest: { scopeChecked: true, outcome: 'reproduced', expect: { status: 200 } },
  };
  review = reviewResult(intent, {
    result: goodResult({ summary: 'Evidence-candidate IDOR recorded; blind check still needed.', outcome: 'confirmed', closeReason: 'candidate recorded with captured evidence and reproduced retest' }),
    findings: [candidate],
  });
  assert.equal(review.earnedClass, 'evidence-candidate');
  assert.equal(review.verdict, 'accept', JSON.stringify(review.checks));

  review = reviewResult(intent, {
    result: goodResult({ summary: 'Evidence-verified confirmed bug!', outcome: 'confirmed', closeReason: 'candidate recorded with captured evidence and reproduced retest' }),
    findings: [candidate],
  });
  assert.ok(review.codes.includes('class-overclaim'));
  assert.notEqual(review.verdict, 'accept');

  // Honest negation is not a claim.
  review = reviewResult(intent, {
    result: goodResult({ summary: 'Tested; not confirmed, no confirmed bugs. Refuted.' }),
  });
  assert.equal(review.verdict, 'accept', JSON.stringify(review.checks));
});

test('waste: repeat-heavy overspend with no progress rejects; real progress only warns', () => {
  const intent = leadIntent();
  const repeatLog = Array.from({ length: 6 }, () => ({ tool: 'http_fetch', target: 'https://api.example.com/users/2', ok: true, cached: true }));
  let review = reviewResult(intent, {
    result: goodResult({ tokensUsed: 20000, toolLog: repeatLog, coverageActivity: [{ tool: 'http_fetch', host: 'api.example.com' }] }),
  });
  assert.ok(review.codes.includes('waste'), JSON.stringify(review.checks));

  review = reviewResult(intent, {
    result: goodResult({
      tokensUsed: 20000,
      coverageActivity: [
        { tool: 'http_fetch', host: 'api.example.com' },
        { tool: 'differential_test', host: 'api.example.com' },
        { tool: 'http_probe', host: 'api.example.com' },
      ],
    }),
  });
  assert.equal(review.verdict, 'accept', 'overspend with real progress is a warning, not a trap');
  assert.ok(review.checks.some((c) => c.code === 'waste' && c.severity === 'warn'));
});

test('advisory: no intent never traps; only verified delta merges', () => {
  const result = buildWorkerResult({
    title: 'Chat helper', summary: 'Looked at the notes and summarised them.',
    coverageActivity: [{ tool: 'http_fetch', host: 'api.example.com' }],
    claimedCoverage: [{ tool: 'http_fetch', host: 'evil.example.net' }],
  });
  const review = reviewResult(null, { result });
  assert.equal(review.verdict, 'accept');
  assert.equal(review.advisory, true);
  assert.deepEqual(review.mergeCoverage, [{ tool: 'http_fetch', host: 'api.example.com' }]);
  assert.deepEqual(
    mergeSubagentCoverage([], result),
    [{ tool: 'http_fetch', host: 'api.example.com' }],
    'claimed coverage beyond the verified delta never merges',
  );
  // Tool log corroboration: delta entries with no settled ok call drop out.
  const forged = buildWorkerResult({
    title: 'W', summary: 'tested everything',
    coverageActivity: [{ tool: 'http_fetch', host: 'api.example.com' }],
    toolLog: [{ tool: 'web_search', target: 'https://api.example.com', ok: true }],
  });
  assert.deepEqual(mergeSubagentCoverage([], forged), []);
});

test('plan action: reject requeues with sharper brief, second reject escalates, duplicate is idempotent', () => {
  const plan = emptyPlan();
  const intent = leadIntent();
  plan.intents[intent.id] = intent;
  const bad = goodResult({ jobId: 'job_bad1', summary: 'looked around, nothing', outcome: 'done', coverageActivity: [], evidenceRefs: [] });
  let review = reviewResult(intent, { result: bad });
  assert.equal(review.verdict, 'reject-requeue');
  let action = planManagerAction(plan, intent.id, review, { result: bad });
  assert.equal(action.applied, true);
  assert.equal(intent.status, 'queued');
  assert.equal(intent.rejectCount, 1);
  assert.match(intent.briefDelta, /Manager rejected/);
  assert.match(intent.briefDelta, /api\.example\.com/);

  // Same delivery again: no double reject.
  action = planManagerAction(plan, intent.id, review, { result: bad });
  assert.equal(action.applied, false);
  assert.equal(intent.rejectCount, 1);

  const bad2 = goodResult({ jobId: 'job_bad2', summary: 'still nothing', outcome: 'done', coverageActivity: [], evidenceRefs: [] });
  review = reviewResult(intent, { result: bad2 });
  assert.equal(review.verdict, 'escalate', 'second reject escalates instead of looping the same brief');
  action = planManagerAction(plan, intent.id, review, { result: bad2 });
  assert.equal(action.applied, true);
  // Cycle 16: escalation REPLACES the original — never both queued.
  assert.equal(intent.status, 'dropped');
  assert.equal(intent.dropKind, 'superseded');
  assert.equal(intent.supersededBy, action.escalationIntent.id);
  assert.ok(action.escalationIntent, 'escalation intent queued for the supervisor');
  assert.equal(action.escalationIntent.status, 'queued');
  assert.equal(action.escalationIntent.parentIntentId, intent.id);
  assert.ok(action.escalationIntent.estTokens > intent.estTokens, 'larger slice');
});

test('plan action: accept closes done; drop records basis; escalateLeadIntent dedups with assignee/deadline', () => {
  const plan = emptyPlan();
  const intent = leadIntent();
  plan.intents[intent.id] = intent;
  const review = reviewResult(intent, { result: goodResult() });
  planManagerAction(plan, intent.id, review, { result: goodResult() });
  assert.equal(intent.status, 'done');
  assert.ok(plan.reviews.some((r) => r.intentId === intent.id && r.verdict === 'accept'));

  const lead = { id: 'lead_9', title: 'SSRF?', hypothesis: 'change the url param', target: 'https://api.example.com/fetch', playbookId: 'ssrf', family: 'ssrf-redirect' };
  const first = escalateLeadIntent(plan, lead, { assignee: 'api', deadline: '2026-12-20T00:00:00.000Z' });
  assert.equal(first.created, true);
  assert.equal(first.intent.status, 'queued', 'dispatch is the supervisor cycle; queued here');
  assert.equal(first.intent.assignee, 'api');
  assert.equal(first.intent.deadline, '2026-12-20T00:00:00.000Z');
  const second = escalateLeadIntent(plan, lead, { assignee: 'parent', deadline: '2026-12-21T00:00:00.000Z' });
  assert.equal(second.created, false);
  assert.equal(second.intent.id, first.intent.id);
  assert.equal(second.intent.assignee, 'parent');
});

test('semantic reviewer: interface only, escalation/sample, never overrides deterministic failure', async () => {
  const intent = leadIntent();
  let calls = 0;
  const reviewer = async () => { calls += 1; return { addressesIntent: true, concerns: [], confidence: 0.9 }; };
  // Accept without sample: reviewer not consulted.
  let review = await reviewWithOptionalReviewer(intent, { result: goodResult() }, { reviewer });
  assert.equal(review.verdict, 'accept');
  assert.equal(calls, 0);
  // Deterministic reject: reviewer never consulted (no spend, no
  // override) even when sampled — Cycle 16 sampled-accept-only rule.
  const bad = goodResult({ summary: 'confirmed bug evidence-verified', outcome: 'confirmed', evidenceRefs: [] });
  review = await reviewWithOptionalReviewer(intent, { result: bad }, { reviewer, sample: true });
  assert.equal(calls, 0);
  assert.notEqual(review.verdict, 'accept');
  assert.ok(review.codes.includes('class-overclaim'));
  // Sampled accept + semantic flag: downgrades to escalate only.
  const flagging = async () => ({ addressesIntent: false, concerns: ['summary is about headers, not the id mutation'], confidence: 0.8 });
  review = await reviewWithOptionalReviewer(intent, { result: goodResult() }, { reviewer: flagging, sample: true });
  assert.equal(review.verdict, 'escalate');
  // No reviewer configured (default): deterministic only, no live call.
  review = await reviewWithOptionalReviewer(intent, { result: goodResult() });
  assert.equal(review.verdict, 'accept');
  assert.equal(applySemanticReview(review, null).verdict, 'accept');
});

test('architecture: manager is deterministic, absorb reviews before merge, brakes untouched by review', () => {
  const manager = fs.readFileSync(path.join(here, '../src/services/huntManager.js'), 'utf8');
  assert.ok(!/chatCompletions|from '\.\/llm\.js'/.test(manager), 'no live AI in the manager');
  for (const code of REJECT_CODES) assert.ok(manager.includes(`'${code}'`), `taxonomy code ${code}`);
  const agent = fs.readFileSync(path.join(here, '../src/services/agent.js'), 'utf8');
  const absorbAt = agent.indexOf('const absorbSubagentResults');
  const reviewAt = agent.indexOf('reviewAndApplySubagentResult(userId, chatId, raw)', absorbAt);
  const mergeAt = agent.indexOf('mergeSubagentCoverage(coverageActivity', absorbAt);
  assert.ok(reviewAt > absorbAt && mergeAt > reviewAt, 'review before merge in absorb');
  // Cycle 18: absorb hands title+summary to the framing helper, and the
  // helper frames BOTH inside one provenance-tagged untrusted frame —
  // stronger than the old inline frameUntrusted(result.summary) check.
  assert.ok(
    agent.includes('subagentResultMessage(result.title, result.summary)'),
    'absorb passes title+summary through the framing helper',
  );
  assert.ok(
    agent.includes("frameUntrusted(`Title: ${String(title ?? '')}\\n${String(summary ?? '')}`, { source: 'subagent-summary'"),
    'summary (and title) framed untrusted with subagent-summary provenance',
  );
  const jobs = fs.readFileSync(path.join(here, '../src/services/jobs.js'), 'utf8');
  assert.ok(jobs.includes('deliverSubagentFailure'), 'terminal child failure wakes parent');
  const tools = fs.readFileSync(path.join(here, '../src/services/tools.js'), 'utf8');
  assert.ok(tools.includes('escalateLeadIntent'), 'escalate_lead creates a manager intent');
});

// ---------------------------------------------------------------------------
// Integration (mock LLM, worker driven by hand)
// ---------------------------------------------------------------------------

let hunter;
let chatId;
const newChat = async () => (await request.post('/v1/chats').set(auth(hunter.token)).send({})).body.id;
async function waitFor(fn, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 120));
  }
}
async function seedIntent(chat, intent) {
  await withHuntGraph(hunter.user.id, chat, (graph) => { graph.plan.intents[intent.id] = intent; });
  return intent;
}

test('setup: hunter + owned asset', async () => {
  hunter = await signup('Manager Hunter');
  chatId = await newChat();
  await addOwnedAsset(hunter.user.id, { identifier: '127.0.0.1' });
});

test('integration: accepted worker result closes intent done and board lead refuted', async () => {
  const chat = await newChat();
  const lead = await postLead(hunter.user.id, {
    chatId: chat, playbookId: 'idor-access-control', title: 'IDOR on profile',
    hypothesis: 'change the user id and read another profile', target: 'https://api.example.com/users/2',
    specialist: 'api', family: 'api', severityGuess: 'high',
  });
  const intent = await seedIntent(chat, leadIntent({ leadRef: { store: 'board', id: lead.id } }));
  const { captureHttpEvidence } = await import('../src/services/evidence.js');
  const ref = await captureHttpEvidence(hunter.user.id, chat, {
    request: { method: 'GET', url: 'https://api.example.com/users/2', headers: { Authorization: 'Bearer live-secret' } },
    response: { status: 403, headers: {}, body: 'forbidden' },
    tool: 'http_fetch',
  });
  const { review } = await reviewAndApplySubagentResult(hunter.user.id, chat, {
    ...goodResult({ jobId: 'job_accept1', evidenceRefs: [ref] }), intentId: intent.id,
  });
  assert.equal(review.verdict, 'accept', JSON.stringify(review.checks));
  const graph = await loadGraph(hunter.user.id, chat);
  assert.equal(graph.plan.intents[intent.id].status, 'done');
  const leads = await listBoardLeads(hunter.user.id, chat);
  assert.equal(leads.find((l) => l.id === lead.id).status, 'refuted');
});

test('integration: terminal child failure wakes parent, manager requeues intent (no hang)', async () => {
  const chat = await newChat();
  const intent = await seedIntent(chat, leadIntent());
  const parent = await enqueueJob(hunter.user.id, {
    kind: 'turn', chatId: chat, title: 'Parent hunt',
    payload: { chatId: chat }, runAfter: new Date(Date.now() + 3600_000),
  });
  const child = await enqueueJob(hunter.user.id, {
    kind: 'subagent', chatId: chat, title: 'IDOR worker', parentJobId: parent._id, depth: 1,
    payload: { brief: 'change the user id', chatId: chat, intentId: intent.id },
  });
  await Job.updateOne({ _id: parent._id }, { $set: { status: 'waiting', waitingFor: { subagents: [child._id] } } });

  // The real worker loop, with a handler that dies terminally.
  const worker = runWorkerLoop(
    { subagent: async () => { throw Object.assign(new Error('worker exploded'), { noRetry: true }); } },
    { pollMs: 50, concurrency: 1 },
  );
  try {
    const woken = await waitFor(async () => {
      const p = await Job.findById(parent._id).lean();
      return p?.status === 'queued' && p.payload?.subagentResults?.length ? p : null;
    }, 'parent woken by terminal child failure');
    assert.equal(woken.waitingFor, null, 'waitingFor cleared — no hang');
    const delivered = woken.payload.subagentResults[0];
    assert.equal(delivered.failed, true);
    assert.equal(delivered.intentId, intent.id);
    assert.match(delivered.summary, /failed terminally/);
    const deadChild = await Job.findById(child._id).lean();
    assert.equal(deadChild.status, 'failed');

    // Absorb-side manager review of the synthetic failure requeues the intent.
    const { review } = await reviewAndApplySubagentResult(hunter.user.id, chat, delivered);
    assert.equal(review.verdict, 'reject-requeue', JSON.stringify(review.checks));
    const graph = await loadGraph(hunter.user.id, chat);
    assert.equal(graph.plan.intents[intent.id].status, 'queued');
    assert.equal(graph.plan.intents[intent.id].rejectCount, 1);
    assert.match(graph.plan.intents[intent.id].briefDelta, /Manager rejected/);
  } finally {
    worker.stop();
  }
});

test('integration: empty worker replies are bounded, honest, checkpointed — never summary=""', async () => {
  const chat = await newChat();
  const parent = await enqueueJob(hunter.user.id, {
    kind: 'turn', chatId: chat, title: 'Parent', payload: { chatId: chat },
    runAfter: new Date(Date.now() + 3600_000),
  });
  const child = await enqueueJob(hunter.user.id, {
    kind: 'subagent', chatId: chat, title: 'Empty worker', parentJobId: parent._id, depth: 1,
    payload: { brief: 'worker empty reply test: check the target and report', chatId: chat },
    runAfter: new Date(Date.now() + 3600_000),
  });
  await Job.updateOne({ _id: parent._id }, { $set: { status: 'waiting', waitingFor: { subagents: [child._id] } } });
  const out = await runSubagent(await Job.findById(child._id));
  assert.ok(out.summary.trim().length > 0, 'summary is explicit, not empty');
  assert.match(out.summary, /empty replies/);
  const p = await Job.findById(parent._id).lean();
  assert.equal(p.status, 'queued', 'parent woken');
  const delivered = p.payload.subagentResults[0];
  assert.equal(delivered.outcome, 'failed');
  assert.equal(delivered.tested, false);
  assert.ok(delivered.summaryHash);
  const freshChild = await Job.findById(child._id).lean();
  assert.equal(freshChild.payload.checkpoint.emptyReplies, 2, 'bounded at 2 fresh generations');
  assert.equal(freshChild.payload.checkpoint.finished, true);
});

test('integration: checkpoint every round; resume delivers recorded summary once, no duplicate', async () => {
  const chat = await newChat();
  const parent = await enqueueJob(hunter.user.id, {
    kind: 'turn', chatId: chat, title: 'Parent', payload: { chatId: chat },
    runAfter: new Date(Date.now() + 3600_000),
  });
  const child = await enqueueJob(hunter.user.id, {
    kind: 'subagent', chatId: chat, title: 'Notes helper', parentJobId: parent._id, depth: 1,
    payload: { brief: 'summarise the hunt notes for the parent', chatId: chat },
    runAfter: new Date(Date.now() + 3600_000),
  });
  await Job.updateOne({ _id: parent._id }, { $set: { status: 'waiting', waitingFor: { subagents: [child._id] } } });
  const out = await runSubagent(await Job.findById(child._id));
  assert.ok(out.summary.trim());
  let freshChild = await Job.findById(child._id).lean();
  assert.equal(freshChild.payload.checkpoint.finished, true, 'final round checkpointed');
  assert.ok(freshChild.payload.checkpoint.messages.length >= 2);
  assert.ok(Array.isArray(freshChild.payload.checkpoint.toolLog));
  let p = await Job.findById(parent._id).lean();
  assert.equal(p.payload.subagentResults.length, 1);
  assert.equal(p.payload.subagentResults[0].summaryHash, summaryHash(out.summary));

  // Resume after a crash post-delivery: recorded summary, no second result.
  const again = await runSubagent(await Job.findById(child._id));
  assert.equal(again.summary, out.summary);
  p = await Job.findById(parent._id).lean();
  assert.equal(p.payload.subagentResults.length, 1, 'delivery claimed once');
  freshChild = await Job.findById(child._id).lean();
  assert.equal(freshChild.payload.resultDelivered, true);
});

test('integration: escalate_lead tool creates manager intent with assignee + deadline, deduped', async () => {
  const chat = await newChat();
  const lead = await postLead(hunter.user.id, {
    chatId: chat, playbookId: 'ssrf-redirect', title: 'SSRF via fetch param',
    hypothesis: 'change the url param to an internal address', target: 'https://api.example.com/fetch',
    specialist: 'api', family: 'api', severityGuess: 'high',
  });
  const ctx = { userId: hunter.user.id, chatId: chat, job: null };
  const call = (args) => runTool(ctx, buildTools(ctx), {
    id: `tc_${Math.random().toString(36).slice(2)}`, name: 'escalate_lead', arguments: JSON.stringify(args),
  });
  const res = await call({ leadId: lead.id, assignee: 'api', deadlineHours: 12 });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.lead.status, 'escalated');
  assert.ok(res.intent?.id, 'manager intent created, not just a label');
  assert.equal(res.intent.assignee, 'api');
  assert.ok(res.intent.deadline);
  assert.equal(res.intent.status, 'queued');
  const graph = await loadGraph(hunter.user.id, chat);
  assert.equal(graph.plan.intents[res.intent.id].leadRef.id, lead.id);
  const again = await call({ leadId: lead.id, assignee: 'parent' });
  assert.equal(again.intent.id, res.intent.id, 're-escalation updates, never duplicates');
  assert.equal(again.intent.assignee, 'parent');
});

test('teardown', async () => {
  await t.teardown();
});
