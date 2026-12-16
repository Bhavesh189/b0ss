/**
 * Cycle 16 Fix D — manager/pool/supervisor integrity (mock LLM only).
 * Manager: exact-host + family relevance (recon never counts as
 * testing), cell delta vs assignment baseline, escalation replaces.
 * Pool: atomic spawn caps under parallel spawn, pre-call slice bound,
 * tool-call budget, structured resource need, job-doc heartbeat sync.
 * Envelope/control: cumulative spentByRole reservations, pause drains
 * workers, resume enforces budget cap exactly once, stop wins races.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

process.env.TEST_PORT_BASE = '28434';
process.env.AI_CONTEXT_TOKENS = '1000000';
const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signup } = t;

const { buildWorkerResult, reviewResult, cellBaselineFromCells, cellsAccountedDelta } =
  await import('../src/services/huntManager.js');
const { createIntent, emptyPlan, intentSuppressesRegeneration } =
  await import('../src/services/huntPlan.js');
const { budgetEnvelope } = await import('../src/services/huntSupervisor.js');
const { resourceNeedForIntent, toolBudgetForLane, decideRetire, syncWorkerHeartbeats, registerWorker } =
  await import('../src/services/huntPool.js');
const { spawnSubagent, runSubagent } = await import('../src/services/agent.js');
const { pauseHunt, resumeHunt, stopHunt, updateHuntOptions } =
  await import('../src/services/huntControl.js');
const { runMetered } = await import('../src/services/metering.js');
const { Job } = await import('../src/db/models/ops.js');
const { User } = await import('../src/db/models/account.js');
const { loadGraph, withHuntGraph } = await import('../src/services/huntGraph.js');
const { ensureSupervisor } = await import('../src/services/huntSupervisor.js');

const newChat = async (token) => (await request.post('/v1/chats').set(auth(token)).send({})).body.id;
let hunter;

const leadIntent = (over = {}) => createIntent({
  kind: 'lead', title: 'IDOR on profile', hypothesis: 'change the user id',
  anchors: ['api.example.com'], leadRef: { store: 'board', id: 'lead_c16' },
  mutation: 'change the user id parameter', family: 'access-control',
  estTokens: 12000, ...over,
});
const goodResult = (over = {}) => buildWorkerResult({
  title: 'Worker', jobId: 'job_c16', summary: 'Changed the user id; 403. Refuted.',
  outcome: 'refuted', closeReason: '403 for another user id while own id returned 200',
  coverageActivity: [{ tool: 'http_fetch', host: 'api.example.com', path: '/users/2', paramNames: ['id'] }],
  evidenceRefs: [{ id: 'ev_1', hash: 'h1', url: 'https://api.example.com/users/2', tool: 'http_fetch' }],
  tokensUsed: 900, ...over,
});

// ---- manager: exact host + family relevance -------------------------------

test('manager: parent/subdomain/recon activity never closes an exact-host intent', () => {
  const intent = leadIntent();
  for (const act of [
    { tool: 'dns_lookup', host: 'example.com' },
    { tool: 'tls_check', host: 'api.example.com' },
    { tool: 'port_scan', host: 'api.example.com' },
    { tool: 'subdomain_enum', host: 'example.com' },
    { tool: 'http_fetch', host: 'example.com', path: '/users/2', paramNames: ['id'] },
    { tool: 'http_fetch', host: 'sub.api.example.com', path: '/users/2', paramNames: ['id'] },
  ]) {
    const review = reviewResult(intent, { result: goodResult({ coverageActivity: [act] }) });
    assert.notEqual(review.verdict, 'accept', `${act.tool}@${act.host} must not accept`);
    assert.equal(review.mergeCoverage.length, 0, `${act.tool}@${act.host} merges nothing`);
  }
  const ok = reviewResult(intent, { result: goodResult() });
  assert.equal(ok.verdict, 'accept', 'exact-host family-relevant testing accepts');
});

test('manager: family relevance — bare fetch is not injection testing, input mutation is', () => {
  const intent = leadIntent({ family: 'injection', playbookId: null });
  const bare = reviewResult(intent, {
    result: goodResult({ coverageActivity: [{ tool: 'http_fetch', host: 'api.example.com', path: '/' }] }),
  });
  assert.notEqual(bare.verdict, 'accept');
  assert.ok(bare.codes.includes('shallow'), bare.codes.join());
  const mutated = reviewResult(intent, {
    result: goodResult({
      coverageActivity: [{ tool: 'http_fetch', host: 'api.example.com', path: '/search', paramNames: ['q'] }],
    }),
  });
  assert.equal(mutated.verdict, 'accept');
  // Observation family: baseline fetch is real testing.
  const headers = leadIntent({ family: 'headers-config', playbookId: null });
  const obs = reviewResult(headers, {
    result: goodResult({ coverageActivity: [{ tool: 'http_fetch', host: 'api.example.com', path: '/' }] }),
  });
  assert.equal(obs.verdict, 'accept');
});

test('manager: cell credit is the assignment delta, never whole-graph state', () => {
  const cells = { c1: { status: 'tested', testCount: 2, closedAt: '2026-12-16T00:00:00.000Z' } };
  const baseline = cellBaselineFromCells(cells, ['c1']);
  assert.deepEqual(cellsAccountedDelta(cells, baseline, ['c1']), [],
    'cell accounted before assignment earns no credit');
  const after = { c1: { status: 'tested', testCount: 3, closedAt: '2026-12-16T01:00:00.000Z' } };
  assert.deepEqual(cellsAccountedDelta(after, baseline, ['c1']), ['c1'], 'retest is delta');
  const fresh = cellBaselineFromCells({ c1: { status: 'open', testCount: 0 } }, ['c1']);
  assert.deepEqual(cellsAccountedDelta(after, fresh, ['c1']), ['c1'], 'newly tested is delta');
});

test('plan: superseded original suppresses regeneration only while escalation is active', () => {
  const plan = emptyPlan();
  const original = leadIntent();
  const escalation = leadIntent({ id: 'intent_esc_c16' });
  plan.intents[original.id] = { ...original, status: 'dropped', dropKind: 'superseded', supersededBy: escalation.id };
  plan.intents[escalation.id] = { ...escalation, status: 'queued' };
  assert.equal(intentSuppressesRegeneration(plan.intents[original.id], plan), true);
  plan.intents[escalation.id].status = 'done';
  assert.equal(intentSuppressesRegeneration(plan.intents[original.id], plan), false,
    'terminal escalation lifts suppression — source work is not stranded');
});

// ---- envelope: cumulative reservations ------------------------------------

test('envelope: cumulative role spend + in-flight reservations, cap total never resets', () => {
  const env = budgetEnvelope({
    remainingTokens: 40000, budgetCapTokens: 100000,
    spentByRole: { planner: 5000, manager: 5000, workers: 40000, verify: 10000 },
    inFlightReserved: 12000,
  });
  assert.equal(env.total, 100000);
  assert.equal(env.spentTotal, 60000);
  assert.equal(env.reservations.planner, 0, 'planner share spent');
  assert.equal(env.reservations.manager, 0, 'manager share spent');
  assert.equal(env.reservations.verify, 0, 'verify share spent');
  assert.equal(env.reservations.workers, 28000, '80k share - 40k spent - 12k in-flight reserved');
  const low = budgetEnvelope({ remainingTokens: 5000, budgetCapTokens: 100000, spentByRole: { workers: 95000 } });
  assert.equal(low.low, true, 'below one minimum slice is low');
  const fresh = budgetEnvelope({ remainingTokens: 100000 });
  assert.equal(fresh.reservations.workers, 80000, 'no spend: classic 80% reservation');
});

// ---- pool policy -----------------------------------------------------------

test('pool: structured resource need ignores free text; tool budgets; retire reasons', () => {
  assert.deepEqual(
    resourceNeedForIntent({ kind: 'lead', family: 'injection', title: 'browser heavy port scan subdomain', mutation: 'run browser + nmap' }),
    { heavy: false, browser: false },
    'title/mutation text never reserves heavy/browser',
  );
  assert.equal(resourceNeedForIntent({ kind: 'recon-widen' }).heavy, true);
  assert.equal(resourceNeedForIntent({ kind: 'lead', family: 'xss' }).browser, true);
  assert.deepEqual(
    [toolBudgetForLane('recon'), toolBudgetForLane('test'), toolBudgetForLane('verify')],
    [16, 24, 32],
  );
  const paused = decideRetire({
    worker: { jobId: 'j1', intentId: 'i1', generation: 1, tokenSlice: 12000 },
    result: { outcome: 'paused', pausedByUser: true, summary: 'drained' },
    review: { verdict: 'reject-requeue' },
  });
  assert.equal(paused.reason, 'paused');
  assert.equal(paused.requeue.freshGeneration, true);
  const toolBudget = decideRetire({
    worker: { jobId: 'j2', intentId: 'i2', generation: 1, tokenSlice: 12000 },
    result: { outcome: 'partial', toolBudgetExhausted: true, summary: 'tool budget' },
    review: { verdict: 'reject-requeue' },
  });
  assert.equal(toolBudget.reason, 'tool-budget');
});

test('pool: heartbeat sync folds job-doc heartbeat into registry', () => {
  const plan = emptyPlan();
  registerWorker(plan, {
    intentId: 'i-hb', family: 'general', lane: 'test', generation: 1,
    stepBudget: 12, toolBudget: 24, tokenSlice: 12000, spawnReason: 'test',
  }, { jobId: 'job-hb' });
  const synced = syncWorkerHeartbeats(plan, [{
    jobId: 'job-hb',
    heartbeat: { at: new Date(Date.now() + 60000).toISOString(), status: 'running', tokensUsed: 777, stepsUsed: 2, toolCalls: 3, cacheHosts: ['api.example.com'] },
  }]);
  assert.equal(synced.synced, 1);
  assert.equal(plan.workers['job-hb'].tokensUsed, 777);
  assert.equal(plan.workers['job-hb'].toolCalls, 3);
});

// ---- integration -----------------------------------------------------------

test('setup: hunter with balance', async () => {
  hunter = await signup('Cycle16 Hunter');
  await User.updateOne({ _id: hunter.user.id }, { $set: { credits: 100000000 } });
});

test('concurrent cap: parallel spawns admit exactly the cap, slots release on cancel', async () => {
  const chatId = await newChat(hunter.token);
  const parent = await Job.create({
    userId: hunter.user.id, kind: 'turn', chatId, title: 'Cap parent',
    payload: { chatId, nonStop: true }, status: 'waiting',
    waitingFor: { subagents: [] }, runAfter: new Date(Date.now() + 3600_000),
  });
  const attempts = await Promise.allSettled(Array.from({ length: 6 }, (_, n) => spawnSubagent(
    hunter.user.id,
    { chatId, parentJobId: parent._id, title: `Cap probe ${n}`, brief: 'cap probe', depth: 1 },
    {},
  )));
  const admitted = attempts.filter((a) => a.status === 'fulfilled');
  const refused = attempts.filter((a) => a.status === 'rejected');
  assert.equal(admitted.length, 2, 'generic per-parent cap 2 under parallel spawn');
  assert.equal(refused.length, 4);
  assert.ok(refused.every((a) => a.reason?.code === 'rate_limited'));
  // Cancel admitted jobs: slots release, a new spawn proceeds.
  for (const a of admitted) {
    await Job.updateOne({ _id: a.value._id }, { $set: { status: 'cancelled', finishedAt: new Date() } });
  }
  const again = await spawnSubagent(hunter.user.id,
    { chatId, parentJobId: parent._id, title: 'Cap probe again', brief: 'cap probe', depth: 1 }, {});
  assert.ok(again._id, 'slot self-heals after terminal jobs');
  await Job.deleteMany({ chatId });
});

test('pause worker: flagged worker drains before any LLM/tool spend', async () => {
  const chatId = await newChat(hunter.token);
  const parent = await Job.create({
    userId: hunter.user.id, kind: 'turn', chatId, title: 'Pause parent',
    payload: { chatId, nonStop: true }, status: 'waiting',
    waitingFor: { subagents: [] }, runAfter: new Date(Date.now() + 3600_000),
  });
  const child = await spawnSubagent(hunter.user.id, {
    chatId, parentJobId: parent._id, title: 'Supervisor: lead',
    brief: 'SUPERVISOR_INTENT intentId=intent-pause kind=lead playbook=- asset=http://127.0.0.1/target-page actor=unauth family=general cell=-\nTest the lead.',
    depth: 1, intentId: 'intent-pause',
  }, {
    pool: {
      intentId: 'intent-pause', family: 'general', host: '127.0.0.1', actor: 'unauth',
      lane: 'test', generation: 1, stepBudget: 12, toolBudget: 24, tokenSlice: 12000,
      resource: { heavy: false, browser: false }, spawnReason: 'pause test',
      leaseUntil: new Date(Date.now() + 600_000).toISOString(), freshContext: true,
    },
  });
  const paused = await pauseHunt(hunter.user.id, chatId);
  assert.equal(paused.paused, true);
  assert.ok(paused.workersFlagged >= 1, 'in-flight worker flagged for drain');
  const freshChild = await Job.findById(child._id);
  const out = await runMetered(
    { userId: hunter.user.id, chatId, jobId: String(child._id), kind: 'subagent' },
    () => runSubagent(freshChild),
  );
  assert.equal(out.result.pausedByUser, true);
  assert.equal(out.result.outcome, 'paused');
  assert.equal(out.result.tokensUsed, 0, 'no spend after pause');
  await Job.deleteMany({ chatId });
});

test('tool budget: one step cannot execute unbounded tool calls', async () => {
  const chatId = await newChat(hunter.token);
  const parent = await Job.create({
    userId: hunter.user.id, kind: 'turn', chatId, title: 'Tool budget parent',
    payload: { chatId, nonStop: true }, status: 'waiting',
    waitingFor: { subagents: [] }, runAfter: new Date(Date.now() + 3600_000),
  });
  const child = await spawnSubagent(hunter.user.id, {
    chatId, parentJobId: parent._id, title: 'Supervisor: lead',
    brief: 'SUPERVISOR_INTENT intentId=intent-tools kind=lead playbook=- asset=http://127.0.0.1/target-page actor=unauth family=general cell=-\nTest the lead.',
    depth: 1, intentId: 'intent-tools',
  }, {
    pool: {
      intentId: 'intent-tools', family: 'general', host: '127.0.0.1', actor: 'unauth',
      lane: 'test', generation: 1, stepBudget: 12, toolBudget: 1, tokenSlice: 32000,
      resource: { heavy: false, browser: false }, spawnReason: 'tool budget test',
      leaseUntil: new Date(Date.now() + 600_000).toISOString(), freshContext: true,
    },
  });
  const freshChild = await Job.findById(child._id);
  const out = await runMetered(
    { userId: hunter.user.id, chatId, jobId: String(child._id), kind: 'subagent' },
    () => runSubagent(freshChild),
  );
  assert.equal(out.result.toolBudgetExhausted, true);
  assert.ok(out.result.toolLog.length <= 1, `executed ${out.result.toolLog.length} tool calls within budget 1`);
  await Job.deleteMany({ chatId });
});

test('resume cap: exhausted budget cap refuses resume; raised cap resumes exactly once', async () => {
  const chatId = await newChat(hunter.token);
  const pausedJob = await Job.create({
    userId: hunter.user.id, kind: 'turn', chatId, title: 'Cap hunt',
    payload: {
      chatId, nonStop: true, pausedByUser: { at: new Date().toISOString() },
      huntOptions: { budgetCapTokens: 13000 },
      checkpoint: { supervisor: { controlState: 'paused-by-user' } },
    },
    status: 'paused',
  });
  await withHuntGraph(hunter.user.id, chatId, (graph) => {
    const sup = ensureSupervisor(graph.plan);
    sup.control = { state: 'paused-by-user', at: new Date().toISOString(), by: 'user' };
    sup.options = { budgetCapTokens: 13000 };
    return true;
  });
  // Cumulative spend 5000 + one minimum slice 12000 > cap 13000.
  const { UsageEvent } = await import('../src/db/models/billing.js');
  await UsageEvent.create({
    userId: hunter.user.id, chatId, jobId: String(pausedJob._id),
    kind: 'turn', role: 'workers', tokens: 5000, costUsd: 0.01, calls: 1,
  }).catch(() => null);
  const refused = await resumeHunt(hunter.user.id, chatId);
  assert.equal(refused.resumed, false);
  assert.equal(refused.reason, 'budget-cap');
  const still = await Job.findById(pausedJob._id).lean();
  assert.equal(still.status, 'paused', 'pause state preserved, no resume loop');
  await updateHuntOptions(hunter.user.id, chatId, { budgetCapTokens: 100000 });
  const resumed = await resumeHunt(hunter.user.id, chatId);
  assert.equal(resumed.resumed, true);
  const again = await resumeHunt(hunter.user.id, chatId);
  assert.equal(again.resumed, false, 'double resume changes nothing');
  await Job.deleteMany({ chatId });
});

test('stop wins: resume/pause/spawn after stop change nothing; double stop idempotent', async () => {
  const chatId = await newChat(hunter.token);
  const parent = await Job.create({
    userId: hunter.user.id, kind: 'turn', chatId, title: 'Stop parent',
    payload: { chatId, nonStop: true }, status: 'waiting',
    waitingFor: { subagents: [] }, runAfter: new Date(Date.now() + 3600_000),
  });
  const stopped = await stopHunt(hunter.user.id, chatId);
  assert.equal(stopped.outcome, 'stopped');
  const resumed = await resumeHunt(hunter.user.id, chatId);
  assert.equal(resumed.resumed, false);
  assert.equal(resumed.reason, 'stopped');
  const paused = await pauseHunt(hunter.user.id, chatId);
  assert.equal(paused.paused, false);
  assert.equal(paused.reason, 'stopped');
  const stoppedAgain = await stopHunt(hunter.user.id, chatId);
  assert.equal(stoppedAgain.outcome, 'stopped');
  await assert.rejects(
    () => spawnSubagent(hunter.user.id, {
      chatId, parentJobId: parent._id, title: 'Supervisor: lead', brief: 'late spawn',
      depth: 1, intentId: 'intent-late',
    }, {
      pool: {
        intentId: 'intent-late', family: 'general', host: '127.0.0.1', actor: 'unauth',
        lane: 'test', generation: 1, stepBudget: 12, toolBudget: 24, tokenSlice: 12000,
        resource: { heavy: false, browser: false }, spawnReason: 'stop test',
        leaseUntil: new Date(Date.now() + 600_000).toISOString(), freshContext: true,
      },
    }),
    (err) => err.code === 'cancelled' || err.code === 'rate_limited',
    'no pool spawn after stop',
  );
  const graph = await loadGraph(hunter.user.id, chatId);
  assert.equal(graph.plan.supervisor.control.state, 'stopped');
  assert.equal(graph.plan.supervisor.outcome, 'stopped');
  await Job.deleteMany({ chatId });
});

test('gate resume: waiting connect/vault/approval job wakes exactly once with decision persisted', async () => {
  const { createApproval, decideApproval } = await import('../src/services/agentCore.js');
  const { resumeJobDoc } = await import('../src/services/jobs.js');
  const chatId = await newChat(hunter.token);
  const job = await Job.create({
    userId: hunter.user.id, kind: 'turn', chatId, title: 'Gate hunt',
    payload: { chatId }, status: 'running',
  });
  const approval = await createApproval(hunter.user.id, {
    chatId, jobId: job._id, title: 'Secret needed: test', action: 'vault.provide',
    extra: { vaultId: 'vault-test' },
  });
  let fresh = await Job.findById(job._id).lean();
  assert.equal(fresh.status, 'waiting');
  assert.equal(fresh.waitingFor.approvalId, approval.id);
  await decideApproval(hunter.user.id, approval.id, 'approved', null, { internal: true });
  fresh = await Job.findById(job._id).lean();
  assert.equal(fresh.status, 'queued', 'gate decision re-queues the waiting turn');
  assert.equal(fresh.waitingFor, null);
  assert.equal(fresh.payload.approvalDecision.approvalId, approval.id, 'decision persisted atomically with wake');
  assert.equal(fresh.payload.approvalDecision.decision, 'approved');
  // Exactly once: a second resume attempt changes nothing, and the
  // card cannot be decided twice.
  assert.equal(await resumeJobDoc(fresh, { approvalId: approval.id }), null);
  await assert.rejects(() => decideApproval(hunter.user.id, approval.id, 'approved', null, { internal: true }));
  fresh = await Job.findById(job._id).lean();
  assert.equal(fresh.status, 'queued');
  // A job waiting on sub-agents is never woken by a gate resume.
  const parent = await Job.create({
    userId: hunter.user.id, kind: 'turn', chatId, title: 'Worker wait',
    payload: { chatId }, status: 'waiting', waitingFor: { subagents: [] },
  });
  assert.equal(await resumeJobDoc(parent, { approvalId: approval.id }), null);
  assert.equal((await Job.findById(parent._id).lean()).status, 'waiting');
  await Job.deleteMany({ chatId });
});

test('gate resume: stopped hunt is never resurrected by its card; paused hunt stores decision then resumes', async () => {
  const { createApproval, decideApproval } = await import('../src/services/agentCore.js');
  // Stop wins.
  const chatId = await newChat(hunter.token);
  const stoppedJob = await Job.create({
    userId: hunter.user.id, kind: 'turn', chatId, title: 'Stopped gate hunt',
    payload: { chatId }, status: 'running',
  });
  const stoppedCard = await createApproval(hunter.user.id, {
    chatId, jobId: stoppedJob._id, title: 'Approve?', action: 'test.approve',
  });
  await Job.updateOne({ _id: stoppedJob._id }, { $set: { status: 'cancelled', cancelRequested: true } });
  await decideApproval(hunter.user.id, stoppedCard.id, 'approved');
  let fresh = await Job.findById(stoppedJob._id).lean();
  assert.equal(fresh.status, 'cancelled', 'stop wins over gate decision');
  assert.ok(!fresh.payload.approvalDecision, 'no decision written into a stopped job');
  await Job.deleteMany({ chatId });

  // Pause wins until resume, but the decision is not lost and the
  // stale paused-gate outcome does not wedge resumeHunt.
  const chat2 = await newChat(hunter.token);
  const pausedJob = await Job.create({
    userId: hunter.user.id, kind: 'turn', chatId: chat2, title: 'Paused gate hunt',
    payload: {
      chatId: chat2, nonStop: true, pausedByUser: { at: new Date().toISOString() },
      checkpoint: { supervisor: { outcome: 'paused-gate', controlState: 'paused-by-user' } },
    },
    status: 'running',
  });
  const card = await createApproval(hunter.user.id, {
    chatId: chat2, jobId: pausedJob._id, title: 'Secret needed: test', action: 'vault.provide',
    extra: { vaultId: 'vault-test-2' },
  });
  await Job.updateOne({ _id: pausedJob._id }, { $set: { status: 'paused' } });
  await withHuntGraph(hunter.user.id, chat2, (graph) => {
    const sup = ensureSupervisor(graph.plan);
    sup.control = { state: 'paused-by-user', at: new Date().toISOString(), by: 'user' };
    sup.outcome = 'paused-gate';
    return true;
  });
  await decideApproval(hunter.user.id, card.id, 'approved', null, { internal: true });
  fresh = await Job.findById(pausedJob._id).lean();
  assert.equal(fresh.status, 'paused', 'user pause still owns the hunt after gate decision');
  assert.equal(fresh.payload.approvalDecision.approvalId, card.id, 'decision stored for resume');
  const resumed = await resumeHunt(hunter.user.id, chat2);
  assert.equal(resumed.resumed, true, `decided gate does not wedge resume: ${JSON.stringify(resumed.reason)}`);
  fresh = await Job.findById(pausedJob._id).lean();
  assert.equal(fresh.status, 'queued');
  assert.ok(!fresh.payload.pausedByUser, 'resume clears the drain flag');
  const again = await resumeHunt(hunter.user.id, chat2);
  assert.equal(again.resumed, false, 'double resume changes nothing');
  await Job.deleteMany({ chatId: chat2 });
});

test('teardown', async () => {
  await t.teardown();
});
