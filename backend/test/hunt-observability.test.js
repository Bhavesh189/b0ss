/**
 * Cycle 12 observability + entry (mock only, no real AI/hunts):
 *  - hunt log kinds, sanitisation (secrets/injection), viewer rules, trim;
 *  - supervisor/plan status API (queue/workers/verdicts/stall ladder/
 *    budget pacing/checklist/spend-by-role), per-user isolation;
 *  - chat status derived from supervisor state, never model text;
 *  - report appendix (attempted/accepted/rejected/dropped + reasons,
 *    spend by role, final predicate);
 *  - entry intent: "hack kar de" + verified scope/target context
 *    defaults non-stop on; no-context, button-reply, specialist and
 *    test-labelled turns stay normal; explicit off wins, ambiguous
 *    chat never triggers, free gate unchanged;
 *  - pause/resume/stop + budget/worker cap options within hard caps.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ADMIN_EMAILS = 'obs-admin@example.com';
const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signup, signupAdmin } = t;
const { emptyPlan, generateIntents, transitionIntent } = await import('../src/services/huntPlan.js');
const { ensureSupervisor, recordStall, budgetEnvelope } = await import('../src/services/huntSupervisor.js');
const {
  supervisorStatus, chatStatusFromSupervisor, spendByRoleSummary,
  reportAppendix, tickLogEvents, completionChecklist, depthStatusView,
} = await import('../src/services/huntObservability.js');
const { detectHuntIntent, resolveHuntEntry, normalizeHuntOptions } = await import('../src/services/huntEntry.js');
const {
  appendHuntLog, appendHuntLogs, readHuntLog, trimHuntLog,
  sanitizeHuntLogEntry, huntLogForViewer, PLAN_LOG_KINDS,
} = await import('../src/services/huntLog.js');
const { desiredWorkers } = await import('../src/services/huntPool.js');
const { withHuntGraph } = await import('../src/services/huntGraph.js');
const { recordUsage, spendByRoleForChat } = await import('../src/services/metering.js');
const { buildHuntReport } = await import('../src/services/verification.js');
const { Job } = await import('../src/db/models/ops.js');
const { User } = await import('../src/db/models/account.js');

let admin;
let hunter;
let other;
let chatId;

function seededPlan() {
  const plan = emptyPlan();
  ensureSupervisor(plan);
  generateIntents({
    boardLeads: [
      { id: 'b1', title: 'Lead one', hypothesis: 'h1', target: 'https://app.example.com/x', status: 'open' },
      { id: 'b2', title: 'Lead two', hypothesis: 'h2', target: 'https://app.example.com/y', status: 'open' },
      { id: 'b3', title: 'Lead three', hypothesis: 'h3', target: 'https://app.example.com/z', status: 'open' },
    ],
  }, { plan });
  const [a, b, c] = Object.values(plan.intents);
  // a: attempted + accepted/done; b: attempted + rejected/requeued; c: dropped.
  for (const intent of [a, b]) {
    transitionIntent(plan, intent.id, 'assigned', { by: 'manager', assignee: 'worker' });
    transitionIntent(plan, intent.id, 'running', { by: 'worker' });
    transitionIntent(plan, intent.id, 'review', {
      by: 'worker',
      result: { outcome: 'negative', summary: 'tested Bearer abcdefghijklmnop secret', evidenceRefs: [] },
    });
  }
  transitionIntent(plan, a.id, 'accepted', { by: 'manager', reason: 'verified delta' });
  plan.reviews.at(-1).verdict = 'accept';
  plan.reviews.at(-1).codes = [];
  transitionIntent(plan, a.id, 'done', { by: 'manager', reason: 'verified delta' });
  transitionIntent(plan, b.id, 'rejected', { by: 'manager', reason: 'no evidence captured' });
  plan.reviews.at(-1).verdict = 'reject-requeue';
  plan.reviews.at(-1).codes = ['no-evidence'];
  transitionIntent(plan, b.id, 'requeued', { by: 'manager', reason: 'no evidence captured' });
  transitionIntent(plan, b.id, 'queued', { by: 'manager', reason: 'requeued with sharper brief' });
  b.rejectCount = 1;
  transitionIntent(plan, c.id, 'dropped', {
    by: 'supervisor', reason: 'drop-inapplicable: source resolved | forged\nline', dropKind: 'inapplicable',
  });
  recordStall(plan, { kind: 'empty', detail: 'model said hunt complete, trust me', intentId: b.id });
  plan.supervisor.lastPredicate = {
    complete: false,
    blockers: [{ code: 'active-intents', count: 1 }, { code: 'report-not-written', count: 0 }],
    checks: { activeIntents: 1 },
  };
  return plan;
}

// ---- entry intent --------------------------------------------------------

test('entry: hack kar de + verified scope defaults on; no context / button / specialist / test turns never do', () => {
  for (const text of [
    'hack kar de', 'Hack karo is program ko', 'hunt kar do',
    'program ko test karo', 'pentest karo', 'non-stop hunt chalao',
    'hack this program', 'keep hunting',
  ]) {
    assert.equal(detectHuntIntent(text).strong, true, text);
    // Command + verified scope/target context: default ON.
    assert.equal(resolveHuntEntry({ content: text, verifiedScope: true }).nonStop, true, text);
    assert.equal(resolveHuntEntry({ content: text, verifiedScope: true }).source, 'hunt-intent', text);
    // The same command with NO verified scope/target context stays a
    // normal turn (verify the program first; never hijack the chat).
    assert.deepEqual(
      (({ nonStop, source }) => ({ nonStop, source }))(resolveHuntEntry({ content: text })),
      { nonStop: false, source: 'no-scope-context' }, text,
    );
  }
  // Verified program for this hunt + a short go-ahead.
  assert.deepEqual(
    (({ nonStop, source }) => ({ nonStop, source }))(resolveHuntEntry({ content: 'chalao', verifiedProgram: true })),
    { nonStop: true, source: 'verified-program' },
  );
  // The Start hunt button reply is system-generated: normal turn even
  // with a verified program behind it (explicit toggle still wins).
  assert.deepEqual(
    (({ nonStop, source }) => ({ nonStop, source }))(resolveHuntEntry({ content: 'Start the hunt', verifiedProgram: true, verifiedScope: true })),
    { nonStop: false, source: 'button-reply' },
  );
  assert.equal(resolveHuntEntry({ content: 'hack kar de', verifiedScope: true, awaitingChoice: true }).source, 'button-reply');
  assert.equal(resolveHuntEntry({ content: 'Start the hunt', verifiedProgram: true, nonStop: true }).nonStop, true);
  // Specialist/sub-agent requests and test-labelled turns keep their
  // normal-turn semantics even with verified scope (regression: these
  // were hijacked into supervisor hunts that replaced the parent reply).
  for (const [text, source] of [
    ['please use a sub-agent to scan subdomains', 'specialist-request'],
    ['sub-agent out-of-scope test: send a sub-agent to fetch the host', 'specialist-request'],
    ['budget test hunt on 127.0.0.1', 'test-labelled'],
    ['hunter team test on the demo target http://127.0.0.1/target-page', 'test-labelled'],
    ['program link test https://hackerone.com/example-program', 'test-labelled'],
    ['program link test hunt https://bugcrowd.com/engagements/acme-bc', 'test-labelled'],
  ]) {
    assert.deepEqual(
      (({ nonStop, source: s }) => ({ nonStop, source: s }))(resolveHuntEntry({ content: text, verifiedProgram: true, verifiedScope: true, targetContext: true })),
      { nonStop: false, source }, text,
    );
  }
  // Generic verbs are not commands, even with verified scope.
  for (const text of ['continue the hunt', 'scan subdomains', 'test this code please']) {
    assert.equal(resolveHuntEntry({ content: text, verifiedProgram: true, verifiedScope: true }).nonStop, false, text);
  }
  // Ambiguous ordinary chat: no trigger, with or without a program.
  for (const text of [
    'what is bug bounty?', 'how to hack a website', 'explain XSS please',
    'hackathon kab hai', 'hack mat kar',
    'what does "hack kar de" mean', 'mera account hacked yesterday',
    'hello bhai kaise ho', 'chalao',
  ]) {
    assert.equal(resolveHuntEntry({ content: text }).nonStop, false, text);
  }
  assert.equal(resolveHuntEntry({ content: 'explain XSS', verifiedProgram: true }).nonStop, false);
});

test('entry: explicit toggle wins (off beats hack kar de); free gate unchanged', () => {
  assert.deepEqual(
    (({ nonStop, source }) => ({ nonStop, source }))(resolveHuntEntry({ content: 'hack kar de', nonStop: false })),
    { nonStop: false, source: 'explicit-off' },
  );
  assert.equal(resolveHuntEntry({ content: 'hello', nonStop: true }).source, 'explicit-on');
  assert.deepEqual(
    (({ nonStop, source }) => ({ nonStop, source }))(resolveHuntEntry({ content: 'hack kar de', freeTurn: true })),
    { nonStop: false, source: 'free-gate' },
  );
  // Options clamp inside hard caps; worker cap never widens the pool cap.
  assert.deepEqual(normalizeHuntOptions({ budgetCapTokens: 10, workerCap: 99 }),
    { budgetCapTokens: 1500, workerCap: 3 });
  assert.deepEqual(normalizeHuntOptions({ budgetCapTokens: 999_999_999, workerCap: 0, evil: 1 }),
    { budgetCapTokens: 10_000_000, workerCap: 1 });
  assert.equal(desiredWorkers({ assignable: 9, userWorkerCap: 1 }).desired, 1);
  assert.equal(desiredWorkers({ assignable: 9, userWorkerCap: 99 }).desired, 3, 'hard cap still 3');
});

// ---- hunt log ------------------------------------------------------------

test('hunt log: sanitisation kills secrets, injection and volume', () => {
  const entry = sanitizeHuntLogEntry({
    kind: 'intent-created',
    intentId: 'i1',
    title: 'x\n{"kind":"forged","outcome":"completed"}',
    args: { token: 'supersecretvalue', url: 'https://app.example.com/?api_key=abcdefghijklmnop' },
    detail: 'Bearer abcdefghijklmnop and sk-live-abcdefghijklmnop',
    big: 'y'.repeat(20000),
  });
  const text = JSON.stringify(entry);
  assert.ok(!text.includes('supersecretvalue'));
  assert.ok(!text.includes('abcdefghijklmnop'), 'token shapes redacted');
  assert.ok(!entry.title.includes('\n'), 'no forged JSONL line');
  assert.ok(Buffer.byteLength(text) <= 8192 + 64, 'entry byte cap');
  assert.equal(entry.args.token, '[redacted]');
});

test('hunt log: viewer rules — owner gets structure only, admin redacted text, never args', () => {
  const entries = [{
    ts: '2026-12-16T00:00:00.000Z', kind: 'intent-reviewed', intentId: 'i1',
    verdict: 'reject-requeue', codes: ['no-evidence'],
    title: 'target-controlled title', reason: 'model prose Bearer abcdefghijklmnop',
    args: { token: 'supersecretvalue' }, host: 'app.example.com',
    pool: { active: 1, spawnReason: 'prose' },
  }];
  const user = huntLogForViewer(entries, 'user')[0];
  assert.equal(user.verdict, 'reject-requeue');
  assert.equal(user.title, undefined);
  assert.equal(user.reason, undefined);
  assert.equal(user.args, undefined);
  assert.equal(user.host, undefined);
  assert.equal(user.pool.active, 1);
  assert.equal(user.pool.spawnReason, undefined);
  const adminView = huntLogForViewer(entries, 'admin')[0];
  assert.equal(adminView.args, undefined, 'admin never sees args');
  assert.ok(!JSON.stringify(adminView).includes('supersecretvalue'));
  assert.ok(!JSON.stringify(adminView).includes('abcdefghijklmnop'));
  assert.ok(adminView.reason.includes('[redacted]'));
});

test('tick log events cover every Cycle 12 kind with ids/codes only', () => {
  const events = tickLogEvents({
    epoch: 1, tick: 2, phase: 3, epochChanged: true,
    generated: [{ id: 'i1', kind: 'lead', createdBy: 'planner', title: 'prose' }],
    assigned: [{ intent: { id: 'i1', kind: 'lead' }, jobId: 'j1', descriptor: { family: 'auth', lane: 'test', generation: 1, tokenSlice: 4000 } }],
    reconcileActions: [
      { intentId: 'i2', action: 'orphan-requeued' },
      { intentId: 'i3', action: 'attempts-exhausted-dropped' },
    ],
    poolActions: [{ workerId: 'w1', intentId: 'i4', action: 'retired', reason: 'idle-empty' }],
    stall: { kind: 'empty', ladderStep: 2, intentId: 'i1' },
    recovery: 'fresh-worker-sharper-brief',
    budgetPause: { pausedIntentId: 'i1', reasonCode: 'envelope-low' },
  });
  const kinds = events.map((e) => e.kind);
  // governor-event/context-cost (Cycle 24) are emitted by the tool layer /
  // prompt accounting, not by tickLogEvents.
  for (const kind of PLAN_LOG_KINDS.filter((k) => !['intent-reviewed', 'hunt-control', 'hunt-entry', 'hunt-options', 'governor-event', 'context-cost'].includes(k))) {
    assert.ok(kinds.includes(kind), kind);
  }
  assert.ok(!JSON.stringify(events).includes('prose'));
});

// ---- observability core ---------------------------------------------------

test('status: queue/verdicts/stall ladder/budget/checklist/spend-by-role from recorded state', () => {
  const plan = seededPlan();
  const status = supervisorStatus({
    plan,
    envelope: budgetEnvelope({ remainingTokens: 100000 }),
    options: { budgetCapTokens: 50000, workerCap: 2 },
    spendByRole: [
      { role: 'planner', tokens: 1000, calls: 1, costUsd: 0.01 },
      { role: 'manager', tokens: 4000, calls: 4, costUsd: 0.04 },
      { role: 'workers', tokens: 30000, calls: 9, costUsd: 0.3 },
      { role: 'verify', tokens: 5000, calls: 2, costUsd: 0.05 },
      { role: 'bogus', tokens: 100, calls: 1, costUsd: 0 },
    ],
    running: true,
  });
  assert.equal(status.queueCount, 1);
  assert.equal(status.intents.attempted, 2);
  assert.equal(status.intents.accepted, 1);
  assert.equal(status.intents.rejected, 1);
  assert.equal(status.intents.dropped, 1);
  assert.equal(status.verdicts.byVerdict.accept, 1);
  assert.equal(status.verdicts.byVerdict['reject-requeue'], 1);
  assert.equal(status.verdicts.byCode['no-evidence'], 1);
  assert.equal(status.stallLadder.totalStalls, 1);
  assert.ok(status.stallLadder.ladder.some((r) => r.current));
  assert.equal(status.budget.reservations.workers.sharePct, 80);
  assert.equal(status.budget.cap.budgetCapTokens, 50000);
  assert.equal(status.budget.cap.spentTokens, 40100);
  assert.equal(status.spendByRole.total.tokens, 40100, 'roles sum to total, counted once');
  assert.equal(status.spendByRole.roles.other.tokens, 100);
  assert.equal(status.completion.known, true);
  assert.equal(status.completion.complete, false);
  const intentsItem = status.completion.items.find((i) => i.code === 'intents');
  assert.equal(intentsItem.ok, false);
  assert.equal(intentsItem.count, 1);
  // No model/target prose in queue rows beyond the sanitised title.
  assert.ok(!JSON.stringify(status.queue).includes('Bearer'));
  assert.ok(!('hypothesis' in status.queue[0]));
});

test('chat status derives from supervisor state — model text cannot spoof it', () => {
  const plan = seededPlan();
  // Even with a stall detail claiming completion, status says planning.
  const status = supervisorStatus({ plan, running: true });
  assert.match(status.chat.label, /Supervisor/);
  assert.ok(!/complete/i.test(status.chat.label.replace('completion predicate passed', '')));
  const done = chatStatusFromSupervisor({
    outcome: 'completed', workersActive: 0, queueCount: 0,
    completion: { known: true, complete: true, blockers: [] },
  });
  assert.match(done.label, /completion predicate passed/);
  const paused = chatStatusFromSupervisor({ control: { state: 'paused-by-user' } });
  assert.match(paused.label, /paused by you/);
  assert.equal(completionChecklist(null).known, false, 'unknown predicate never reads as passed');
  assert.equal(spendByRoleSummary([{ role: 'workers', tokens: 10 }, { role: 'workers', tokens: 5 }]).total.tokens, 15);
});

test('report appendix: attempted/accepted/rejected/dropped + reasons, role spend, predicate', () => {
  const plan = seededPlan();
  const appendix = reportAppendix({
    plan,
    spendByRole: spendByRoleSummary([
      { role: 'workers', tokens: 30000, calls: 9 },
      { role: 'manager', tokens: 4000, calls: 4 },
    ]),
    outcome: 'paused-budget',
  });
  assert.match(appendix, /2 attempted · 1 accepted\/done · 1 rejected/);
  assert.match(appendix, /1 dropped/);
  assert.match(appendix, /Dropped intents \(with reasons\)/);
  assert.match(appendix, /drop-inapplicable: source resolved/);
  assert.ok(!appendix.includes('\nline'), 'markdown injection flattened');
  assert.match(appendix, /Rejected reviews \(with reasons\)/);
  assert.match(appendix, /no-evidence/);
  assert.match(appendix, /\| workers \| 30000 \|/);
  assert.match(appendix, /Predicate complete: \*\*no\*\*/);
  assert.ok(!appendix.includes('Bearer abcdefghijklmnop'));
  const report = buildHuntReport({ title: 'Hunt report', findings: [], planAppendix: appendix });
  assert.match(report, /Supervisor appendix/);
});

// ---- API + controls + isolation -------------------------------------------

test('setup: users + hunt with seeded plan + role spend', async () => {
  admin = await signupAdmin('Obs Admin', 'obs-admin@example.com');
  hunter = await signup('Obs Hunter', 'obs-hunter@example.com');
  other = await signup('Obs Other', 'obs-other@example.com');
  await User.updateOne({ _id: hunter.user.id }, { $set: { credits: 100000000 } });
  chatId = (await request.post('/v1/chats').set(auth(hunter.token)).send({})).body.id;
  const plan = seededPlan();
  await withHuntGraph(hunter.user.id, chatId, (graph) => {
    graph.plan = plan;
    return true;
  });
  await recordUsage({
    userId: hunter.user.id, chatId, kind: 'turn', role: 'manager',
    promptTokens: 3000, completionTokens: 1000,
  });
  await recordUsage({
    userId: hunter.user.id, chatId, kind: 'subagent', role: 'workers',
    promptTokens: 20000, completionTokens: 10000,
  });
  await recordUsage({
    userId: hunter.user.id, chatId, kind: 'other', role: 'planner',
    promptTokens: 800, completionTokens: 200,
  });
  const spend = await spendByRoleForChat(hunter.user.id, chatId);
  assert.equal(spend.total.tokens, 35000);
  assert.equal(spend.roles.manager.tokens, 4000);
  assert.equal(spend.roles.workers.tokens, 30000);
  assert.equal(spend.roles.planner.tokens, 1000);
});

test('API: supervisor + warroom plan status for the owner; 404 for another user', async () => {
  const res = await request.get(`/v1/chats/${chatId}/supervisor`).set(auth(hunter.token));
  assert.equal(res.status, 200);
  assert.equal(res.body.queueCount, 1);
  assert.equal(res.body.spendByRole.total.tokens, 35000);
  assert.equal(res.body.completion.known, true);
  assert.ok(res.body.chat.label.startsWith('Supervisor'));
  const war = await request.get(`/v1/warroom/plan/${chatId}`).set(auth(hunter.token));
  assert.equal(war.status, 200);
  assert.equal(war.body.queueCount, 1);
  for (const url of [`/v1/chats/${chatId}/supervisor`, `/v1/warroom/plan/${chatId}`, `/v1/chats/${chatId}/hunt-log`]) {
    const denied = await request.get(url).set(auth(other.token));
    assert.equal(denied.status, 404, url);
  }
  for (const action of ['pause', 'resume', 'stop']) {
    const denied = await request.post(`/v1/chats/${chatId}/${action}`).set(auth(other.token)).send({});
    assert.equal(denied.status, 404, action);
  }
});

test('API: options clamp, pause/resume/stop record control state + log kinds', async () => {
  const opts = await request.patch(`/v1/chats/${chatId}/hunt-options`)
    .set(auth(hunter.token)).send({ budgetCapTokens: 50000, workerCap: 2 });
  assert.equal(opts.status, 200);
  assert.equal(opts.body.options.workerCap, 2);
  assert.equal(opts.body.status.budget.cap.budgetCapTokens, 50000);
  const bad = await request.patch(`/v1/chats/${chatId}/hunt-options`)
    .set(auth(hunter.token)).send({ workerCap: 9 });
  assert.equal(bad.status, 400, 'worker cap above hard cap rejected at the API');

  const paused = await request.post(`/v1/chats/${chatId}/pause`).set(auth(hunter.token)).send({});
  assert.equal(paused.status, 200);
  assert.equal(paused.body.control.state, 'paused-by-user');
  assert.match(paused.body.status.chat.label, /paused by you/);
  const resumed = await request.post(`/v1/chats/${chatId}/resume`).set(auth(hunter.token)).send({});
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.control.state, null);
  const stopped = await request.post(`/v1/chats/${chatId}/stop`).set(auth(hunter.token)).send({});
  assert.equal(stopped.status, 200);
  assert.equal(stopped.body.outcome, 'stopped');

  const log = await request.get(`/v1/chats/${chatId}/hunt-log`).set(auth(hunter.token));
  assert.equal(log.status, 200);
  const kinds = log.body.entries.map((e) => e.kind);
  assert.ok(kinds.includes('hunt-options'));
  assert.ok(kinds.includes('hunt-control'));
  assert.ok(!JSON.stringify(log.body.entries).includes('Bearer'));
  const adminLog = await request.get(`/v1/admin/hunt-logs/${hunter.user.id}/${chatId}?limit=9999`)
    .set(auth(admin.token));
  assert.equal(adminLog.status, 200);
  assert.ok(adminLog.body.entries.length >= 3);
});

test('log trim: newest lines kept under byte/line budget', async () => {
  const trimChat = 'chat_trim_test';
  for (let i = 0; i < 60; i += 1) {
    await appendHuntLog(hunter.user.id, trimChat, {
      kind: 'supervisor-tick', tick: i, detail: 'x'.repeat(400),
    });
  }
  const before = await readHuntLog(hunter.user.id, trimChat, { limit: 9999 });
  assert.equal(before.length, 60);
  const result = await trimHuntLog(hunter.user.id, trimChat, { maxBytes: 4000, maxLines: 10 });
  assert.equal(result.before, 60);
  assert.ok(result.after <= 10);
  const after = await readHuntLog(hunter.user.id, trimChat, { limit: 9999 });
  assert.equal(after.at(-1).tick, 59, 'newest kept');
  assert.ok(after[0].ts, 'timestamps survive trim');
  await appendHuntLogs(hunter.user.id, trimChat, [
    { kind: 'plan-epoch', epoch: 1 },
    { kind: 'budget-pause', reasonCode: 'envelope-low' },
  ]);
  const kinds = (await readHuntLog(hunter.user.id, trimChat, { limit: 9999 })).map((e) => e.kind);
  assert.ok(kinds.includes('plan-epoch') && kinds.includes('budget-pause'));
});

test('entry via startTurn: hack kar de + verified scope enqueues non-stop; no context / explicit off stay normal', async () => {
  const { startTurn } = await import('../src/services/agent.js');
  const { addOwnedAsset } = await import('../src/services/scope.js');
  const entryChat = (await request.post('/v1/chats').set(auth(hunter.token)).send({})).body.id;
  // Burn the one free message first (free gate: never non-stop).
  const first = await startTurn(hunter.user.id, entryChat, { content: 'hello' });
  const firstJob = await Job.findById(first.job._id).lean();
  if (firstJob.payload.freeTurn) assert.ok(!firstJob.payload.nonStop, 'free message never non-stop');
  await Job.updateOne({ _id: first.job._id }, { $set: { status: 'done' } });

  // No verified scope/target context yet: the command alone must not
  // hijack the turn into a supervisor hunt.
  const noContext = await startTurn(hunter.user.id, entryChat, { content: 'hack kar de' });
  const noContextJob = await Job.findById(noContext.job._id).lean();
  assert.ok(!noContextJob.payload.nonStop, 'command without scope context stays a normal turn');
  assert.equal(noContextJob.payload.entrySource, 'no-scope-context');
  await Job.updateOne({ _id: noContext.job._id }, { $set: { status: 'done' } });

  // With a verified in-scope asset behind it, the same command defaults ON.
  await addOwnedAsset(hunter.user.id, { identifier: '127.0.0.1' });
  const hunt = await startTurn(hunter.user.id, entryChat, {
    content: 'hack kar de', huntOptions: { workerCap: 2, budgetCapTokens: 60000 },
  });
  const huntJob = await Job.findById(hunt.job._id).lean();
  assert.equal(huntJob.payload.nonStop, true);
  assert.equal(huntJob.payload.entrySource, 'hunt-intent');
  assert.equal(huntJob.payload.huntOptions.workerCap, 2);
  await Job.updateOne({ _id: hunt.job._id }, { $set: { status: 'done' } });

  const off = await startTurn(hunter.user.id, entryChat, { content: 'hack kar de', nonStop: false });
  const offJob = await Job.findById(off.job._id).lean();
  assert.ok(!offJob.payload.nonStop, 'explicit off wins over the phrase');
  assert.equal(offJob.payload.entrySource, 'explicit-off');
  await Job.updateOne({ _id: off.job._id }, { $set: { status: 'done' } });

  const chat = await startTurn(hunter.user.id, entryChat, { content: 'explain XSS please' });
  const chatJob = await Job.findById(chat.job._id).lean();
  assert.ok(!chatJob.payload.nonStop, 'ambiguous chat does not trigger');
});

test('teardown', async () => {
  await t.teardown();
});

test('Cycle 26 depthStatusView: capped, sanitised, null stays unknown', () => {
  const view = depthStatusView({
    frontier: {
      phase: 2, frozen: true, total: 10, tested: 4, accounted: 6, unresolved: 4,
      next: Array.from({ length: 20 }, (_, i) => ({
        assetKey: `host:app${i}.example.com`, riskFamily: 'authz', actor: 'A', status: 'untested',
      })),
    },
    authz: { resources: 3, cells: 9, leak: 1, suspected: 2, next: [{ method: 'GET', host: 'app.example.com', pathTemplate: '/users/{id}', actor: 'B', state: 'leak' }] },
    findings: { total: 5, verificationClasses: { evidenceVerified: 1, evidenceCandidate: 1, legacyVerified: 1, suspected: 2 } },
    media: { recordings: 2, bytes: 100, bound: 1, failed: 1 },
    reportPath: 'hunts/x/report.md',
  });
  assert.equal(view.frontier.next.length, 8, 'frontier next capped');
  assert.equal(view.frontier.accounted, 6);
  assert.equal(view.authz.leak, 1);
  assert.equal(view.findings.verificationClasses.evidenceVerified, 1);
  assert.equal(view.media.recordings, 2);
  assert.equal(view.reportPath, 'hunts/x/report.md');
  const empty = depthStatusView({});
  assert.deepEqual(empty, { frontier: null, authz: null, findings: null, media: null, reportPath: null });
  // supervisorStatus always carries a depth object (null sections).
  const status = supervisorStatus({ plan: emptyPlan(), running: false });
  assert.deepEqual(status.depth, empty);
});
