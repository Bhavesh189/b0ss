/**
 * Cycle 10 dynamic worker pool (mock LLM only, no real AI, no hunts):
 *  - desired workers clamp by queued intents / budget pacing / governor
 *    headroom / RAM, hard <=3 LLM workers, 1 heavy, 1 browser (1 GB);
 *  - governor-braked host defers with runAfter, other hosts proceed,
 *    and a deferral is not a stall;
 *  - manager affinity (family/host/actor/cache/governor locality),
 *    lease heartbeat, registry in plan.workers + supervisor summary;
 *  - step budgets recon 8 / test 12 / verify 16, token slice reserved
 *    at spawn, slice-exhausted partial review requeues smaller;
 *  - retire accepted / idle-empty / stall-empty-2 / repeat, every
 *    requeue a fresh generation;
 *  - pool workers cannot spawn in non-stop (manager spawns), family
 *    tool allowlists bind them, normal-chat spawn tools unchanged.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

process.env.ADMIN_EMAILS = 'pool-admin@example.com';
process.env.AI_CONTEXT_TOKENS = '1000000';
const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signup, signupAdmin } = t;
const { emptyPlan, generateIntents, transitionIntent } = await import('../src/services/huntPlan.js');
const {
  POOL_CAPS, STEP_BUDGETS, desiredWorkers, planPoolAssignments,
  registerWorker, heartbeatWorker, retireWorker, poolSummary,
  decideRetire, applyWorkerResultToPool, nextGeneration,
  tokenSliceForIntent, smallerSlice, laneForIntent, governorHeadroomFor,
} = await import('../src/services/huntPool.js');
const { supervisorSummary, specialistForIntent } = await import('../src/services/huntSupervisor.js');
const { buildTools, workerToolAllowlist, toolsForPoolWorker } = await import('../src/services/tools.js');
const { browserSlotStatus } = await import('../src/services/browser.js');
const { heavySlotStatus } = await import('../src/services/sandbox.js');
const { spawnSubagent, runSubagent } = await import('../src/services/agent.js');
const { runMetered } = await import('../src/services/metering.js');
const { Job } = await import('../src/db/models/ops.js');
const { addOwnedAsset } = await import('../src/services/scope.js');
const { loadGraph, withHuntGraph } = await import('../src/services/huntGraph.js');

const newChat = async (token) => (await request.post('/v1/chats').set(auth(token)).send({})).body.id;
let hunter;

function planWithLeads(leads) {
  const plan = emptyPlan();
  generateIntents({ boardLeads: leads }, { plan });
  return plan;
}
const lead = (id, host, extra = {}) => ({
  id, title: `Lead ${id}`, hypothesis: `hypothesis ${id}`,
  target: `https://${host}/x`, status: 'open', severityGuess: 'high', ...extra,
});

// ---- desired workers: the clamp -------------------------------------------

test('caps: desired clamps by queued/budget/governor/RAM, hard <=3 on 1GB', () => {
  assert.equal(POOL_CAPS.maxWorkers, 3);
  assert.equal(POOL_CAPS.maxHeavy, 1);
  assert.equal(POOL_CAPS.maxBrowser, 1);
  assert.equal(browserSlotStatus().maxConcurrent, 1, 'one browser at a time');
  assert.ok(heavySlotStatus().maxConcurrent >= 1, 'heavy slot exists (sandbox serialises)');

  // Queued work is the ceiling when everything else is plentiful.
  assert.equal(desiredWorkers({ assignable: 1 }).desired, 1);
  assert.equal(desiredWorkers({ assignable: 9 }).desired, 3, 'hard cap 3 even with 9 queued');
  assert.equal(desiredWorkers({ assignable: 0 }).desired, 0);
  // Budget pacing: ~one worker per minimum slice (12k, Cycle 16),
  // 0 below a minimum slice.
  assert.equal(desiredWorkers({
    assignable: 9, reservations: { workers: 13000, verify: 0 },
  }).desired, 1);
  assert.equal(desiredWorkers({
    assignable: 9, reservations: { workers: 36000, verify: 0 },
  }).desired, 3);
  assert.equal(desiredWorkers({
    assignable: 9, reservations: { workers: 1000, verify: 0 },
  }).desired, 0, 'below minimum slice: no worker (supervisor pauses)');
  // Governor headroom scales the pool down, never to a stall while
  // assignable work exists.
  assert.equal(desiredWorkers({ assignable: 9, governorHeadroom: 0.1 }).desired, 1);
  assert.equal(desiredWorkers({ assignable: 9, governorHeadroom: 0.5 }).desired, 2);
  assert.equal(desiredWorkers({ assignable: 9, governorHeadroom: 0 }).desired, 1);
  // RAM on the 1 GB box.
  assert.equal(desiredWorkers({ assignable: 9, ramFreeMb: 600, ramTotalMb: 1024 }).desired, 3);
  assert.equal(desiredWorkers({ assignable: 9, ramFreeMb: 260, ramTotalMb: 1024 }).desired, 2);
  assert.equal(desiredWorkers({ assignable: 9, ramFreeMb: 160, ramTotalMb: 1024 }).desired, 1);
  assert.equal(desiredWorkers({ assignable: 9, ramFreeMb: 60, ramTotalMb: 1024 }).desired, 1,
    'measured-low RAM still runs one LLM worker, heavy/browser caps protect the box');
  // Existing per-user cap + in-flight accounting.
  const capped = desiredWorkers({ assignable: 9, perUserCap: 3, inFlight: 2, userInFlight: 3 });
  assert.equal(capped.desired, 3);
  assert.equal(capped.spawnSlots, 0, 'per-user cap already full');
  assert.equal(desiredWorkers({ assignable: 9, inFlight: 3 }).spawnSlots, 0);
  assert.equal(desiredWorkers({ assignable: 9, perUserCap: 2 }).desired, 2);
});

test('step budgets + lanes + slices', () => {
  assert.deepEqual({ ...STEP_BUDGETS }, { recon: 8, test: 12, verify: 16 });
  assert.equal(laneForIntent({ kind: 'recon-widen' }), 'recon');
  assert.equal(laneForIntent({ kind: 'lead' }), 'test');
  assert.equal(laneForIntent({ kind: 'verify' }), 'verify');
  assert.equal(laneForIntent({ kind: 'blind' }), 'verify');
  assert.equal(laneForIntent({ kind: 'chain' }), 'verify');
  // Slice = estimate, paced by reservation/desired, floored at minimum.
  assert.equal(tokenSliceForIntent({ kind: 'lead', estTokens: 5000 }), 12000, 'floored at prompt-realistic minimum');
  // Cycle 16 slice floor 12000: prompt+schemas+testing+summary.
  assert.equal(tokenSliceForIntent(
    { kind: 'lead', estTokens: 8000 },
    { reservations: { workers: 9000, verify: 0 }, desired: 3 },
  ), 12000);
  assert.equal(tokenSliceForIntent(
    { kind: 'verify', estTokens: 6000 },
    { reservations: { workers: 99999, verify: 2000 }, desired: 1 },
  ), 12000, 'verify work paces against the verify reservation, floored');
  assert.ok(smallerSlice(20000) < 20000, 'requeue slice is smaller');
  assert.equal(smallerSlice(20000), 12000);
  assert.equal(smallerSlice(12000), 8000, 'smaller floor still covers prompt+round');
});

// ---- assignment planning ----------------------------------------------------

test('braked host defers with runAfter, other hosts proceed, not a stall', () => {
  const plan = planWithLeads([lead('b1', 'braked.example.com'), lead('b2', 'free.example.com')]);
  const until = new Date(Date.now() + 60_000).toISOString();
  const choice = planPoolAssignments(plan, {
    brakedHosts: { 'braked.example.com': until },
    governor: { hosts: { 'braked.example.com': { tokens: 0, blockedUntil: Date.now() + 60_000 } } },
    familyForIntent: (i) => specialistForIntent(i) ?? 'general',
  });
  assert.equal(choice.assign.length, 1, 'free host assigned');
  assert.match(choice.assign[0].intent.anchors[0], /free\.example\.com/);
  assert.equal(choice.deferred.length, 1);
  assert.equal(choice.deferred[0].host, 'braked.example.com');
  assert.equal(choice.deferred[0].runAfter, until, 'defer carries runAfter');
  assert.equal(choice.deferred[0].stall, false, 'deferral is not a stall');
  assert.equal(choice.assign[0].freshContext, true);
  assert.ok(choice.assign[0].tokenSlice >= POOL_CAPS.minSliceTokens, 'slice reserved at spawn');
  assert.equal(choice.assign[0].stepBudget, STEP_BUDGETS.test);
  assert.equal(choice.assign[0].generation, 1);
  assert.ok(choice.desired.desired >= 1);
  assert.ok(choice.pool, 'pool status in assignment decision');
});

test('heavy/browser lanes cap at one; affinity orders same family/host first', () => {
  const plan = emptyPlan();
  generateIntents({
    proposedIntents: [
      {
        kind: 'lead', title: 'Nuclei sweep A', anchors: ['https://a.example.com/'],
        mutation: 'run nuclei templates against a', family: 'injection',
      },
      {
        kind: 'lead', title: 'Nuclei sweep B', anchors: ['https://b.example.com/'],
        mutation: 'run nuclei templates against b', family: 'injection',
      },
      {
        kind: 'lead', title: 'Browser DOM check A', anchors: ['https://a.example.com/'],
        mutation: 'browser dom xss check on a', family: 'xss',
      },
      {
        kind: 'lead', title: 'Browser DOM check B', anchors: ['https://b.example.com/'],
        mutation: 'browser dom xss check on b', family: 'xss',
      },
    ],
  }, { plan });
  const choice = planPoolAssignments(plan, {
    familyForIntent: (i) => specialistForIntent(i) ?? 'general',
  });
  const heavy = choice.assign.filter((d) => d.resource.heavy);
  const browser = choice.assign.filter((d) => d.resource.browser);
  assert.ok(heavy.length <= 1, `at most one heavy worker, got ${heavy.length}`);
  assert.ok(browser.length <= 1, `at most one browser worker, got ${browser.length}`);
  assert.ok(choice.skipped.some((s) => s.reason === 'heavy-cap' || s.reason === 'browser-cap'),
    'resource-capped work skips to next tick, not a stall');

  // Affinity: prior accepted injection work on a.example.com + cache
  // locality pulls the a.example.com injection intent ahead of an
  // equal-priority intent on a cold host.
  const plan2 = planWithLeads([
    lead('cold', 'cold.example.com', { family: 'injection' }),
    lead('warm', 'a.example.com', { family: 'injection' }),
  ]);
  registerWorker(plan2, {
    intentId: 'old-intent', family: 'injection', host: 'a.example.com',
    actor: 'unauth', lane: 'test', generation: 1, stepBudget: 12, tokenSlice: 5000,
  }, { jobId: 'old-job' });
  retireWorker(plan2, 'old-job', { reason: 'accepted', verdict: 'accept', cacheHosts: ['a.example.com'] });
  const choice2 = planPoolAssignments(plan2, {
    cacheHosts: ['a.example.com'],
    governor: { hosts: { 'a.example.com': { tokens: 30, blockedUntil: 0 } } },
    familyForIntent: () => 'injection',
  });
  assert.match(choice2.assign[0].intent.anchors[0], /a\.example\.com/,
    'affinity (family/host/cache/governor locality) assigns warm host first');
  assert.ok(choice2.assign[0].affinityScore > 0);
  assert.ok(choice2.assign[0].affinityReasons.length > 0);
  assert.ok(governorHeadroomFor(
    { hosts: { 'a.example.com': { tokens: 15, blockedUntil: 0 } } },
    ['a.example.com'],
  ) === 0.5);
});

// ---- registry / retire / fresh generation -----------------------------------

test('registry: heartbeat lease, retire reasons, fresh generation, summary', () => {
  const plan = planWithLeads([lead('b1', 'a.example.com')]);
  const intent = Object.values(plan.intents)[0];
  const choice = planPoolAssignments(plan, { familyForIntent: () => 'recon' });
  const descriptor = choice.assign[0];
  const worker = registerWorker(plan, descriptor, { jobId: 'job-1' });
  assert.equal(worker.status, 'queued');
  assert.equal(worker.generation, 1);
  assert.ok(worker.leaseUntil && worker.heartbeatAt && worker.spawnReason);
  assert.equal(poolSummary(plan).active, 1);
  assert.equal(poolSummary(plan).reservedTokens, descriptor.tokenSlice);
  assert.equal(supervisorSummary(plan).pool.active, 1, 'pool status in supervisor state');

  const before = worker.leaseUntil;
  heartbeatWorker(plan, 'job-1', {
    at: new Date(Date.now() + 60_000).toISOString(),
    status: 'running', tokensUsed: 1200, stepsUsed: 3, toolCalls: 2,
    cacheHosts: ['a.example.com'],
  });
  assert.equal(plan.workers['job-1'].status, 'running');
  assert.ok(plan.workers['job-1'].leaseUntil > before, 'heartbeat extends lease');
  assert.equal(plan.workers['job-1'].tokensUsed, 1200);

  // Accepted retires with no requeue.
  const accepted = decideRetire({
    worker: plan.workers['job-1'],
    result: { summary: 'tested', tested: true, toolCalls: 2, tokensUsed: 1200 },
    review: { verdict: 'accept', codes: [] },
  });
  assert.equal(accepted.reason, 'accepted');
  assert.equal(accepted.requeue, null);

  // Slice-exhausted partial review requeues smaller, fresh generation.
  const sliced = decideRetire({
    worker: plan.workers['job-1'],
    result: {
      summary: 'partial', tested: true, toolCalls: 4,
      tokensUsed: descriptor.tokenSlice, tokenSlice: descriptor.tokenSlice,
      sliceExhausted: true,
    },
    review: { verdict: 'reject-requeue', codes: ['untested'] },
  });
  assert.equal(sliced.reason, 'slice-exhausted');
  assert.equal(sliced.requeue.partialReview, true);
  assert.equal(sliced.requeue.freshGeneration, true);
  assert.ok(sliced.requeue.tokenSlice < descriptor.tokenSlice, 'smaller slice');

  // Apply: intent queued again with smaller estimate + pool brief note,
  // worker retired, next spawn is generation 2.
  transitionIntent(plan, intent.id, 'assigned', { assignee: 'worker' });
  transitionIntent(plan, intent.id, 'running', {});
  transitionIntent(plan, intent.id, 'review', {
    result: { outcome: 'partial', summary: 'partial', evidenceRefs: [] },
  });
  transitionIntent(plan, intent.id, 'rejected', { reason: 'slice exhausted partial' });
  transitionIntent(plan, intent.id, 'requeued', { reason: 'requeue smaller' });
  transitionIntent(plan, intent.id, 'queued', { reason: 'queued fresh generation' });
  const estBefore = intent.estTokens;
  const applied = applyWorkerResultToPool(plan, {
    jobId: 'job-1', intentId: intent.id, summary: 'partial', tested: true,
    toolCalls: 4, tokensUsed: descriptor.tokenSlice,
    tokenSlice: descriptor.tokenSlice, sliceExhausted: true, outcome: 'partial',
  }, { verdict: 'reject-requeue', codes: ['untested'] });
  assert.equal(applied.applied, true);
  assert.equal(plan.workers['job-1'].status, 'retired');
  assert.equal(plan.workers['job-1'].retireReason, 'slice-exhausted');
  assert.ok(intent.estTokens <= estBefore, 'intent estimate never grows on slice requeue (slice floor may exceed est)');
  assert.match(intent.briefDelta, /Pool:/);
  assert.equal(nextGeneration(plan, intent.id), 2, 'fresh generation on requeue');
  const choice2 = planPoolAssignments(plan, { familyForIntent: () => 'recon' });
  assert.equal(choice2.assign[0].generation, 2);
  assert.ok(choice2.assign[0].tokenSlice < descriptor.tokenSlice,
    'fresh generation reserves the smaller slice');
});

test('retire: idle-empty, stall-empty-2, repeat', () => {
  const stale = new Date(Date.now() - 20 * 60_000).toISOString();
  const idle = decideRetire({
    worker: {
      id: 'w1', status: 'running', toolCalls: 0, heartbeatAt: stale, generation: 1,
    },
    jobStatus: 'queued',
  });
  assert.equal(idle.reason, 'idle-empty');
  assert.equal(idle.requeue.freshGeneration, true);

  const empty2 = decideRetire({
    worker: { id: 'w2', status: 'running', generation: 2, emptyCount: 1 },
    result: { summary: '', tested: false, toolCalls: 0, emptyReplies: 2 },
    review: { verdict: 'reject-requeue', codes: ['empty'] },
    history: [{ retireReason: 'stall-empty-2', emptyCount: 2 }],
  });
  assert.equal(empty2.reason, 'stall-empty-2');

  const repeat = decideRetire({
    worker: { id: 'w3', status: 'running', generation: 1, tokenSlice: 5000 },
    result: {
      summary: 'looped', tested: true, toolCalls: 8, tokensUsed: 3000,
      repeatStats: { repeatRatio: 0.8, repeatCalls: 6 },
    },
    review: { verdict: 'reject-requeue', codes: ['waste'] },
  });
  assert.equal(repeat.reason, 'repeat');
  assert.equal(repeat.requeue.smaller, true);
});

// ---- tool allowlists / spawn rules -------------------------------------------

test('allowlists: family tools only, never spawn/gates/submission', () => {
  const recon = workerToolAllowlist({ family: 'recon', kind: 'recon-widen' });
  assert.ok(recon.has('subdomain_enum') && recon.has('analyze_js'));
  assert.ok(!recon.has('browser_open'), 'recon lane has no browser');
  const auth = workerToolAllowlist({ family: 'auth', kind: 'authz-cell' });
  assert.ok(auth.has('differential_test') && auth.has('authz_matrix'));
  const report = workerToolAllowlist({ family: 'general', kind: 'report' });
  assert.ok(report.has('write_report'), 'report intent may write the report');
  assert.ok(!workerToolAllowlist({ family: 'general', kind: 'lead' }).has('write_report'));
  for (const family of ['recon', 'auth', 'injection', 'logic', 'headers', 'cloud', 'api', 'general']) {
    const allowed = workerToolAllowlist({ family, kind: 'lead' });
    for (const banned of ['spawn_subagent', 'spawn_specialist', 'request_approval',
      'request_vault_secret', 'submit_platform_report', 'install_tool', 'hunt_complete']) {
      assert.ok(!allowed.has(banned), `${family} must not carry ${banned}`);
    }
  }
  const fakeTools = [{ name: 'http_fetch' }, { name: 'spawn_subagent' }, { name: 'browser_open' }];
  assert.deepEqual(
    toolsForPoolWorker(fakeTools, { family: 'recon' }).map((x) => x.name),
    ['http_fetch'],
  );
});

test('setup: hunter + owned asset', async () => {
  await signupAdmin('Pool Admin', 'pool-admin@example.com');
  hunter = await signup('Pool Hunter');
  await addOwnedAsset(hunter.user.id, { identifier: '127.0.0.1' });
});

test('workers-no-spawn nonstop; normal chat spawn tools unchanged', async () => {
  const chatId = await newChat(hunter.token);
  // Normal chat: spawn tools present (unchanged behaviour).
  const normal = buildTools({ userId: hunter.user.id, chatId, job: { _id: new mongoose.Types.ObjectId(), payload: {}, depth: 0 } });
  assert.ok(normal.some((x) => x.name === 'spawn_subagent'), 'normal chat keeps spawn_subagent');
  assert.ok(normal.some((x) => x.name === 'spawn_specialist'), 'normal chat keeps spawn_specialist');
  // Non-stop parent job: handler refuses even if called directly.
  const nonStopTools = buildTools({
    userId: hunter.user.id, chatId,
    job: { _id: new mongoose.Types.ObjectId(), payload: { nonStop: true }, depth: 0 },
  });
  const spawn = nonStopTools.find((x) => x.name === 'spawn_subagent');
  const refused = await spawn.handler({ title: 'x', brief: 'y' }, {});
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'manager_spawns_only');
  const refusedSpec = await nonStopTools.find((x) => x.name === 'spawn_specialist')
    .handler({ family: 'recon' }, {});
  assert.equal(refusedSpec.code, 'manager_spawns_only');
  // Pool worker job: same refusal.
  const workerTools = buildTools({
    userId: hunter.user.id, chatId,
    job: { _id: new mongoose.Types.ObjectId(), payload: { nonStop: true, worker: { pool: true, family: 'recon' } }, depth: 1 },
  });
  const refusedWorker = await workerTools.find((x) => x.name === 'spawn_subagent')
    .handler({ title: 'x', brief: 'y' }, {});
  assert.equal(refusedWorker.code, 'manager_spawns_only');
});

test('pool spawn: payload descriptor, cap 3, slice-exhausted partial delivery', async () => {
  const chatId = await newChat(hunter.token);
  const parentId = new mongoose.Types.ObjectId();
  const descriptor = (n) => ({
    intentId: `intent-pool-${n}`, family: 'general', host: '127.0.0.1',
    actor: 'unauth', lane: 'test', generation: 1, stepBudget: 12,
    tokenSlice: 5000, resource: { heavy: false, browser: false },
    affinityScore: 1, affinityReasons: ['cache-locality'],
    spawnReason: 'manager pool test', leaseUntil: new Date(Date.now() + 600_000).toISOString(),
    freshContext: true,
  });
  const kids = [];
  for (let n = 1; n <= 3; n += 1) {
    kids.push(await spawnSubagent(hunter.user.id, {
      chatId, parentJobId: parentId, title: `Pool worker ${n}`,
      brief: 'pool cap probe', depth: 1, intentId: `intent-pool-${n}`,
    }, { pool: descriptor(n) }));
  }
  assert.equal(kids[0].payload.nonStop, true);
  assert.equal(kids[0].payload.worker.pool, true);
  assert.equal(kids[0].payload.worker.freshContext, true);
  assert.equal(kids[0].payload.worker.tokenSlice, 5000, 'slice reserved in payload');
  assert.equal(kids[0].payload.worker.stepBudget, 12);
  await assert.rejects(
    () => spawnSubagent(hunter.user.id, {
      chatId, parentJobId: parentId, title: 'Pool worker 4',
      brief: 'one too many', depth: 1, intentId: 'intent-pool-4',
    }, { pool: descriptor(4) }),
    (err) => err.code === 'rate_limited',
    '4th concurrent pool worker refused (hard cap 3 / per-user cap)',
  );
  await Job.deleteMany({ _id: { $in: kids.map((k) => k._id) } });

  // Slice exhaustion: tiny slice, pre-call estimate refuses the call
  // before any spend (Cycle 16), partial result handed back.
  const parent = await Job.create({
    userId: hunter.user.id, kind: 'turn', chatId, title: 'Pool parent',
    payload: { chatId, nonStop: true }, status: 'waiting',
    waitingFor: { subagents: [] }, runAfter: new Date(Date.now() + 3600_000),
  });
  const child = await spawnSubagent(hunter.user.id, {
    chatId, parentJobId: parent._id, title: 'Supervisor: lead',
    brief: 'SUPERVISOR_INTENT intentId=intent-slice kind=lead playbook=- asset=http://127.0.0.1/target-page actor=unauth family=general cell=-\nTest the lead.',
    depth: 1, intentId: 'intent-slice',
  }, {
    pool: {
      intentId: 'intent-slice', family: 'general', host: '127.0.0.1',
      actor: 'unauth', lane: 'test', generation: 1, stepBudget: 12,
      tokenSlice: 100, resource: { heavy: false, browser: false },
      spawnReason: 'manager pool slice test',
      leaseUntil: new Date(Date.now() + 600_000).toISOString(), freshContext: true,
    },
  });
  // Registry entry like the supervisor writes after spawn.
  await withHuntGraph(hunter.user.id, chatId, (graph) => registerWorker(graph.plan, {
    intentId: 'intent-slice', family: 'general', host: '127.0.0.1',
    lane: 'test', generation: 1, stepBudget: 12, tokenSlice: 100,
    spawnReason: 'manager pool slice test',
  }, { jobId: child._id }));
  const freshChild = await Job.findById(child._id);
  const out = await runMetered(
    { userId: hunter.user.id, chatId, jobId: String(child._id), kind: 'subagent' },
    () => runSubagent(freshChild),
  );
  assert.equal(out.result.sliceExhausted, true, 'partial slice-exhausted result delivered');
  assert.equal(out.result.outcome, 'partial');
  assert.match(out.summary, /token slice exhausted/);
  assert.equal(out.result.generation, 1);
  const graph = await loadGraph(hunter.user.id, chatId);
  const registered = graph.plan.workers[String(child._id)];
  assert.ok(registered, 'worker in plan.workers registry');
  assert.ok(registered.heartbeatAt, 'heartbeat recorded');
  assert.equal(registered.tokensUsed, 0, 'pre-call bound: zero spend on a 100-token slice');
  await Job.deleteMany({ _id: { $in: [parent._id, child._id] } });
});

test('teardown', async () => {
  await t.teardown();
});
