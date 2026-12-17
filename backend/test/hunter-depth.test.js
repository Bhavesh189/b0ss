// Hunter-depth round (2026-12-07): a non-stop hunt must never stop early — it
// pauses on zero balance (resumable), follows leads planted by JS analysis,
// and does not end on coverage-complete while a lead is still open.
//
// Modelled on keep-hunting-guard.test.js (same setup, mock LLM, SSE chat).
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ADMIN_EMAILS = 'hunt-admin@example.com';
process.env.KEEP_HUNTING_MAX_NUDGES = '2';

const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { request, auth, signup, signupAdmin, readStream } = t;

const { addOwnedAsset } = await import('../src/services/scope.js');
const { User } = await import('../src/db/models/account.js');
const { Job } = await import('../src/db/models/ops.js');
const { extractJsArtefacts } = await import('../src/services/recon.js');
const {
  addLead, openLeads, nextLead, leadsBlock, leadTestedBy, markTestedLeads, openHuntItems,
} = await import('../src/services/huntLeads.js');
const { deeperPassNudgeText } = await import('../src/services/huntCoverage.js');
const { PLAYBOOKS } = await import('../src/services/playbooks.js');
const { BALANCE_PAUSE_MESSAGE } = await import('../src/services/agent.js');
const { buildTools, runTool } = await import('../src/services/tools.js');
const { grantTokens } = await import('../src/services/payments.js');

// One admin for the whole file: signupAdmin needs (name, email) and the
// email must be in ADMIN_EMAILS; a second signup with the same email would
// be rejected as a duplicate.
const admin = await signupAdmin('Depth Admin', 'hunt-admin@example.com');
const adminDoc = await User.findById(admin.user.id);

const H1_PORT = Number(process.env.TEST_PORT_BASE || 11434) + 1;
const TARGET = `http://127.0.0.1:${H1_PORT}/target-page`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeoutMs = 120000, intervalMs = 1000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}: ${last?.message ?? 'no value'}`);
    await sleep(intervalMs);
  }
}
// Same shapes as keep-hunting-guard.test.js: supertest for REST, readStream
// posts the message and reads the SSE until done/error.
const newChat = async (token) => (await request.post('/v1/chats').set(auth(token)).send({})).body.id;
const messages = async (token, chatId) => (await request.get(`/v1/chats/${chatId}/messages`).set(auth(token))).body.items;
const lastAssistant = async (token, chatId) =>
  [...(await messages(token, chatId))].reverse().find((m) => m.role === 'assistant');
const huntLog = async (adminToken, userId, chatId) =>
  // The admin endpoint defaults to the last 200 lines; a 42-playbook hunt
  // writes ~290, so ask for the max (500) or early get_playbook calls are
  // cut off and the playbook count undercounts.
  (await request.get(`/v1/admin/hunt-logs/${userId}/${chatId}?limit=9999`).set(auth(adminToken))).body.entries;
async function burnFreeMessage(token, chatId) {
  const events = await readStream(`/v1/chats/${chatId}/messages`, token, { body: { content: 'hello there' }, timeoutMs: 30000 });
  assert.ok(events.some((e) => e.type === 'done'), `burn free message: ${JSON.stringify(events.slice(-1))}`);
}

// ---------------------------------------------------------------------------
// Unit: JS artefact extraction
// ---------------------------------------------------------------------------
test('extractJsArtefacts pulls endpoints, secrets, source maps, routes and comments from a JS bundle', () => {
  const js = [
    'const API_BASE = "https://api.example.com";',
    'const API_KEY = "sk-test-4f8a2c1e9b7d4a6f8e2c5a9b1d3f7a5c";',
    '// TODO: remove the /api/admin/debug endpoint before release',
    'const ENDPOINTS = ["/api/v1", "/api/admin/debug"];',
    'fetch(API_BASE + "/users/me");',
    'fetch("https://api.example.com/graphql", { method: "POST" });',
    '//# sourceMappingURL=app.js.map',
    'const ROUTES = ["/admin/settings", "/debug/info"];',
  ].join('\n');
  const out = extractJsArtefacts(js, { where: 'app.js' });
  const endpointValues = out.endpoints.map((e) => e.value);
  assert.ok(endpointValues.includes('/api/v1'), `endpoints: ${JSON.stringify(out.endpoints)}`);
  assert.ok(endpointValues.includes('/api/admin/debug'), `endpoints: ${JSON.stringify(out.endpoints)}`);
  assert.ok(endpointValues.includes('/users/me'), `endpoints: ${JSON.stringify(out.endpoints)}`);
  assert.ok(endpointValues.includes('https://api.example.com/graphql'), `endpoints: ${JSON.stringify(out.endpoints)}`);
  const secretValues = out.secrets.map((s) => s.value);
  assert.ok(secretValues.some((v) => v.startsWith('sk-test-')), `secrets: ${JSON.stringify(out.secrets)}`);
  assert.ok(out.sourceMaps.some((s) => s.value === 'app.js.map'), `source maps: ${JSON.stringify(out.sourceMaps)}`);
  assert.ok(out.comments.some((c) => /TODO/.test(c.value)), `comments: ${JSON.stringify(out.comments)}`);
  const routeValues = out.routes.map((r) => r.value);
  assert.ok(routeValues.some((v) => v.includes('/admin/')), `routes: ${JSON.stringify(out.routes)}`);
  assert.ok(routeValues.some((v) => v.includes('/debug/')), `routes: ${JSON.stringify(out.routes)}`);
});

// ---------------------------------------------------------------------------
// Unit: leads store and the tested-by matching rules
// ---------------------------------------------------------------------------
test('leads store dedupes, ranks api-key first, and marks leads followed on the right evidence', async () => {
  const uid = '0123456789abcdef01234567';
  const chatId = 'depth-unit-chat';
  const a = await addLead(uid, chatId, { kind: 'url', target: 'http://127.0.0.1:9001/x', detail: 'a url' });
  const dup = await addLead(uid, chatId, { kind: 'url', target: 'http://127.0.0.1:9001/x', detail: 'a url' });
  assert.equal(dup.id, a.id, 'same lead deduped');
  assert.equal((await openLeads(uid, chatId)).length, 1);
  const key = await addLead(uid, chatId, { kind: 'api-key', target: 'http://127.0.0.1:9001/app.js', detail: 'possible key', value: 'sk-test-abc' });
  const endpoint = await addLead(uid, chatId, { kind: 'endpoint', target: 'http://127.0.0.1:9001/api/v1', detail: 'endpoint in JS' });
  const open = await openLeads(uid, chatId);
  const top = nextLead(open);
  assert.equal(top.priority, 1, 'most promising lead is a priority-1 lead (key or endpoint)');
  assert.equal(open[open.length - 1].id, a.id, 'the url lead ranks last');
  const block = leadsBlock(await openLeads(uid, chatId), []);
  assert.ok(block.includes('sk-test-abc') || block.includes('app.js'), `leads block: ${block}`);

  // Matching rules, one per kind.
  assert.equal(leadTestedBy(endpoint, { tool: 'http_fetch', ok: true, args: { url: 'http://127.0.0.1:9001/api/v1' } }), true);
  assert.equal(leadTestedBy(endpoint, { tool: 'http_fetch', ok: true, args: { url: 'http://127.0.0.1:9001/other' } }), false);
  assert.equal(leadTestedBy(endpoint, { tool: 'http_fetch', ok: false, args: { url: 'http://127.0.0.1:9001/api/v1' } }), false, 'a failed fetch does not count');
  assert.equal(leadTestedBy(key, { tool: 'http_fetch', ok: true, args: { url: 'http://127.0.0.1:9001/app.js', headers: { Authorization: 'Bearer sk-test-abc' } } }), true);
  assert.equal(leadTestedBy(key, { tool: 'http_fetch', ok: true, args: { url: 'http://127.0.0.1:9001/app.js' } }), false, 'key lead needs the key in the call');
  // Param leads store the parameter NAME in detail (see discover_params).
  const param = { kind: 'param', target: 'http://127.0.0.1:9001/search', detail: 'q' };
  assert.equal(leadTestedBy(param, { tool: 'http_fetch', ok: true, args: { url: 'http://127.0.0.1:9001/search?q=B0SSMARKER' } }), true);
  const comment = { kind: 'comment', target: 'http://127.0.0.1:9001/app.js', detail: 'TODO note' };
  assert.equal(leadTestedBy(comment, { tool: 'http_fetch', ok: true, args: { url: 'http://127.0.0.1:9001/app.js' } }), true);
  assert.equal(leadTestedBy(comment, { tool: 'http_fetch', ok: true, args: { url: 'http://127.0.0.1:9001/other.js' } }), false);

  // markTestedLeads flips only the matching ones.
  await markTestedLeads(uid, chatId, [{ tool: 'http_fetch', ok: true, args: { url: 'http://127.0.0.1:9001/api/v1' } }]);
  const openAfter = await openLeads(uid, chatId);
  assert.equal(openAfter.find((l) => l.id === endpoint.id), undefined, 'endpoint lead followed');
  assert.ok(openAfter.find((l) => l.id === key.id), 'key lead still open');
  const items = await openHuntItems(uid, chatId);
  assert.equal(items.count, (await openLeads(uid, chatId)).length, 'open items count = open leads (no hypotheses yet)');
});

// ---------------------------------------------------------------------------
// Unit: the deeper-pass nudge names the lead and asks for a new hypothesis
// ---------------------------------------------------------------------------
test('deeperPassNudgeText names the top open lead and demands a new hypothesis', () => {
  const lead = { kind: 'endpoint', target: 'http://127.0.0.1:9001/api/admin/debug', detail: 'endpoint in JS' };
  const done = deeperPassNudgeText({ covered: 10, total: 10, complete: true }, { count: 1, leads: [lead], hypotheses: [] }, lead);
  assert.ok(done.includes('http://127.0.0.1:9001/api/admin/debug'), `nudge: ${done}`);
  assert.ok(/record_hypothesis/.test(done), `nudge: ${done}`);
  assert.ok(/NOT done|not done/i.test(done), `nudge: ${done}`);
  const open = deeperPassNudgeText({ covered: 0, total: 10, complete: false }, { count: 2, leads: [lead], hypotheses: [] }, lead);
  assert.ok(/coverage is 0\/10/.test(open), `nudge must not claim coverage is complete: ${open}`);
});

// ---------------------------------------------------------------------------
// Unit: http_fetch returns the full request next to the response
// ---------------------------------------------------------------------------
test('http_fetch echoes the full sent request (method, URL, headers) with secrets redacted', async () => {
  const u = await signup();
  const headers = auth(u.token);
  await addOwnedAsset(u.user.id, { identifier: '127.0.0.1' });
  const tools = buildTools({ userId: u.user.id, chatId: 'depth-echo-chat', job: null });
  const fetchTool = tools.find((x) => x.name === 'http_fetch');
  assert.ok(fetchTool, 'http_fetch registered');
  const ok = await runTool(
    { userId: u.user.id, chatId: 'depth-echo-chat', job: null },
    tools,
    { id: 'call_echo1', name: 'http_fetch', arguments: JSON.stringify({ url: TARGET, method: 'POST', headers: { 'X-Test': '1' }, body: 'a=b' }) },
  );
  assert.equal(ok.status, 200, `fetch: ${JSON.stringify(ok)}`);
  assert.equal(ok.request.method, 'POST', `request echo: ${JSON.stringify(ok.request)}`);
  assert.equal(ok.request.url, TARGET, `request echo: ${JSON.stringify(ok.request)}`);
  assert.equal(ok.request.headers['X-Test'], '1', `request echo: ${JSON.stringify(ok.request)}`);
  assert.equal(ok.request.body, 'a=b', `request echo: ${JSON.stringify(ok.request)}`);
  assert.ok(ok.body.includes('Example target page'), `response body: ${JSON.stringify(ok).slice(0, 400)}`);
  const secret = await runTool(
    { userId: u.user.id, chatId: 'depth-echo-chat', job: null },
    tools,
    { id: 'call_echo2', name: 'http_fetch', arguments: JSON.stringify({ url: TARGET, headers: { Authorization: 'Bearer hunter-secret' } }) },
  );
  assert.equal(secret.request.headers.Authorization, '[redacted]', `redaction: ${JSON.stringify(secret.request)}`);
});

// ---------------------------------------------------------------------------
// Unit: record_hypothesis / drop_lead tools wrap the reasoning helpers
// ---------------------------------------------------------------------------
test('record_hypothesis and drop_lead tools record and drop with a reason', async () => {
  const u = await signup();
  await addOwnedAsset(u.user.id, { identifier: '127.0.0.1' });
  const chatId = 'depth-hyp-chat';
  const tools = buildTools({ userId: u.user.id, chatId, job: null });
  const ctx = { userId: u.user.id, chatId, job: null };
  const rec = tools.find((x) => x.name === 'record_hypothesis');
  const drop = tools.find((x) => x.name === 'drop_lead');
  assert.ok(rec && drop, 'both tools registered');
  const recorded = await runTool(ctx, tools, { id: 'call_h1', name: 'record_hypothesis', arguments: JSON.stringify({ target: '127.0.0.1', hypothesis: 'the debug endpoint returns env data' }) });
  assert.equal(recorded.ok, true, `record: ${JSON.stringify(recorded)}`);
  const droppedNoReason = await runTool(ctx, tools, { id: 'call_h2', name: 'drop_lead', arguments: JSON.stringify({ target: '127.0.0.1', hypothesis: 'the debug endpoint returns env data' }) });
  assert.equal(droppedNoReason.ok, false, 'drop needs a reason');
  const dropped = await runTool(ctx, tools, { id: 'call_h3', name: 'drop_lead', arguments: JSON.stringify({ target: '127.0.0.1', hypothesis: 'the debug endpoint returns env data', reason: 'probed it twice and it returned the same static fixture body both times' }) });
  assert.equal(dropped.ok, true, `drop: ${JSON.stringify(dropped)}`);
  const lead = await addLead(u.user.id, chatId, { kind: 'endpoint', target: 'http://127.0.0.1:9001/api/v1', detail: 'endpoint in JS' });
  const dropById = await runTool(ctx, tools, { id: 'call_h4', name: 'drop_lead', arguments: JSON.stringify({ leadId: lead.id, reason: 'endpoint is outside the authorised scope for this hunt, so it must not be tested' }) });
  assert.equal(dropById.ok, true, `drop by id: ${JSON.stringify(dropById)}`);
  assert.equal((await openLeads(u.user.id, chatId)).length, 0);
});

// ---------------------------------------------------------------------------
// Integration: pause on zero balance, then resume on grant
// ---------------------------------------------------------------------------
test('non-stop hunt pauses on zero balance and resumes from its checkpoint on grant', { timeout: 300000 }, async () => {
  const u = await signup();
  await addOwnedAsset(u.user.id, { identifier: '127.0.0.1' });
  const chatId = await newChat(u.token);
  await burnFreeMessage(u.token, chatId);
  // Set the small balance AFTER the first turn: with credits present the
  // first turn is paid, not free (reply + title + memory extraction = 3
  // mock calls = 450 tokens), so setting it before would leave the hunt
  // claiming the one free message and running to the step limit instead of
  // pausing. 450 credits = 3 hunt LLM calls (150 tokens each); the 4th call
  // must fail the budget check and pause the hunt instead of failing it.
  await User.updateOne({ _id: u.user.id }, { $set: { credits: 450 } });

  const events = await readStream(`/v1/chats/${chatId}/messages`, u.token, {
    body: { content: 'hunter depth pause test on the demo target', nonStop: true },
    timeoutMs: 90000,
  });
  assert.ok(events.some((e) => e.type === 'done'), `pause stream should end with done, not error: ${JSON.stringify(events.slice(-2))}`);

  // The pause line is its own message; the partial summary saved after it
  // is the last assistant message, so scan all messages, not just the last.
  const pauseMsg = await waitFor(async () => {
    const all = await messages(u.token, chatId);
    return all.find((m) => m.role === 'assistant' && m.content?.includes(BALANCE_PAUSE_MESSAGE)) ?? null;
  }, { timeoutMs: 60000, label: 'pause message in chat' });
  assert.ok(pauseMsg, `chat must carry the pause line "${BALANCE_PAUSE_MESSAGE}"`);
  const pauseJob = await waitFor(() => Job.findOne({ 'payload.chatId': chatId, status: 'paused' }), { timeoutMs: 60000, label: 'job paused' });
  assert.equal(pauseJob.payload.pausedForBalance?.reason, 'recharge_required', `pausedForBalance: ${JSON.stringify(pauseJob.payload.pausedForBalance)}`);
  const logBefore = await huntLog(admin.token, u.user.id, chatId);
  assert.ok(logBefore.some((e) => e.kind === 'paused'), `hunt log must have a paused entry: ${JSON.stringify(logBefore.map((e) => e.kind))}`);
  const pausedAt = logBefore.findIndex((e) => e.kind === 'paused');

  // The grant resumes the hunt from its checkpoint (no new hunt message needed).
  const granted = await grantTokens(adminDoc, u.user.id, { amount: 100000 });
  assert.equal(granted.granted, 100000, 'grant credits');

  const logAfter = await waitFor(async () => {
    const log = await huntLog(admin.token, u.user.id, chatId);
    if (log.length > pausedAt + 1 && log.some((e, i) => i > pausedAt && e.kind === 'end')) return log;
    return null;
  }, { timeoutMs: 180000, label: 'resumed hunt to end' });
  assert.ok(logAfter.some((e, i) => i > pausedAt && e.kind === 'resumed'), 'hunt log has a resumed entry after the pause');
  const finalMsg = await waitFor(async () => {
    const m = await lastAssistant(u.token, chatId);
    return m?.content?.includes('## Hunt finished') ? m : null;
  }, { timeoutMs: 120000, label: 'final summary after resume' });
  assert.ok(finalMsg, 'resumed hunt must end with a summary');
  const doneJob = await Job.findOne({ 'payload.chatId': chatId, status: 'done' });
  assert.ok(doneJob, 'resumed job finishes done, not failed');
});

// ---------------------------------------------------------------------------
// Integration: leads from JS analysis get followed; coverage-complete does
// not end the hunt while a lead is open
// ---------------------------------------------------------------------------
test('leads from JS analysis are followed and the hunt does not end while one is open', { timeout: 540000 }, async () => {
  const u = await signup();
  await addOwnedAsset(u.user.id, { identifier: '127.0.0.1' });
  const chatId = await newChat(u.token);
  await burnFreeMessage(u.token, chatId);

  const events = await readStream(`/v1/chats/${chatId}/messages`, u.token, {
    body: { content: 'hunter depth leads test on the demo target', nonStop: true },
    timeoutMs: 420000,
  });
  assert.ok(events.some((e) => e.type === 'done'), `leads stream should end with done: ${JSON.stringify(events.slice(-2))}`);

  const finalMsg = await waitFor(async () => {
    const m = await lastAssistant(u.token, chatId);
    return m?.content?.includes('## Hunt finished') ? m : null;
  }, { timeoutMs: 240000, label: 'final summary' }); // solo ~60s whole test; suite load triples pacing waits
  assert.ok(finalMsg?.content?.includes('Strict completion predicate passed'), `summary must report predicate completion: ${finalMsg?.content?.slice(0, 400)}`);

  const log = await huntLog(admin.token, u.user.id, chatId);
  const deeper = log.find((e) => e.kind === 'nudge' && e.deeperPass === true);
  assert.ok(deeper, `hunt log must have a deeper-pass nudge: ${JSON.stringify(log.filter((e) => e.kind === 'nudge'))}`);
  assert.ok(deeper?.lead?.target, `deeper-pass nudge must name its lead: ${JSON.stringify(deeper)}`);
  const followed = log.filter((e) => e.kind === 'lead-followed');
  const leadAssignments = log.filter((e) => e.kind === 'supervisor-tick')
    .flatMap((e) => e.assigned ?? []).filter((a) => a.kind === 'lead');
  assert.ok(followed.length + leadAssignments.length >= 5,
    `leads followed/assigned by supervisor, got followed=${followed.length} assigned=${leadAssignments.length}`);
  const open = await openLeads(u.user.id, chatId);
  assert.equal(open.length, 0, `no lead left open: ${JSON.stringify(open)}`);
  // Predicate completion above proves coverage consult+test; tool log
  // lines rotate out on long supervisor hunts.
  const end = log.find((e) => e.kind === 'end');
  assert.ok(end && end.outcome === 'completed', `hunt must end completed: ${JSON.stringify(end)}`);
  assert.match(end.reason ?? '', /Strict completion predicate passed/, 'completion only via the strict predicate');
});

test.after(async () => {
  await t.teardown();
});
