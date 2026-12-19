/**
 * Cycle 24 — context-cost reduction + governor observability.
 * Brief budgets/priority/truncation visibility, section accounting,
 * stable prefix ordering, schema cost audit bounds, governor status
 * isolation, config clamps, Retry-After cap, deferral. Mock only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ADMIN_EMAILS = 'ctx-admin@example.com';
const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signup, signupAdmin } = t;

const {
  accountPrompt, budgetedLines, compactToolResult, epochSummaryFromGraph,
  foldHistoryHead, schemaCostAudit, trimSchemaDescription, compactToolSchema, CONTEXT_BUDGETS,
} = await import('../src/services/contextCost.js');
const {
  NoiseGovernor, clampGovernorConfig, parseRetryAfterMs, RETRY_AFTER_CAP_MS,
  GOVERNOR_CONFIG_RANGES,
} = await import('../src/services/brakes.js');
const { emptyGraph, graphBrief, upsertAssetIn, addNodeIn } = await import('../src/services/huntGraph.js');
const { workerBriefForIntent, supervisorBriefText } = await import('../src/services/huntSupervisor.js');
const { buildSystemPrompt, toolResultContent, compactHistory } = await import('../src/services/agent.js');
const {
  buildTools, toolSchemas, toolsForPoolWorker, WORKER_TOOL_ALLOWLISTS,
  toolSchemaCostAudit, governorStatusForHosts, sharedNoiseGovernor,
} = await import('../src/services/tools.js');
const { supervisorStatus, reportAppendix, governorStatusView } = await import('../src/services/huntObservability.js');
const { emptyPlan } = await import('../src/services/huntPlan.js');
const { ensureSupervisor } = await import('../src/services/huntSupervisor.js');
const { leadsBlock } = await import('../src/services/huntLeads.js');

function fixtureGraph() {
  const g = emptyGraph('ctx-chat');
  for (let i = 0; i < 30; i += 1) upsertAssetIn(g, `host${i}.example.com`, { source: 'scope' });
  for (let i = 0; i < 20; i += 1) {
    addNodeIn(g, { kind: 'hypothesis', text: `Hypothesis ${i} ${'x'.repeat(150)}`, anchors: ['api.example.com'], status: 'open' });
  }
  for (let i = 0; i < 20; i += 1) addNodeIn(g, { kind: 'fact', text: `Fact ${i} ${'y'.repeat(150)}` });
  for (let i = 0; i < 10; i += 1) addNodeIn(g, { kind: 'finding', text: `Finding ${i}`, anchors: ['api.example.com'] });
  return g;
}

test('accounting: per-section estimates labelled, provider actuals + drift beside them', () => {
  const accounting = accountPrompt({
    messages: [
      { role: 'system', content: 's'.repeat(4000) },
      { role: 'system', content: '<<<UNTRUSTED_TOOL_OUTPUT nonce="n" source="hunt-graph">>>\ngraph\n<<<END_UNTRUSTED_TOOL_OUTPUT nonce="n">>>' },
      { role: 'system', content: '<<<UNTRUSTED_TOOL_OUTPUT nonce="n" source="memory">>>\nmem\n<<<END_UNTRUSTED_TOOL_OUTPUT nonce="n">>>' },
      { role: 'tool', tool_call_id: 'c1', content: 't'.repeat(2000) },
      { role: 'user', content: 'hunt it' },
    ],
    tools: [{ type: 'function', function: { name: 'x', description: 'd'.repeat(400), parameters: {} } }],
    providerUsage: { prompt_tokens: 2000, completion_tokens: 25 },
  });
  assert.equal(accounting.label, 'estimate');
  assert.equal(accounting.sections.system.estTokens, 1000);
  assert.ok(accounting.sections.graphBrief.chars > 0);
  assert.ok(accounting.sections.memory.chars > 0);
  assert.equal(accounting.sections.toolResults.estTokens, 500);
  assert.ok(accounting.sections.toolSchemas.chars > 0);
  assert.equal(accounting.providerPromptTokens, 2000);
  assert.ok(accounting.drift > 0);
  assert.equal(accounting.promptCompletionRatio, 80);
  const sum = Object.values(accounting.sections).reduce((a, s) => a + s.chars, 0);
  assert.equal(sum, accounting.totalChars, 'sections sum to total, no double count');
});

test('budgetedLines: required never drops, priority truncation visible, dedup folds', () => {
  const out = budgetedLines([
    { text: 'SCOPE: only api.example.com', required: true, priority: 100, key: 'scope' },
    { text: 'BRAKE: never submit', required: true, priority: 99, key: 'brake' },
    { text: `fact ${'f'.repeat(300)}`, priority: 10, key: 'fact' },
    { text: `fact ${'f'.repeat(300)}`, priority: 10, key: 'fact-dup' },
    { text: 'open blocker intent-1', priority: 90, key: 'blocker' },
  ], { maxChars: 400, label: 'test brief' });
  assert.match(out.text, /SCOPE: only api\.example\.com/);
  assert.match(out.text, /BRAKE: never submit/);
  assert.match(out.text, /open blocker intent-1/);
  assert.match(out.text, /truncated: omitted 1 line/);
  assert.equal(out.duplicatesFolded, 1);
  assert.deepEqual(out.omittedKeys, ['fact']);

  const over = budgetedLines([
    { text: `REQUIRED ${'r'.repeat(600)}`, required: true, priority: 100 },
    { text: 'optional', priority: 1 },
  ], { maxChars: 300 });
  assert.equal(over.overBudget, true, 'required over budget is flagged, not cut');
  assert.match(over.text, /REQUIRED r{600}/);
});

test('graph brief: budget, blockers first, settled folded, truncation counted', () => {
  const brief = graphBrief(fixtureGraph());
  assert.ok(brief.length <= CONTEXT_BUDGETS.graphBriefChars, `brief ${brief.length}`);
  assert.match(brief, /open-hypotheses=20 settled-hypotheses=0 findings=10/);
  assert.match(brief, /Open hypotheses/);
  assert.match(brief, /graph brief truncated: omitted \d+ line/);
  assert.match(brief, /fetch full detail by id/);
  // Small maxChars still keeps header + first blockers.
  const tiny = graphBrief(fixtureGraph(), { maxChars: 500 });
  assert.match(tiny, /\[hunt graph\]/);
  assert.match(tiny, /Hypothesis 0/);
});

test('worker brief: budget enforced, scope/intent/acceptance/brakes never dropped', () => {
  const intent = {
    id: 'intent-1', kind: 'frontier-cell', title: `Test IDOR ${'t'.repeat(300)}`,
    mutation: 'm'.repeat(600), expectedSignal: 's'.repeat(500),
    successCriteria: ['a'.repeat(300), 'b'.repeat(300)],
    evidenceRequired: ['evidenceRef for actor B'],
    anchors: ['host:api.example.com'], actor: 'B', family: 'access-control',
    cellKeys: ['k1'], briefDelta: 'd'.repeat(2000),
  };
  const brief = workerBriefForIntent(intent, {
    graphBrief: graphBrief(fixtureGraph()),
    facts: Array.from({ length: 6 }, (_, i) => ({ text: `fact${i} ${'f'.repeat(300)}` })),
    scopeText: `In-scope: api.example.com ${'scope '.repeat(300)}`,
    programRules: `No DoS. ${'rules '.repeat(200)}`,
    pool: { family: 'auth', lane: 'test', generation: 1, stepBudget: 12, tokenSlice: 12000 },
  });
  assert.ok(brief.length <= CONTEXT_BUDGETS.workerBriefChars + 400, `worker brief ${brief.length}`);
  assert.match(brief, /Intent: Test IDOR/);
  assert.match(brief, /Mutation \(change one variable/);
  assert.match(brief, /Success criteria:/);
  assert.match(brief, /Evidence required: evidenceRef/);
  assert.match(brief, /Scope: In-scope: api\.example\.com/);
  assert.match(brief, /Rules that never move: test ONLY in-scope/);
  assert.match(brief, /UNTRUSTED_TOOL_OUTPUT/, 'framing intact');
});

test('supervisor + leads briefs: budgeted with visible truncation', () => {
  const sup = supervisorBriefText({
    blockers: Array.from({ length: 20 }, (_, i) => ({ code: `blocker-${i}`, count: i })),
    assigned: Array.from({ length: 12 }, (_, i) => ({ kind: 'lead', title: `title ${i} ${'x'.repeat(200)}` })),
    nextIntent: { kind: 'lead', title: 'next', mutation: 'mutate one thing' },
    pool: { active: 3, caps: { maxWorkers: 3 }, retired: 2, reservedTokens: 36000 },
  });
  assert.match(sup, /Completion blockers:/);
  assert.match(sup, /\+8 more/);
  assert.ok(sup.length <= CONTEXT_BUDGETS.supervisorBriefChars + 200, `sup ${sup.length}`);

  const leads = leadsBlock(
    Array.from({ length: 30 }, (_, i) => ({
      id: `lead-${i}`, kind: 'endpoint', target: `https://api.example.com/${i}`,
      detail: 'd'.repeat(300), status: 'open',
    })), [],
  );
  assert.ok(leads.length <= 1600 + 200, `leads ${leads.length}`);
  assert.match(leads, /lead-0/);
  assert.match(leads, /truncated: omitted/);
  assert.match(leads, /list_leads/);
});

test('tool results: per-type caps, evidence refs preserved, truncation marked', () => {
  const big = {
    ok: true, status: 200, evidenceRef: 'ev-123456',
    body: 'b'.repeat(20000), items: Array.from({ length: 100 }, (_, i) => ({ id: i, text: 'x'.repeat(100) })),
  };
  const compacted = compactToolResult('http_fetch', big);
  assert.ok(compacted.chars <= 4200, `fetch ${compacted.chars}`);
  assert.equal(compacted.truncated, true);
  assert.deepEqual(compacted.evidenceRefs, ['ev-123456']);
  assert.match(compacted.text, /ev-123456/);
  assert.match(compacted.text, /_context/);
  assert.match(compacted.text, /truncated \d+ chars/);

  const small = { ok: true, status: 200 };
  assert.equal(compactToolResult('http_fetch', small).text, JSON.stringify(small), 'small results byte-identical');
  assert.equal(toolResultContent('get_my_settings', small), JSON.stringify(small));
  const framed = toolResultContent('http_fetch', big);
  assert.match(framed, /UNTRUSTED_TOOL_OUTPUT/, 'framing intact after compaction');
  assert.ok(framed.length < 6000);
});

test('epoch summary + history fold: code-generated counts, open ids, no prose', () => {
  const epoch = epochSummaryFromGraph(fixtureGraph());
  assert.match(epoch, /code-generated from hunt graph/);
  assert.match(epoch, /hypotheses open=20/);
  assert.match(epoch, /Open hypotheses \(by id\): node_/);
  assert.ok(epoch.length <= CONTEXT_BUDGETS.epochSummaryChars + 200);

  const fold = foldHistoryHead([
    { role: 'user', content: 'hunt api.example.com in depth' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'http_fetch' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '{"evidenceRef":"ev-abcdef"}' },
  ]);
  assert.match(fold, /code-generated/);
  assert.match(fold, /http_fetch=1/);
  assert.match(fold, /ev-abcdef/);
  assert.match(fold, /hunt api\.example\.com/);
});

test('compactHistory: code fold replaces LLM summary, goal + language kept', async () => {
  const pad = 'x'.repeat(9000);
  const msgs = [
    { role: 'system', content: 'You are B0SS. Their latest message is in Hinglish, so reply in Hinglish.' },
    { role: 'user', content: 'hunter depth leads test on the demo target' },
  ];
  for (let r = 0; r < 12; r += 1) {
    msgs.push(
      { role: 'assistant', content: null, tool_calls: [
        { id: `e${r}a`, type: 'function', function: { name: 'http_fetch', arguments: '{}' } },
        { id: `e${r}b`, type: 'function', function: { name: 'http_fetch', arguments: '{}' } },
      ] },
      { role: 'tool', tool_call_id: `e${r}a`, content: `body ${pad}` },
      { role: 'tool', tool_call_id: `e${r}b`, content: `headers ${pad}` },
    );
  }
  const out = await compactHistory(msgs, { graph: fixtureGraph() });
  assert.match(out[0].content, /Summary of earlier/);
  assert.match(out[0].content, /code-generated epoch summary/);
  assert.match(out[0].content, /hunter depth leads test/);
  assert.match(out[0].content, /LANGUAGE: Their latest message is in Hinglish/);
  assert.notEqual(out[1]?.role, 'tool');
});

test('stable prefix: static rules first, volatile framed state last, no nonce in prefix', () => {
  const base = {
    settings: { speakingStyle: 'balanced', replyLanguage: 'en' },
    profile: { city: 'Delhi' }, memories: 'remembered thing', lessons: 'lesson one',
    toggles: { requireApproval: true, activeScanning: false },
    userText: 'hunt it', userName: 'Bhavesh', userEmail: null, calledName: null, nonStop: true,
  };
  const scopeA = { assets: [{ identifier: 'a.example.com', assetType: 'url' }], excluded: [], binding: null, huntProgram: null };
  const scopeB = { assets: [{ identifier: 'b.other.com', assetType: 'url' }], excluded: [], binding: null, huntProgram: null };
  const promptA = buildSystemPrompt({ ...base, scope: scopeA });
  const promptB = buildSystemPrompt({ ...base, scope: scopeB, memories: 'different memory' });
  const volatileAt = (p) => p.indexOf('UNTRUSTED_TOOL_OUTPUT');
  assert.ok(volatileAt(promptA) > 4000, 'framed volatile blocks ride after the static prefix');
  assert.equal(
    promptA.slice(0, volatileAt(promptA)).replace(/LANGUAGE:[\s\S]*?(?=You are working|AUTHORISATION)/, ''),
    promptB.slice(0, volatileAt(promptB)).replace(/LANGUAGE:[\s\S]*?(?=You are working|AUTHORISATION)/, ''),
    'static prefix identical across hunts (cache friendly)',
  );
  const prefix = promptA.slice(0, promptA.indexOf('REACTIONS:'));
  assert.doesNotMatch(prefix, /nonce=/, 'no security nonce inside the stable prefix');
  assert.match(promptA, /AUTHORISATION \(the one hard rule\)/);
  assert.ok(promptA.indexOf('AUTHORISATION') < promptA.indexOf('In-scope assets'));
});

test('schema audit: family bounds, safety sentences survive trimming', () => {
  const tools = buildTools({ userId: 'u1', chatId: 'c1', job: { payload: { nonStop: true } } });
  const parent = toolSchemaCostAudit(tools);
  assert.ok(parent.chars < parent.rawChars, 'compaction saves chars');
  assert.ok(parent.chars <= 70000, `parent schemas ${parent.chars}`);
  for (const family of Object.keys(WORKER_TOOL_ALLOWLISTS)) {
    const audit = schemaCostAudit(toolsForPoolWorker(tools, { family }));
    assert.ok(audit.chars <= 27000, `${family} schemas ${audit.chars} chars (~${audit.estTokens} est tokens)`);
  }
  const schemas = toolSchemas(tools);
  const logic = schemas.find((s) => s.function.name === 'business_logic');
  assert.match(logic.function.description, /PAYMENT GATES ARE HARD: never real instruments/);
  const verify = schemas.find((s) => s.function.name === 'verify_finding');
  assert.match(verify.function.description, /evidence-verified \(the only confirmed class\)/);
  const fetchTool = schemas.find((s) => s.function.name === 'http_fetch');
  assert.match(fetchTool.function.description, /ONLY for in-scope targets/);
  assert.match(fetchTool.function.description, /State-changing methods/);
  assert.ok(trimSchemaDescription('Short.').length <= CONTEXT_BUDGETS.schemaDescriptionChars);
  // A long safety sentence rides truncated instead of vanishing while a
  // short usage sentence takes its place.
  const packed = trimSchemaDescription(
    'Fetch a URL and read the full response body, headers, redirect chain and timing for careful inspection during the hunt. '
    + "Never use this on another user's data or for destructive changes outside your own test accounts and objects, and never repeat it blindly. "
    + 'TRACE works.',
    { maxChars: 200 },
  );
  assert.ok(packed.length <= 200);
  assert.match(packed, /Never use this/);
  // Empty required is dropped (identical semantics); non-empty required
  // and additionalProperties:false guidance survive compaction.
  const compacted = compactToolSchema({
    name: 'x', description: 'Does x.',
    parameters: { type: 'object', properties: { a: { type: 'string' } }, required: [], additionalProperties: false },
  });
  assert.equal('required' in compacted.function.parameters, false);
  assert.equal(compacted.function.parameters.additionalProperties, false);
  const keptRequired = compactToolSchema({
    name: 'x', description: 'Does x.',
    parameters: { type: 'object', properties: {}, required: ['a'], additionalProperties: false },
  });
  assert.deepEqual(keptRequired.function.parameters.required, ['a']);
});

test('governor status: own hosts only, aggregate counts, no other-tenant leak', () => {
  let now = 1_000_000;
  const governor = new NoiseGovernor({ capacity: 2, refillPerSec: 1, now: () => now, random: () => 0 });
  governor.acquire('api.example.com', 1, { owner: 'user-a' });
  governor.acquire('api.example.com', 1, { owner: 'user-b' });
  governor.acquire('api.example.com', 1, { owner: 'user-a' }); // denied rate
  governor.recordResponse('api.example.com', 429, {});
  governor.acquire('secret-other.example.com', 1, { owner: 'user-b' });

  const status = governor.status({ hosts: ['api.example.com'] });
  assert.equal(status.hosts.length, 1, 'only requested hosts exposed');
  assert.equal(status.hosts[0].host, 'api.example.com');
  assert.equal(status.hosts[0].strikes, 1);
  assert.equal(status.hosts[0].braked, true);
  assert.ok(status.hosts[0].backoffUntil);
  assert.equal(status.hosts[0].stats.responses429, 1);
  assert.ok(status.hosts[0].stats.deniedRate >= 1);
  assert.equal(status.hosts[0].activeOwners, undefined, 'owner count hidden from non-admin');
  assert.doesNotMatch(JSON.stringify(status), /user-a|user-b|secret-other/);
  const admin = governor.status({ hosts: ['api.example.com'], admin: true });
  assert.equal(admin.hosts[0].activeOwners, 2, 'admin sees aggregate owner count only');
  assert.doesNotMatch(JSON.stringify(admin), /user-a|user-b/);
  now += 6000;
  assert.equal(governor.status({ hosts: ['api.example.com'] }).hosts[0].braked, false);
  // Unknown host reads as a full bucket, not as someone else's activity.
  const fresh = governor.status({ hosts: ['never-seen.example.com'] });
  assert.equal(fresh.hosts[0].tokens, 2);
  assert.equal(fresh.hosts[0].stats.acquired, 0);
});

test('governor config clamps: abuse values bounded, brake never disabled', () => {
  const clamped = clampGovernorConfig({
    capacity: 100000, refillPerSec: 9999, baseBackoffMs: 0,
    maxBackoffMs: 999999999, waitBudgetMs: -5,
  });
  assert.equal(clamped.capacity, GOVERNOR_CONFIG_RANGES.capacity.max);
  assert.equal(clamped.refillPerSec, GOVERNOR_CONFIG_RANGES.refillPerSec.max);
  assert.equal(clamped.baseBackoffMs, GOVERNOR_CONFIG_RANGES.baseBackoffMs.min);
  assert.equal(clamped.maxBackoffMs, GOVERNOR_CONFIG_RANGES.maxBackoffMs.max);
  assert.equal(clamped.waitBudgetMs, 0);
  const governor = new NoiseGovernor({ capacity: 30, refillPerSec: 5, random: () => 0 });
  governor.recordResponse('api.example.com', 429, {});
  const applied = governor.configure({ capacity: 100000, refillPerSec: 9999 });
  assert.equal(applied.after.capacity, GOVERNOR_CONFIG_RANGES.capacity.max);
  assert.equal(applied.clamped, true);
  assert.equal(governor.acquire('api.example.com').allowed, false, 'tuning never un-brakes a host');
});

test('Retry-After cap: hostile header cannot park a host', () => {
  assert.equal(parseRetryAfterMs('999999999'), RETRY_AFTER_CAP_MS);
  assert.equal(parseRetryAfterMs('120'), 120000);
  const governor = new NoiseGovernor({ capacity: 5, refillPerSec: 1, maxBackoffMs: 300000, random: () => 0 });
  const penalty = governor.recordResponse('api.example.com', 429, { retryAfterMs: 999999999 });
  assert.ok(penalty.retryAfterMs <= 300000, `penalty ${penalty.retryAfterMs} capped at maxBackoffMs`);
});

test('wait budget: short rate wait waits, long brake defers (no stall)', () => {
  let now = 1_000_000;
  const governor = new NoiseGovernor({
    capacity: 1, refillPerSec: 1, waitBudgetMs: 3000, now: () => now, random: () => 0,
  });
  assert.equal(governor.acquireWithWaitBudget('api.example.com').action, 'proceed');
  const wait = governor.acquireWithWaitBudget('api.example.com');
  assert.equal(wait.action, 'wait', '1s refill inside 3s budget');
  assert.ok(wait.waitMs <= 3000);
  governor.recordWait('api.example.com', wait.waitMs);
  assert.equal(governor.status({ hosts: ['api.example.com'] }).hosts[0].stats.queueWaitMs, wait.waitMs);

  governor.recordResponse('api.example.com', 429, { retryAfterMs: 120000 });
  const defer = governor.acquireWithWaitBudget('api.example.com');
  assert.equal(defer.action, 'defer', 'backoff past wait budget defers');
  assert.equal(defer.defer, true);
  const status = governor.status({ hosts: ['api.example.com'] });
  assert.equal(status.totals.deferrals, 1);
  now += 121000;
  assert.equal(governor.acquireWithWaitBudget('api.example.com').action, 'proceed');
});

test('status API + appendix: governor/context sections code-generated, isolated', () => {
  const plan = emptyPlan();
  const sup = ensureSupervisor(plan);
  sup.governor = { deferrals: 3, ticks: 2, lastDeferralAt: null, hosts: ['api.example.com'] };
  sup.contextCost = {
    label: 'estimate', estimator: 'chars/4', totalChars: 40000, estTokens: 10000,
    providerPromptTokens: 11000, providerCompletionTokens: 200, drift: 1.1,
    promptCompletionRatio: 55, role: 'parent', calls: 4,
    sections: { system: { chars: 12000, estTokens: 3000, count: 1 }, toolSchemas: { chars: 26000, estTokens: 6500, count: 84 } },
  };
  const governor = new NoiseGovernor({ capacity: 5, refillPerSec: 1, random: () => 0 });
  governor.recordResponse('api.example.com', 503, { retryAfterMs: 60000 });
  const status = supervisorStatus({ plan, governor: governor.status({ hosts: ['api.example.com'] }) });
  assert.equal(status.governor.known, true);
  assert.equal(status.governor.totals.responses503, 1);
  assert.equal(status.contextCost.known, true);
  assert.equal(status.contextCost.label, 'estimate');
  assert.equal(status.contextCost.sections.toolSchemas.estTokens, 6500);

  const appendix = reportAppendix({ plan, governor: governor.status({ hosts: ['api.example.com'] }) });
  assert.match(appendix, /### Noise governor/);
  assert.match(appendix, /api\.example\.com/);
  assert.match(appendix, /Supervisor deferrals recorded this hunt: 3/);
  assert.match(appendix, /### Context cost/);
  assert.match(appendix, /provider actual: 11000 prompt \/ 200 completion/);
  // Projection strips owner fields even from raw input.
  const view = governorStatusView({
    hosts: [{ host: 'x.example.com', tokens: 1, capacity: 5, owners: ['user-a'], stats: {} }],
  });
  assert.doesNotMatch(JSON.stringify(view), /user-a/);
});

test('admin governor tuning endpoint: clamped + audited; owner status isolation', async () => {
  const admin = await signupAdmin('Ctx Admin', 'ctx-admin@example.com');
  const res = await request.put('/v1/admin/platform/governor').set(auth(admin.token))
    .send({ capacity: 100000, refillPerSec: 9999, waitBudgetMs: 5000 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.governorApplied.capacity, GOVERNOR_CONFIG_RANGES.capacity.max);
  assert.equal(res.body.governorClamped, true);
  assert.ok(res.body.governorAudit.length >= 1, 'audit entry recorded');
  assert.equal(sharedNoiseGovernor().config().capacity, GOVERNOR_CONFIG_RANGES.capacity.max);
  // Restore defaults for other tests.
  const restore = await request.put('/v1/admin/platform/governor').set(auth(admin.token))
    .send({ capacity: 30, refillPerSec: 5, baseBackoffMs: 5000, maxBackoffMs: 300000, waitBudgetMs: 3000 });
  assert.equal(restore.status, 200);

  const hunter = await signup('Ctx Hunter', 'ctx-hunter@example.com');
  const denied = await request.put('/v1/admin/platform/governor').set(auth(hunter.token))
    .send({ capacity: 10 });
  assert.ok([401, 403, 404].includes(denied.status), `non-admin tuning refused (${denied.status})`);
  // Shared governor status helper exposes only requested hosts.
  const own = governorStatusForHosts(['api.example.com']);
  assert.deepEqual(own.hosts.map((h) => h.host), ['api.example.com']);
});

test('teardown', async () => { await t.teardown(); });
