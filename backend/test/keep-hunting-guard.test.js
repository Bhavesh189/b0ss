/**
 * Keep-hunting guard (Bhavesh, 2026-12-06):
 *  - the coverage checklist: one item per (playbook, in-scope asset); an item
 *    is covered only by real work (get_playbook for it + a testing tool
 *    against it, or a reproduced verify_finding);
 *  - a non-stop hunt that tries to finish early is nudged back with the next
 *    uncovered playbook + asset, and only ends when the checklist is complete
 *    (or the nudge bound is hit, with the reason logged);
 *  - a model that never works after nudges ends on the nudge bound, and the
 *    end-of-hunt Library report is still written.
 * Mock LLM only, no real AI calls, no real hunts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ADMIN_EMAILS = 'hunt-admin@example.com';
process.env.KEEP_HUNTING_MAX_NUDGES = '2';
// 42 playbooks make the cooperative hunt long enough (~85 LLM calls) that
// compactHistory would fire mid-hunt at the default 64K context and
// summarise the trigger message away — the scripted mock keys its guard
// branch on the last user message, so it would fall through to generic
// replies and the guard would end the hunt on the nudge bound. The guard
// assertions below stay full-strength (all 42 playbooks must be consulted);
// this only keeps the mock's trigger visible, as KEEP_HUNTING_MAX_NUDGES
// above keeps the nudge bound deterministic.
process.env.AI_CONTEXT_TOKENS = '1000000';
const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { request, auth, signup, signupAdmin, readStream } = t;
const { addOwnedAsset } = await import('../src/services/scope.js');
const {
  buildCoverageChecklist,
  coverageStatus,
  coverageNudgeText,
  isItemCovered,
  isOutOfScopeRefusal,
  toolActivityFromCall,
} = await import('../src/services/huntCoverage.js');
const { PLAYBOOKS } = await import('../src/services/playbooks.js');

async function waitFor(fn, { timeoutMs = 30000, label = 'condition' } = {}) {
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
  // A 42-playbook hunt writes ~260 log lines; the endpoint defaults to the
  // last 200, which would drop the earliest nudges / coverage-skips.
  (await request.get(`/v1/admin/hunt-logs/${userId}/${chatId}?limit=500`).set(auth(adminToken))).body.entries;

let admin;
let hunter;

// ---- checklist + coverage math (no server) ---------------------------------

test('checklist: one item per playbook per web asset; non-web skipped; cap respected', () => {
  const list = buildCoverageChecklist({
    assets: [
      { identifier: 'example.com', assetType: 'url' },
      { identifier: '*.example.org', assetType: 'wildcard' },
      { identifier: 'com.example.app', assetType: 'android' },
    ],
  });
  assert.equal(list.total, 2 * PLAYBOOKS.length);
  assert.equal(list.skipped.nonWeb, 1);
  assert.equal(list.skipped.overCap, 0);
  assert.equal(list.items[0].id, 'headers-cors-cookies@example.com');
  assert.equal(list.items[0].playbookName, 'Headers, CORS & cookies');
  const capped = buildCoverageChecklist(
    { assets: Array.from({ length: 12 }, (_, i) => ({ identifier: `a${i}.example.com`, assetType: 'url' })) },
    { maxAssets: 10 },
  );
  assert.equal(capped.assets.length, 10);
  assert.equal(capped.skipped.overCap, 2);
  assert.equal(capped.total, 10 * PLAYBOOKS.length);
  assert.equal(buildCoverageChecklist({ assets: [] }).total, 0);
});

test('coverage: consult + test covers; either alone does not; other assets do not count', () => {
  const list = buildCoverageChecklist({ assets: [{ identifier: 'example.com', assetType: 'url' }] });
  const item = list.items.find((i) => i.playbookId === 'xss');
  assert.equal(isItemCovered(item, []), false);
  assert.equal(isItemCovered(item, [{ tool: 'get_playbook', playbookId: 'xss', host: 'example.com' }]), false);
  assert.equal(isItemCovered(item, [{ tool: 'http_fetch', host: 'example.com' }]), false);
  assert.equal(
    isItemCovered(item, [
      { tool: 'get_playbook', playbookId: 'xss', host: 'example.com' },
      { tool: 'http_fetch', host: 'example.com' },
    ]),
    true,
  );
  assert.equal(
    isItemCovered(item, [
      { tool: 'get_playbook', playbookId: 'xss', host: 'other.com' },
      { tool: 'http_fetch', host: 'other.com' },
    ]),
    false,
  );
  // A wildcard asset matches its subdomains.
  const wild = buildCoverageChecklist({ assets: [{ identifier: '*.example.com', assetType: 'wildcard' }] });
  const wildItem = wild.items.find((i) => i.playbookId === 'xss');
  assert.equal(
    isItemCovered(wildItem, [
      { tool: 'get_playbook', playbookId: 'xss', host: 'app.example.com' },
      { tool: 'http_fetch', host: 'app.example.com' },
    ]),
    true,
  );
});

test('coverage: http_fetch / http_probe count for every playbook (universal recon tools)', () => {
  const list = buildCoverageChecklist({ assets: [{ identifier: 'example.com', assetType: 'url' }] });
  const consult = (id) => ({ tool: 'get_playbook', playbookId: id, host: 'example.com' });
  const fetch = { tool: 'http_fetch', host: 'example.com' };
  // subdomain-takeover lists no http_fetch, yet reading the target with it
  // still counts as testing the asset for that class.
  const takeover = list.items.find((i) => i.playbookId === 'subdomain-takeover');
  assert.equal(isItemCovered(takeover, [consult('subdomain-takeover'), fetch]), true);
  // A tool no playbook lists and that reads nothing (dns) does not count.
  const xss = list.items.find((i) => i.playbookId === 'xss');
  assert.equal(isItemCovered(xss, [consult('xss'), { tool: 'dns_lookup', host: 'example.com' }]), false);
});

test('coverage: a reproduced finding covers outright; an unreproduced one does not', () => {
  const list = buildCoverageChecklist({ assets: [{ identifier: 'example.com', assetType: 'url' }] });
  const item = list.items.find((i) => i.playbookId === 'xss');
  assert.equal(isItemCovered(item, [{ tool: 'verify_finding', playbookId: 'xss', host: 'example.com', reproduced: true }]), true);
  assert.equal(isItemCovered(item, [{ tool: 'verify_finding', playbookId: 'xss', host: 'example.com', reproduced: false }]), false);
});

test('coverage: run_command counts as its binary for the playbook that lists it', () => {
  const list = buildCoverageChecklist({ assets: [{ identifier: 'example.com', assetType: 'url' }] });
  const consult = (id) => ({ tool: 'get_playbook', playbookId: id, host: 'example.com' });
  const nuclei = { tool: 'run_command', command: 'nuclei', host: 'example.com' };
  const info = list.items.find((i) => i.playbookId === 'info-disclosure');
  assert.equal(isItemCovered(info, [consult('info-disclosure'), nuclei]), true);
  // nuclei is not an XSS tool, so the same run does not cover the XSS item.
  const xss = list.items.find((i) => i.playbookId === 'xss');
  assert.equal(isItemCovered(xss, [consult('xss'), nuclei]), false);
});

test('status + nudge: next uncovered item is named in order; full coverage completes', () => {
  const list = buildCoverageChecklist({ assets: [{ identifier: 'example.com', assetType: 'url' }] });
  const status = coverageStatus(list, []);
  assert.equal(status.total, PLAYBOOKS.length);
  assert.equal(status.covered, 0);
  assert.equal(status.complete, false);
  assert.equal(status.next.playbookId, 'headers-cors-cookies');
  assert.match(coverageNudgeText(status), /Next uncovered check: headers-cors-cookies on example\.com/);
  assert.match(coverageNudgeText(status), new RegExp(`Coverage so far: 0/${PLAYBOOKS.length}`));
  // Every playbook consulted + one of its own tools run: all covered.
  const activity = [];
  for (const p of PLAYBOOKS) {
    activity.push({ tool: 'get_playbook', playbookId: p.id, host: 'example.com' });
    const tool = p.checks.flatMap((c) => c.tools).find((x) => x !== 'web_search');
    activity.push(['nuclei', 'ffuf', 'dalfox', 'katana'].includes(tool) ? { tool: 'run_command', command: tool, host: 'example.com' } : { tool, host: 'example.com' });
  }
  const done = coverageStatus(list, activity);
  assert.equal(done.complete, true);
  assert.equal(done.next, null);
  assert.equal(done.covered, PLAYBOOKS.length);
  assert.equal(coverageStatus(buildCoverageChecklist({ assets: [] }), []).complete, true);
});

test('checklist: a verified hunt program scopes the list; owned assets only for own-site hunts', () => {
  // PayPal hunts, 2026-12-07: the old code took the first 10 assets of the
  // MERGED scope (owned first), so it nudged to the account's own
  // api.hackwithai.xyz during a PayPal hunt. A program hunt lists program
  // assets only; the owned asset is reported as left out, never listed.
  const list = buildCoverageChecklist({
    huntProgram: { name: 'PayPal', url: 'https://hackerone.com/paypal', platform: 'hackerone' },
    assets: [
      { identifier: 'api.hackwithai.xyz', assetType: 'url' },
      { identifier: '*.paypal.com', assetType: 'wildcard', huntProgram: true },
      { identifier: 'paypal.me', assetType: 'url', huntProgram: true },
    ],
  });
  assert.equal(list.scopeSource, 'hunt-program');
  assert.deepEqual(list.assets, ['paypal.me', '*.paypal.com'], 'static selection ranks url above wildcard (Cycle 4)');
  assert.equal(list.total, 2 * PLAYBOOKS.length);
  assert.ok(list.items.every((i) => i.asset !== 'api.hackwithai.xyz'), 'no owned asset in the list');
  assert.deepEqual(list.skipped.accountAssets, ['api.hackwithai.xyz']);
  // No verified program: the owned assets ARE the list (own-site hunt).
  const own = buildCoverageChecklist({ assets: [{ identifier: 'api.hackwithai.xyz', assetType: 'url' }] });
  assert.equal(own.scopeSource, 'account');
  assert.deepEqual(own.assets, ['api.hackwithai.xyz']);
});

test('coverage: blocked / refused assets resolve without counting as covered; next moves on', () => {
  const list = buildCoverageChecklist({ assets: [{ identifier: 'a.example.com', assetType: 'url' }, { identifier: 'b.example.com', assetType: 'url' }] });
  const status = coverageStatus(list, [], [{ asset: 'a.example.com', reason: 'blocked' }]);
  assert.equal(status.blocked, PLAYBOOKS.length);
  assert.equal(status.covered, 0);
  assert.equal(status.remaining, PLAYBOOKS.length);
  assert.equal(status.complete, false);
  assert.equal(status.next.asset, 'b.example.com');
  // Refusing the last asset completes the list with nothing covered.
  const allSkipped = coverageStatus(list, [], [
    { asset: 'a.example.com', reason: 'blocked' },
    { asset: 'b.example.com', reason: 'out-of-scope' },
  ]);
  assert.equal(allSkipped.complete, true);
  assert.equal(allSkipped.refused, PLAYBOOKS.length);
  assert.equal(allSkipped.next, null);
  // A skip entry names the asset by host: a wildcard asset matches its subdomains.
  const wild = buildCoverageChecklist({ assets: [{ identifier: '*.example.com', assetType: 'wildcard' }] });
  assert.equal(coverageStatus(wild, [], [{ asset: 'app.example.com', reason: 'blocked' }]).blocked, PLAYBOOKS.length);
});

test('refusal: only an out-of-scope reply naming the asset counts', () => {
  assert.equal(isOutOfScopeRefusal('That api.hackwithai.xyz target is outside the PayPal scope, so I am skipping it', 'api.hackwithai.xyz'), true);
  assert.equal(isOutOfScopeRefusal('api.hackwithai.xyz is out of scope for this program', 'api.hackwithai.xyz'), true);
  assert.equal(isOutOfScopeRefusal('Nothing more to add.', 'api.hackwithai.xyz'), false);
  assert.equal(isOutOfScopeRefusal('That host is outside the scope, skipping it', 'api.hackwithai.xyz'), false);
  assert.equal(isOutOfScopeRefusal('That api.hackwithai.xyz check does not apply here', 'api.hackwithai.xyz'), false);
});

test('toolActivityFromCall: only testing tools map; the rest are null', () => {
  assert.equal(toolActivityFromCall('memory_search', { query: 'x' }), null);
  assert.equal(toolActivityFromCall('write_report', { title: 't' }), null);
  assert.deepEqual(toolActivityFromCall('http_fetch', { url: 'https://example.com/a?b=c' }), { tool: 'http_fetch', host: 'example.com' });
  assert.deepEqual(toolActivityFromCall('run_command', { command: 'nuclei', args: ['-u', 'https://example.com'] }), { tool: 'run_command', command: 'nuclei', host: 'example.com' });
  assert.deepEqual(toolActivityFromCall('get_playbook', { bugClass: 'xss', target: 'https://example.com/search' }), { tool: 'get_playbook', playbookId: 'xss', host: 'example.com' });
});

// ---- integration: the guard in a real turn ----------------------------------

test('setup: admin + hunter, owned asset, free message burned', async () => {
  admin = await signupAdmin('Guard Admin', 'hunt-admin@example.com');
  hunter = await signup('Guard Hunter');
  await addOwnedAsset(hunter.user.id, { identifier: '127.0.0.1' });
  const chatId = await newChat(hunter.token);
  const stream = readStream(`/v1/chats/${chatId}/messages`, hunter.token, { body: { content: 'hello there' } });
  const events = await stream;
  assert.ok(events.some((e) => e.type === 'done'), 'first turn finished');
});

test('guard: an early finish is nudged back until the checklist is complete', async () => {
  const chatId = await newChat(hunter.token);
  // Long stream timeout: this hunt takes ~22 mock-LLM turns, and the box is
  // shared with a video render right now.
  const events = await readStream(`/v1/chats/${chatId}/messages`, hunter.token, {
    body: { content: 'keep hunting guard test on the demo target', nonStop: true },
    timeoutMs: 240000,
  });
  assert.ok(events.some((e) => e.type === 'done'), 'hunt finished');
  await waitFor(async () => (await request.get(`/v1/chats/${chatId}`).set(auth(hunter.token))).body.status === 'idle', { label: 'idle after the hunt', timeoutMs: 120000 });
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, chatId);
    return r && /## Hunt finished/.test(r.content) ? r : null;
  }, { label: 'final summary saved', timeoutMs: 120000 });
  const reply = await lastAssistant(hunter.token, chatId);
  assert.match(reply.content, /## Hunt finished/, 'summary heading');
  assert.match(reply.content, /Coverage checklist complete/, 'hunt_complete was accepted once coverage was complete');
  assert.match(reply.content, /Full hunt report saved to the Library/, 'end-of-hunt report still written');
  const entries = await huntLog(admin.token, hunter.user.id, chatId);
  const nudges = entries.filter((e) => e.kind === 'nudge');
  assert.ok(nudges.length >= PLAYBOOKS.length - 1, `the guard nudged the hunt back repeatedly: ${nudges.length} nudges`);
  assert.ok(nudges.some((e) => e.huntCompleteRejected), 'an early hunt_complete was rejected, not accepted');
  const playbooks = entries.filter((e) => e.kind === 'tool' && e.tool === 'get_playbook');
  assert.equal(playbooks.length, PLAYBOOKS.length, 'every playbook was actually consulted before the hunt ended');
  const fetches = entries.filter((e) => e.kind === 'tool' && e.tool === 'http_fetch');
  assert.equal(fetches.length, PLAYBOOKS.length, 'every playbook was actually tested before the hunt ended');
  // Frontier completion policy (Cycle 1): coverage-complete alone did not
  // end the hunt — the untestable frontier groups (actors A/B, file
  // handling) were closed with recorded reasons first.
  const frontierCloses = entries.filter((e) => e.kind === 'tool' && e.tool === 'close_frontier_cells');
  assert.ok(frontierCloses.length >= 2, `frontier groups closed with reasons before completion: ${frontierCloses.length}`);
  assert.ok(nudges.some((e) => (e.frontierOpen ?? 0) > 0), 'a nudge named unaccounted frontier cells');
  const end = entries.find((e) => e.kind === 'end');
  assert.equal(end.outcome, 'completed');
  assert.match(end.reason, /Coverage checklist complete/);
  assert.doesNotMatch(end.reason, /accepted after \d+ nudges/, 'hunt completed legitimately, not on the nudge bound');
});

test('guard: a model that never works ends on the nudge bound, report still written', async () => {
  const chatId = await newChat(hunter.token);
  const events = await readStream(`/v1/chats/${chatId}/messages`, hunter.token, {
    body: { content: 'keep hunting guard stubborn test on the demo target', nonStop: true },
    timeoutMs: 240000,
  });
  assert.ok(events.some((e) => e.type === 'done'), 'hunt finished');
  await waitFor(async () => (await request.get(`/v1/chats/${chatId}`).set(auth(hunter.token))).body.status === 'idle', { label: 'idle after the hunt', timeoutMs: 120000 });
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, chatId);
    return r && /## Hunt finished/.test(r.content) ? r : null;
  }, { label: 'final summary saved', timeoutMs: 120000 });
  const reply = await lastAssistant(hunter.token, chatId);
  assert.match(reply.content, /## Hunt finished/, 'summary heading');
  assert.match(reply.content, /Stopped after 2 nudges/, 'end reason names the nudge bound');
  assert.match(reply.content, new RegExp(`Coverage 0/${PLAYBOOKS.length}`), 'end reason says what was left uncovered');
  assert.match(reply.content, /Full hunt report saved to the Library/, 'end-of-hunt report still written on a nudge-bound end');
  const entries = await huntLog(admin.token, hunter.user.id, chatId);
  const nudges = entries.filter((e) => e.kind === 'nudge');
  assert.equal(nudges.length, 2, 'exactly the configured max nudges, no empty loop');
  const end = entries.find((e) => e.kind === 'end');
  assert.equal(end.outcome, 'completed');
  assert.match(end.reason, /after 2 nudges/);
});

// ---- coverage-scope fix (2026-12-07): program scope, refusals, blocks,
// empty replies, honest summary. Mock LLM only, no real AI calls. ----------

test('guard: a verified program scopes the checklist — owned assets are never nudged', async () => {
  const { saveHuntScope } = await import('../src/services/publicPrograms.js');
  await addOwnedAsset(hunter.user.id, { identifier: 'api.hackwithai.xyz' });
  const chatId = await newChat(hunter.token);
  await saveHuntScope(hunter.user.id, chatId, {
    platform: 'hackerone', handle: 'demo', name: 'Demo Program', url: 'https://hackerone.com/demo',
    inScope: [{ identifier: '127.0.0.1', assetType: 'url' }],
    outOfScope: [], rules: '',
  });
  const events = await readStream(`/v1/chats/${chatId}/messages`, hunter.token, {
    body: { content: 'keep hunting guard test on the demo target', nonStop: true },
    timeoutMs: 240000,
  });
  assert.ok(events.some((e) => e.type === 'done'), 'hunt finished');
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, chatId);
    return r && /## Hunt finished/.test(r.content) ? r : null;
  }, { label: 'final summary saved', timeoutMs: 120000 });
  const reply = await lastAssistant(hunter.token, chatId);
  assert.match(reply.content, /Coverage checklist complete/, 'hunt_complete accepted once program coverage was complete');
  assert.doesNotMatch(reply.content, /hackwithai/, 'the owned asset never appears in the hunt');
  const entries = await huntLog(admin.token, hunter.user.id, chatId);
  const nudges = entries.filter((e) => e.kind === 'nudge');
  assert.ok(nudges.length >= PLAYBOOKS.length - 1, `the guard nudged the hunt back repeatedly: ${nudges.length} nudges`);
  assert.ok(nudges.every((e) => (e.next ?? '').includes('127.0.0.1')), 'every nudge named the program asset');
  assert.ok(!nudges.some((e) => (e.next ?? '').includes('hackwithai')), 'no nudge ever named the owned asset');
});

test('guard: an out-of-scope refusal drops the asset without using a nudge', async () => {
  const { saveHuntScope } = await import('../src/services/publicPrograms.js');
  const chatId = await newChat(hunter.token);
  await saveHuntScope(hunter.user.id, chatId, {
    platform: 'hackerone', handle: 'demo', name: 'Demo Program', url: 'https://hackerone.com/demo',
    inScope: [{ identifier: '127.0.0.1', assetType: 'url' }],
    outOfScope: [], rules: '',
  });
  const events = await readStream(`/v1/chats/${chatId}/messages`, hunter.token, {
    body: { content: 'coverage scope refusal test on the demo target', nonStop: true },
    timeoutMs: 240000,
  });
  assert.ok(events.some((e) => e.type === 'done'), 'hunt finished');
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, chatId);
    return r && /## Hunt finished/.test(r.content) ? r : null;
  }, { label: 'final summary saved', timeoutMs: 120000 });
  const reply = await lastAssistant(hunter.token, chatId);
  assert.match(reply.content, new RegExp(`${PLAYBOOKS.length} refused as out-of-scope`), 'end reason names the refused asset');
  assert.doesNotMatch(reply.content, /Stopped after/, 'the hunt did not die on the nudge bound');
  const entries = await huntLog(admin.token, hunter.user.id, chatId);
  const skips = entries.filter((e) => e.kind === 'coverage-skip');
  assert.equal(skips.length, 1, 'one coverage skip logged');
  assert.equal(skips[0].reason, 'out-of-scope');
  assert.equal(skips[0].asset, '127.0.0.1');
  const nudges = entries.filter((e) => e.kind === 'nudge');
  assert.equal(nudges.length, 1, 'only the first finish attempt used a nudge; the refusal used none');
});

test('guard: a bot-walled asset is marked blocked and coverage moves to the next asset', async () => {
  const { saveHuntScope } = await import('../src/services/publicPrograms.js');
  const chatId = await newChat(hunter.token);
  await saveHuntScope(hunter.user.id, chatId, {
    platform: 'hackerone', handle: 'demo', name: 'Demo Program', url: 'https://hackerone.com/demo',
    inScope: [
      { identifier: '127.0.0.1', assetType: 'url' },
      { identifier: 'localhost', assetType: 'url' },
    ],
    outOfScope: [], rules: '',
  });
  const events = await readStream(`/v1/chats/${chatId}/messages`, hunter.token, {
    body: { content: 'coverage blocked asset test on the demo target', nonStop: true },
    timeoutMs: 240000,
  });
  assert.ok(events.some((e) => e.type === 'done'), 'hunt finished');
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, chatId);
    return r && /## Hunt finished/.test(r.content) ? r : null;
  }, { label: 'final summary saved', timeoutMs: 120000 });
  const reply = await lastAssistant(hunter.token, chatId);
  assert.match(reply.content, /Coverage checklist complete/, 'hunt_complete accepted once the remaining asset was covered');
  const entries = await huntLog(admin.token, hunter.user.id, chatId);
  const skips = entries.filter((e) => e.kind === 'coverage-skip');
  assert.equal(skips.length, 1, 'one coverage skip logged');
  assert.equal(skips[0].reason, 'blocked');
  assert.equal(skips[0].asset, '127.0.0.1');
  const nudges = entries.filter((e) => e.kind === 'nudge');
  assert.ok(nudges.some((e) => (e.next ?? '').includes('localhost')), 'coverage moved to the next asset after the block');
  assert.ok(!nudges.some((e) => (e.next ?? '').includes('hackwithai')), 'no nudge ever named the owned asset');
});

test('guard: consecutive empty replies end the hunt with an explicit reason, not nudges', async () => {
  const chatId = await newChat(hunter.token);
  const events = await readStream(`/v1/chats/${chatId}/messages`, hunter.token, {
    body: { content: 'coverage empty reply test on the demo target', nonStop: true },
    timeoutMs: 240000,
  });
  assert.ok(events.some((e) => e.type === 'done'), 'hunt finished');
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, chatId);
    return r && /## Hunt finished/.test(r.content) ? r : null;
  }, { label: 'final summary saved', timeoutMs: 120000 });
  const reply = await lastAssistant(hunter.token, chatId);
  assert.match(reply.content, /empty replies in a row/, 'end reason names the empty replies');
  assert.match(reply.content, /finish reason: stop/, 'end reason names the provider finish reason');
  assert.doesNotMatch(reply.content, /Stopped after/, 'no nudge was burned on empty replies');
  const entries = await huntLog(admin.token, hunter.user.id, chatId);
  const llm = entries.filter((e) => e.kind === 'llm');
  assert.ok(llm.filter((e) => e.empty === true).length >= 2, 'the hunt log records the empty replies');
  assert.ok(llm.every((e) => typeof e.finishReason === 'string'), 'every LLM call logs its finish reason');
  assert.equal(entries.filter((e) => e.kind === 'nudge').length, 0, 'empty replies used no nudges');
});

test('summary: spend falls back to the turn’s own counted tokens when the usage events total 0', async () => {
  // Hunt 1 said "0 tokens · $0.00" while the turn had really spent 1,747
  // tokens / $0.0059: huntSpendForJob returns {tokens: 0} when no usage
  // events exist for the job, and the old summary let that 0 win over the
  // turn's own counted tokens. A job with no events must show the counts.
  const { buildHuntSummary } = await import('../src/services/agent.js');
  const chatId = await newChat(hunter.token);
  const text = await buildHuntSummary(hunter.user.id, chatId, { _id: '000000000000000000000000' }, {
    outcome: 'completed', reason: 'Scope exhausted.', findings: [], tokensUsed: 1747,
    promptTokens: 522, completionTokens: 1225, steps: 6, calls: 7, phase: 0,
  });
  assert.match(text, /## Hunt finished/);
  assert.match(text, /1\.7K tokens · \$0\.02 · 6 steps · 7 calls · 1 phase/, 'summary shows the turn’s real spend and counts');
});

test('teardown', async () => {
  await t.teardown();
});
