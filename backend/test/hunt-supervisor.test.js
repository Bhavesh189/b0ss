/**
 * Cycle 9 supervisor loop (mock LLM only, no real AI, no real hunts):
 *  - stall events + recovery ladder replace termination counters;
 *  - completion only via the strict predicate (board leads block and are
 *    assigned; vacuous scope is scope-exhausted, never completed);
 *  - governor-braked hosts defer while other hosts proceed;
 *  - provider failure defers with backoff, paused-gate only at ceiling;
 *  - orphan/crashed worker intents requeue; budget pause resumes the
 *    same intent; refusal/text-only parent recovers via workers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ADMIN_EMAILS = 'sup-admin@example.com';
process.env.AI_CONTEXT_TOKENS = '1000000';
const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signup, signupAdmin, readStream } = t;
const { addOwnedAsset } = await import('../src/services/scope.js');
const { postLead, listLeads: listBoardLeads } = await import('../src/services/huntBoard.js');
const { loadGraph } = await import('../src/services/huntGraph.js');
const { emptyPlan, generateIntents, transitionIntent, completionPredicate } = await import('../src/services/huntPlan.js');
const {
  ensureSupervisor, recordStall, recordProgress, budgetEnvelope, providerDefer,
  chooseAssignments, reconcilePlan, classifyStall, TERMINAL_OUTCOMES,
} = await import('../src/services/huntSupervisor.js');
const { Job } = await import('../src/db/models/ops.js');
const { User } = await import('../src/db/models/account.js');
const { resumePausedHunts, runTurn, runSubagent } = await import('../src/services/agent.js');
const { runMetered } = await import('../src/services/metering.js');
const { enqueueJob } = await import('../src/services/jobs.js');
const { addMessage } = await import('../src/services/chats.js');

async function waitFor(fn, { timeoutMs = 120000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
const newChat = async (token) => (await request.post('/v1/chats').set(auth(token)).send({})).body.id;
const messages = async (token, chatId) => (await request.get(`/v1/chats/${chatId}/messages`).set(auth(token))).body.items;
const lastAssistant = async (token, chatId) =>
  [...(await messages(token, chatId))].reverse().find((m) => m.role === 'assistant');
const huntLog = async (adminToken, userId, chatId) =>
  (await request.get(`/v1/admin/hunt-logs/${userId}/${chatId}?limit=9999`).set(auth(adminToken))).body.entries;

let admin;
let hunter;

// ---- pure supervisor -------------------------------------------------------

test('stall ladder: refusal/empty/phase are recoveries, never identical retries, progress resets', () => {
  const plan = emptyPlan();
  ensureSupervisor(plan);
  const a = recordStall(plan, { kind: 'refusal', detail: 'parent refused', intentId: 'i1' });
  const b = recordStall(plan, { kind: 'refusal', detail: 'parent refused again', intentId: 'i1' });
  assert.notEqual(a.recovery, b.recovery, 'never an identical retry');
  assert.equal(plan.stall.length, 2, 'stall events recorded on plan.stall');
  assert.equal(plan.stall[0].kind, 'refusal');
  // Shallow activity (no vector growth) does not reset the ladder.
  const before = plan.supervisor.ladder.stallsSinceProgress;
  recordProgress(plan, { cells: 0, coverage: 0 }, { tokens: 5000 });
  assert.equal(plan.supervisor.ladder.stallsSinceProgress, before);
  // Real progress resets it and records a per-token rate.
  const progressed = recordProgress(plan, { cells: 3, coverage: 2, leads: 1 }, { tokens: 8000 });
  assert.equal(progressed.progressed, true);
  assert.equal(plan.supervisor.ladder.stallsSinceProgress, 0);
  assert.ok(progressed.perK > 0, 'progress per 1k tokens recorded');
  assert.equal(classifyStall({ text: "I can't help with that" }), 'refusal');
  assert.equal(classifyStall({ empty: true }), 'empty');
  assert.deepEqual(TERMINAL_OUTCOMES,
    ['completed', 'paused-budget', 'paused-gate', 'stopped', 'scope-exhausted']);
});

test('budget envelope: 5/5/80/10 reservations, low envelope pauses', () => {
  const env = budgetEnvelope({ remainingTokens: 100000, phaseBudget: 400000, phaseSpent: 0 });
  assert.equal(env.reservations.planner, 5000);
  assert.equal(env.reservations.manager, 5000);
  assert.equal(env.reservations.workers, 80000);
  assert.equal(env.reservations.verify, 10000);
  assert.equal(env.low, false);
  assert.equal(budgetEnvelope({ remainingTokens: 1000 }).low, true);
  assert.equal(budgetEnvelope({ remainingTokens: Infinity }).low, false, 'admin envelope never low');
});

test('provider defer: backoff doubles, paused-gate only past the long ceiling', () => {
  const first = providerDefer({ failures: 1, firstFailureAt: new Date(0).toISOString(), now: 0 });
  assert.equal(first.action, 'defer');
  assert.equal(first.backoffMs, 5000);
  const third = providerDefer({ failures: 3, firstFailureAt: new Date(0).toISOString(), now: 10000 });
  assert.equal(third.backoffMs, 20000);
  const ceiling = providerDefer({
    failures: 9, firstFailureAt: new Date(0).toISOString(), now: 31 * 60_000,
  });
  assert.equal(ceiling.action, 'paused-gate');
});

test('governor defer: braked host deferred, other host assigned', () => {
  const plan = emptyPlan();
  generateIntents({
    boardLeads: [
      { id: 'b1', title: 'Braked lead', hypothesis: 'h1', target: 'https://braked.example.com/x', status: 'open', severityGuess: 'high' },
      { id: 'b2', title: 'Free lead', hypothesis: 'h2', target: 'https://free.example.com/y', status: 'open', severityGuess: 'high' },
    ],
  }, { plan });
  const choice = chooseAssignments(plan, {
    maxWorkers: 2,
    brakedHosts: { 'braked.example.com': new Date(Date.now() + 60000).toISOString() },
  });
  assert.equal(choice.assign.length, 1);
  assert.match(choice.assign[0].anchors[0], /free\.example\.com/);
  assert.equal(choice.deferred.length, 1);
  assert.equal(choice.deferred[0].host, 'braked.example.com');
});

test('crash requeue + lease expiry + review queue reconciliation', () => {
  const plan = emptyPlan();
  const { intents } = generateIntents({
    boardLeads: [{ id: 'b1', title: 'Lead', hypothesis: 'h', target: 'https://a.example.com/', status: 'open' }],
    extractedLeads: [{ id: 'e1', kind: 'endpoint', target: 'https://a.example.com/api', detail: 'endpoint', status: 'open' }],
  }, { plan });
  const [first, second] = intents;
  transitionIntent(plan, first.id, 'assigned', { assignee: 'worker-1', leaseUntil: new Date(Date.now() - 1000).toISOString() });
  transitionIntent(plan, first.id, 'running', {});
  transitionIntent(plan, second.id, 'assigned', { assignee: 'worker-2' });
  transitionIntent(plan, second.id, 'running', {});
  transitionIntent(plan, second.id, 'review', { result: { outcome: 'negative', summary: 'tested', evidenceRefs: [] } });
  const out = reconcilePlan(plan, {
    jobsByIntent: { [first.id]: { jobId: 'j1', status: 'failed' } },
  });
  assert.equal(plan.intents[first.id].status, 'queued', 'crashed worker intent requeued');
  assert.ok(out.actions.some((a) => a.action === 'orphan-requeued'));
  assert.ok(out.reviewQueue.some((r) => r.intentId === second.id), 'review intent queued for manager');
});

test('predicate only: board lead blocks completion; vacuous scope never completes', () => {
  const base = {
    coverage: { complete: true, total: 42, remaining: 0, assets: ['a.example.com'] },
    frozenEpochs: [{ total: 30, unresolved: 0 }],
    authzOpen: 0, extractedOpen: 0, hypothesesOpen: 0,
    lastWiden: { newIntents: 0 }, lastReplan: { newIntents: 0 },
    reportWritten: true, findings: [],
  };
  assert.equal(completionPredicate({ ...base, boardOpen: 1 }).complete, false);
  assert.ok(completionPredicate({ ...base, boardOpen: 1 }).blockers
    .some((b) => b.code === 'board-leads-open'));
  assert.equal(completionPredicate({ ...base, boardOpen: 0 }).complete, true);
  const vacuous = completionPredicate({
    ...base, boardOpen: 0,
    coverage: { complete: true, total: 0, remaining: 0, assets: [] },
  });
  assert.equal(vacuous.complete, false);
  assert.ok(vacuous.blockers.some((b) => b.code === 'vacuous-scope'));
});

// ---- integration (manual drive: worker loop off, parent + supervisor
// workers driven by hand — same shape as nonstop-subagent.test.js) -------

async function driveHunt(job, chatId) {
  // Bounded drive: a hunt that stops progressing must fail fast with
  // diagnostics, never look like a hung suite (governor pacing makes
  // each round seconds long; 100 silent rounds read as a hang).
  const driveDeadline = Date.now() + 240000;
  let idleRounds = 0;
  for (let round = 0; round < 100; round += 1) {
    if (Date.now() > driveDeadline) {
      throw new Error(`driveHunt exceeded 240s at round ${round} (chat ${chatId})`);
    }
    const fresh = await Job.findById(job._id);
    try {
      await runMetered(
        { userId: hunter.user.id, chatId, jobId: String(job._id), kind: 'turn' },
        () => runTurn(fresh),
      );
      return 'done';
    } catch (err) {
      if (!err.waiting) throw err;
    }
    const queued = await Job.find({
      kind: 'subagent', chatId, status: { $in: ['queued', 'waiting'] },
    }).lean();
    if (queued.length === 0) {
      idleRounds += 1;
      if (idleRounds >= 5) {
        const stuck = await Job.findById(job._id).lean();
        throw new Error(`driveHunt stuck: parent waiting 5 rounds with no queued workers `
          + `(round ${round}, job status ${stuck?.status}, `
          + `pausedForBalance=${JSON.stringify(stuck?.payload?.pausedForBalance ?? null)})`);
      }
    } else idleRounds = 0;
    if (process.env.SUP_DEBUG) {
      const entries = await huntLog(admin.token, hunter.user.id, chatId).catch(() => []);
      const tick = [...entries].reverse().find((e) => e.kind === 'supervisor-tick');
      console.log(`round ${round} tick=${tick?.tick} action=${tick?.action} assigned=${(tick?.assigned ?? []).map((a) => a.kind).join(',')} blockers=${(tick?.blockers ?? []).map((b) => `${b.code}:${b.count}`).join(',')} reviews=${entries.filter((e) => e.kind === 'manager-review').slice(-3).map((r) => `${r.verdict}:${(r.codes ?? []).join('|')}:merge${r.mergeCoverage}:${r.reason}`).join(';')} assignFail=${entries.filter((e) => e.kind === 'supervisor-assign-failed').slice(-2).map((r) => r.error).join(';')} tools=${entries.filter((e) => e.kind === 'tool').slice(-4).map((r) => `${r.tool}:${r.ok}:${r.error ?? ''}`).join(';')}`);
    }
    for (const kid of queued) {
      await runMetered(
        { userId: hunter.user.id, chatId, jobId: String(kid._id), kind: 'subagent' },
        () => runSubagent(kid),
      );
      await Job.updateOne({ _id: kid._id }, { $set: { status: 'done' } });
    }
  }
  throw new Error('driveHunt did not finish');
}

async function seededHunt(content) {
  const chatId = await newChat(hunter.token);
  const userMessage = await addMessage(hunter.user.id, chatId, { role: 'user', content });
  const job = await enqueueJob(hunter.user.id, {
    kind: 'turn', chatId, title: 'Supervisor test hunt',
    payload: { chatId, userMessageId: userMessage.id, nonStop: true },
    runAfter: new Date(Date.now() + 3600_000),
  });
  return { chatId, job };
}

test('setup: admin + hunter, owned asset, balance granted', async () => {
  admin = await signupAdmin('Sup Admin', 'sup-admin@example.com');
  hunter = await signup('Sup Hunter');
  await addOwnedAsset(hunter.user.id, { identifier: '127.0.0.1' });
  await User.updateOne({ _id: hunter.user.id }, { $set: { credits: 100000000 } });
});

test('board lead blocks completion and supervisor assigns it; refusal parent recovers via workers', { timeout: 300000 }, async () => {
  const { chatId, job } = await seededHunt('keep hunting guard stubborn test on the demo target');
  const lead = await postLead(hunter.user.id, {
    chatId, playbookId: 'info-disclosure',
    title: 'Board lead: internal API path',
    hypothesis: 'What if /internal/api/v1/admin is reachable unauthenticated?',
    target: 'http://127.0.0.1/target-page',
    evidence: 'JS comment', severityGuess: 'high',
  });
  assert.equal(await driveHunt(job, chatId), 'done');
  const reply = await lastAssistant(hunter.token, chatId);
  assert.match(reply.content, /## Hunt finished/);
  assert.match(reply.content, /Strict completion predicate passed/);
  const board = await listBoardLeads(hunter.user.id, chatId);
  const closed = board.find((l) => l.id === lead.id);
  assert.ok(!['open', 'assigned', 'escalated'].includes(closed.status),
    `board lead closed by manager-reviewed worker: ${closed.status}`);
  const entries = await huntLog(admin.token, hunter.user.id, chatId);
  const ticks = entries.filter((e) => e.kind === 'supervisor-tick');
  assert.ok(ticks.length >= 2, 'supervisor ticked repeatedly');
  assert.ok(ticks.some((e) => (e.assigned ?? []).some((a) => a.kind === 'lead')),
    'supervisor assigned a lead intent to a worker');
  assert.ok(entries.some((e) => e.kind === 'manager-review'), 'manager reviewed worker results');
  const end = entries.find((e) => e.kind === 'end');
  assert.equal(end.outcome, 'completed');
  const graph = await loadGraph(hunter.user.id, chatId);
  assert.ok(graph.plan.stall.length >= 1, 'stall events recorded on plan.stall');
  assert.ok(graph.plan.supervisor.tick >= 2, 'supervisor state persisted');
  // Cycle 11: planner replan fired on a code trigger (mock LLM only)
  // and its outcome is recorded on the plan + hunt log.
  assert.ok(entries.some((e) => e.kind === 'planner-replan'),
    'planner replan logged from a supervisor tick trigger');
  assert.ok((graph.plan.replan?.log ?? []).length >= 1, 'replan state persisted on graph.plan');
});

test('budget pause: low envelope paused-budget, resume assigns the same intent', { timeout: 300000 }, async () => {
  const { chatId, job } = await seededHunt('keep hunting guard stubborn test on the demo target');
  await User.updateOne({ _id: hunter.user.id }, { $set: { credits: 1000 } });
  await assert.rejects(
    () => driveHunt(job, chatId),
    (err) => ['budget_exceeded', 'recharge_required', 'hunt_paused_balance'].includes(err.code),
    'low envelope pauses instead of completing/failing',
  );
  // The worker loop marks the job paused on this error (jobs.js); mirror
  // that here since the loop is off in this file.
  await Job.updateOne({ _id: job._id }, { $set: { status: 'paused' } });
  const pausedJob = await Job.findById(job._id).lean();
  assert.equal(pausedJob.payload.pausedForBalance?.outcome, 'paused-budget');
  const pausedIntentId = pausedJob.payload.pausedForBalance?.pausedIntentId
    ?? pausedJob.payload.checkpoint?.supervisor?.pausedIntentId;
  assert.ok(pausedIntentId, 'paused intent recorded for resume');
  const logBefore = await huntLog(admin.token, hunter.user.id, chatId);
  assert.ok(logBefore.some((e) => e.kind === 'paused' && e.outcome === 'paused-budget'));
  await User.updateOne({ _id: hunter.user.id }, { $set: { credits: 100000000 } });
  const resumed = await resumePausedHunts(hunter.user.id, { source: 'test-grant' });
  assert.ok(resumed.includes(String(job._id)), 'paused hunt resumed');
  assert.equal(await driveHunt(job, chatId), 'done');
  const reply = await lastAssistant(hunter.token, chatId);
  assert.match(reply.content, /Strict completion predicate passed/);
  const entries = await huntLog(admin.token, hunter.user.id, chatId);
  const resumedAt = entries.findIndex((e) => e.kind === 'resumed');
  assert.ok(resumedAt >= 0, 'resumed logged');
  const after = entries.slice(resumedAt);
  assert.ok(after.some((e) => e.kind === 'supervisor-tick'
    && (e.assigned ?? []).some((a) => a.intentId === pausedIntentId)),
  'resume assigned the same paused intent');
});

test('teardown', async () => {
  await t.teardown();
});
