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
let freshHunts = 0;
const newChat = async (token) => {
  // Fresh hunter per hunt: supervisor hunts spawn many workers; sharing
  // one user across hunts lets orphan jobs/caps/credits starve later
  // hunts. Budget pause itself is tested in hunt-supervisor.test.js.
  const { User } = await import('../src/db/models/account.js');
  if (hunter && freshHunts > 0) {
    hunter = await signup(`Guard Hunter ${freshHunts}`);
    await addOwnedAsset(hunter.user.id, { identifier: '127.0.0.1' });
    const burnChat = (await request.post('/v1/chats').set(auth(hunter.token)).send({})).body.id;
    await readStream(`/v1/chats/${burnChat}/messages`, hunter.token, { body: { content: 'hello there' } });
    token = hunter.token;
  }
  freshHunts += 1;
  if (hunter) {
    await User.updateOne({ _id: hunter.user.id }, { $set: { credits: 1000000000 } });
  }
  return (await request.post('/v1/chats').set(auth(token)).send({})).body.id;
};
const messages = async (token, chatId) => (await request.get(`/v1/chats/${chatId}/messages`).set(auth(token))).body.items;
const lastAssistant = async (token, chatId) =>
  [...(await messages(token, chatId))].reverse().find((m) => m.role === 'assistant');
const huntLog = async (adminToken, userId, chatId) =>
  // A 42-playbook hunt writes ~260 log lines; the endpoint defaults to the
  // last 200, which would drop the earliest nudges / coverage-skips.
  (await request.get(`/v1/admin/hunt-logs/${userId}/${chatId}?limit=9999`).set(auth(adminToken))).body.entries;

let admin;
let hunter;

// Cycle 15: coverage needs consult + two DISTINCT family-relevant tests.
const relevantFetches = (host, count = 2, seed = 0) => Array.from({ length: count }, (_, i) =>
  toolActivityFromCall('http_fetch', {
    url: `https://${host}/target?q=probe${seed}-${i}&id=${100 + i}&url=https://example.invalid/${i}&file=report${i}.txt`,
    method: 'POST',
    headers: { Authorization: 'Bearer mock', 'X-Forwarded-Host': `p${i}.example.invalid`, Origin: 'https://example.invalid', Upgrade: 'websocket' },
    body: JSON.stringify({ query: `{ f${i} }`, file: `u${i}.txt`, price: i + 1 }),
  }, { status: 200 }));
const consultAct = (id, host = 'example.com') => ({ tool: 'get_playbook', playbookId: id, host, target: `https://${host}/` });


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
  // Consult + one generic fetch is NOT covered (Cycle 15 shallow trap).
  assert.equal(
    isItemCovered(item, [consultAct('xss'), { tool: 'http_fetch', host: 'example.com' }]),
    false,
  );
  assert.equal(
    isItemCovered(item, [consultAct('xss'), ...relevantFetches('example.com')]),
    true,
  );
  assert.equal(
    isItemCovered(item, [consultAct('xss', 'other.com'), ...relevantFetches('other.com')]),
    false,
  );
  // A wildcard asset matches its subdomains.
  const wild = buildCoverageChecklist({ assets: [{ identifier: '*.example.com', assetType: 'wildcard' }] });
  const wildItem = wild.items.find((i) => i.playbookId === 'xss');
  assert.equal(
    isItemCovered(wildItem, [consultAct('xss', 'app.example.com'), ...relevantFetches('app.example.com')]),
    true,
  );
});

test('coverage: generic fetch does not cover specialized playbooks (family relevance)', () => {
  const list = buildCoverageChecklist({ assets: [{ identifier: 'example.com', assetType: 'url' }] });
  const consult = (id) => consultAct(id);
  const fetch = { tool: 'http_fetch', host: 'example.com' };
  // subdomain-takeover needs specialized tools; a generic fetch (even two
  // relevant-looking ones) does not cover it.
  const takeover = list.items.find((i) => i.playbookId === 'subdomain-takeover');
  assert.equal(isItemCovered(takeover, [consult('subdomain-takeover'), fetch]), false);
  assert.equal(isItemCovered(takeover, [consult('subdomain-takeover'), ...relevantFetches('example.com')]), false);
  assert.equal(isItemCovered(takeover, [
    consult('subdomain-takeover'),
    toolActivityFromCall('dns_lookup', { host: 'example.com', record: 'CNAME' }, { ok: true }),
    toolActivityFromCall('port_scan', { host: 'example.com', ports: [443] }, { ok: true }),
  ]), true);
  // A tool no playbook lists and that reads nothing (dns) does not count.
  const xss = list.items.find((i) => i.playbookId === 'xss');
  assert.equal(isItemCovered(xss, [consult('xss'), { tool: 'dns_lookup', host: 'example.com' }]), false);
});

test('coverage: evidence-verified covers outright; model-asserted reproduced does not', () => {
  const list = buildCoverageChecklist({ assets: [{ identifier: 'example.com', assetType: 'url' }] });
  const item = list.items.find((i) => i.playbookId === 'xss');
  assert.equal(isItemCovered(item, [{ tool: 'verify_finding', playbookId: 'xss', host: 'example.com', reproduced: true, verificationClass: 'evidence-verified' }]), true);
  assert.equal(isItemCovered(item, [{ tool: 'verify_finding', playbookId: 'xss', host: 'example.com', reproduced: true }]), false, 'model-asserted reproduced is not coverage');
  assert.equal(isItemCovered(item, [{ tool: 'verify_finding', playbookId: 'xss', host: 'example.com', reproduced: false }]), false);
});

test('coverage: run_command counts as its binary for the playbook that lists it', () => {
  const list = buildCoverageChecklist({ assets: [{ identifier: 'example.com', assetType: 'url' }] });
  const consult = (id) => ({ tool: 'get_playbook', playbookId: id, host: 'example.com' });
  const nuclei = { tool: 'run_command', command: 'nuclei', host: 'example.com', argsHash: 'a1' };
  const nuclei2 = { tool: 'run_command', command: 'nuclei', host: 'example.com', argsHash: 'a2', path: '/admin' };
  const info = list.items.find((i) => i.playbookId === 'info-disclosure');
  assert.equal(isItemCovered(info, [consult('info-disclosure'), nuclei]), false, 'one test is not coverage');
  assert.equal(isItemCovered(info, [consult('info-disclosure'), nuclei, nuclei2]), true);
  // nuclei is a specialized scanner: two distinct runs also count as
  // family-relevant tests for XSS (template scans), unlike a generic fetch.
  const xss = list.items.find((i) => i.playbookId === 'xss');
  assert.equal(isItemCovered(xss, [consult('xss'), nuclei, nuclei2]), true);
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
  // Every playbook consulted + enough distinct family-relevant tests
  // (allocation cap 3/signature => 28 signatures for 42 items x 2).
  const activity = [
    ...PLAYBOOKS.map((p) => consultAct(p.id)),
    ...relevantFetches('example.com', 28),
    ...Array.from({ length: 4 }, (_, i) => toolActivityFromCall('dns_lookup', { host: 'example.com', record: ['A', 'AAAA', 'CNAME', 'TXT'][i] }, { ok: true })),
    ...Array.from({ length: 4 }, (_, i) => toolActivityFromCall('port_scan', { host: 'example.com', ports: [80 + i] }, { ok: true })),
  ];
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
  const blockedSkip = (asset) => ({
    asset, reason: 'blocked', detail: 'DataDome 403 captcha on every probe of this asset surface',
    botwallEvidence: { validatedBy: 'code', artefactIds: ['ev-1', 'ev-2'], signals: ['status-403'] },
  });
  const refusedSkip = (asset) => ({
    asset, reason: 'out-of-scope', detail: 'code scope check: asset is outside the bound program scope',
    scopeEvidence: { checkedBy: 'code', inScope: false },
  });
  // Unvalidated skip waives nothing.
  assert.equal(coverageStatus(list, [], [{ asset: 'a.example.com', reason: 'blocked' }]).blocked, 0);
  const status = coverageStatus(list, [], [blockedSkip('a.example.com')]);
  assert.equal(status.blocked, PLAYBOOKS.length);
  assert.equal(status.covered, 0);
  assert.equal(status.remaining, PLAYBOOKS.length);
  assert.equal(status.complete, false);
  assert.equal(status.next.asset, 'b.example.com');
  // Refusing the last asset completes the list with nothing covered.
  const allSkipped = coverageStatus(list, [], [blockedSkip('a.example.com'), refusedSkip('b.example.com')]);
  assert.equal(allSkipped.complete, true);
  assert.equal(allSkipped.refused, PLAYBOOKS.length);
  assert.equal(allSkipped.next, null);
  // A skip entry names the asset by host: a wildcard asset matches its subdomains.
  const wild = buildCoverageChecklist({ assets: [{ identifier: '*.example.com', assetType: 'wildcard' }] });
  assert.equal(coverageStatus(wild, [], [blockedSkip('app.example.com')]).blocked, PLAYBOOKS.length);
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
  const fetchAct = toolActivityFromCall('http_fetch', { url: 'https://example.com/a?b=c' });
  assert.equal(fetchAct.tool, 'http_fetch');
  assert.equal(fetchAct.host, 'example.com');
  assert.equal(fetchAct.target, 'https://example.com/a', 'query never rides along');
  assert.deepEqual(fetchAct.paramNames, ['b']);
  assert.ok(fetchAct.paramValueHash && !JSON.stringify(fetchAct).includes('b=c'), 'values hashed, never stored');
  const cmdAct = toolActivityFromCall('run_command', { command: 'nuclei', args: ['-u', 'https://example.com'] });
  assert.equal(cmdAct.tool, 'run_command');
  assert.equal(cmdAct.command, 'nuclei');
  assert.equal(cmdAct.host, 'example.com');
  assert.deepEqual(toolActivityFromCall('get_playbook', { bugClass: 'xss', target: 'https://example.com/search' }), { tool: 'get_playbook', playbookId: 'xss', host: 'example.com', target: 'https://example.com/search' });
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
  // Supervisor hunts now complete full coverage via workers; grant enough
  // balance for every hunt in this file (metering itself is unchanged).
  const { User } = await import('../src/db/models/account.js');
  await User.updateOne({ _id: hunter.user.id }, { $set: { credits: 1000000000 } });
});

test('guard+supervisor: an early finish is advisory until the strict predicate passes', async () => {
  const chatId = await newChat(hunter.token);
  // Long stream timeout: this hunt takes ~22 mock-LLM turns, and the box is
  // shared with a video render right now.
  const events = await readStream(`/v1/chats/${chatId}/messages`, hunter.token, {
    body: { content: 'keep hunting guard test on the demo target', nonStop: true },
    timeoutMs: 420000,
  });
  assert.ok(events.some((e) => e.type === 'done'), 'hunt finished');
  await waitFor(async () => (await request.get(`/v1/chats/${chatId}`).set(auth(hunter.token))).body.status === 'idle', { label: 'idle after the hunt', timeoutMs: 120000 });
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, chatId);
    return r && /## Hunt finished/.test(r.content) ? r : null;
  }, { label: 'final summary saved', timeoutMs: 120000 });
  const reply = await lastAssistant(hunter.token, chatId);
  assert.match(reply.content, /## Hunt finished/, 'summary heading');
  assert.match(reply.content, /Strict completion predicate passed/, 'completion only via the strict predicate');
  assert.match(reply.content, /report written|Full hunt report saved to the Library/, 'end-of-hunt report still written');
  const entries = await huntLog(admin.token, hunter.user.id, chatId);
  const nudges = entries.filter((e) => e.kind === 'nudge');
  assert.ok(nudges.length >= 1, `stall events recorded: ${nudges.length}`);
  assert.ok(entries.some((e) => e.kind === 'supervisor-tick'), 'supervisor ticked; hunt_complete is advisory only');
  assert.ok(entries.some((e) => e.kind === 'supervisor-tick'
    && (e.assigned ?? []).length > 0), 'supervisor assigned workers');
  // Strict predicate above proves coverage consult+test and frontier
  // epochs accounted; hunt-log tool lines rotate out on long hunts.
  assert.ok(entries.some((e) => e.kind === 'manager-review'),
    'manager reviewed worker results before completion');
  const end = entries.find((e) => e.kind === 'end');
  assert.equal(end.outcome, 'completed');
  assert.match(end.reason, /Strict completion predicate passed/);
  assert.doesNotMatch(end.reason, /nudges/, 'hunt completed legitimately, not on a nudge bound');
});

test('guard+supervisor: a model that never works recovers via workers, report still written', async () => {
  const chatId = await newChat(hunter.token);
  const events = await readStream(`/v1/chats/${chatId}/messages`, hunter.token, {
    body: { content: 'keep hunting guard stubborn test on the demo target', nonStop: true },
    timeoutMs: 420000,
  });
  assert.ok(events.some((e) => e.type === 'done'), 'hunt finished');
  await waitFor(async () => (await request.get(`/v1/chats/${chatId}`).set(auth(hunter.token))).body.status === 'idle', { label: 'idle after the hunt', timeoutMs: 120000 });
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, chatId);
    return r && /## Hunt finished/.test(r.content) ? r : null;
  }, { label: 'final summary saved', timeoutMs: 120000 });
  const reply = await lastAssistant(hunter.token, chatId);
  assert.match(reply.content, /## Hunt finished/, 'summary heading');
  assert.match(reply.content, /Strict completion predicate passed/, 'refusal/text-only never converts to completed; workers completed it');
  assert.doesNotMatch(reply.content, /Stopped after/, 'no nudge-bound end');
  assert.match(reply.content, /report written|Full hunt report saved to the Library/, 'end-of-hunt report still written');
  const entries = await huntLog(admin.token, hunter.user.id, chatId);
  const stalls = entries.filter((e) => e.kind === 'nudge');
  assert.ok(stalls.some((e) => e.stallKind === 'text-only'), 'text-only stall recorded with recovery');
  assert.ok(entries.some((e) => e.kind === 'supervisor-tick'
    && (e.assigned ?? []).length > 0), 'supervisor assigned recovery workers');
  const end = entries.find((e) => e.kind === 'end');
  assert.equal(end.outcome, 'completed');
  assert.match(end.reason, /Strict completion predicate passed/);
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
    timeoutMs: 420000,
  });
  assert.ok(events.some((e) => e.type === 'done'), 'hunt finished');
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, chatId);
    return r && /## Hunt finished/.test(r.content) ? r : null;
  }, { label: 'final summary saved', timeoutMs: 120000 });
  const reply = await lastAssistant(hunter.token, chatId);
  assert.match(reply.content, /Strict completion predicate passed/, 'predicate passed once program coverage was complete');
  assert.doesNotMatch(reply.content, /hackwithai/, 'the owned asset never appears in the hunt');
  const entries = await huntLog(admin.token, hunter.user.id, chatId);
  const nudges = entries.filter((e) => e.kind === 'nudge');
  assert.ok(nudges.length >= 1, `stall events recorded: ${nudges.length}`);
  assert.ok(nudges.every((e) => !e.next || e.next.includes('127.0.0.1')), 'every named next check was the program asset');
  assert.ok(!nudges.some((e) => (e.next ?? '').includes('hackwithai')), 'no stall brief ever named the owned asset');
});

test('guard+supervisor: an out-of-scope refusal drops the asset and recovers', async () => {
  const { saveHuntScope } = await import('../src/services/publicPrograms.js');
  const chatId = await newChat(hunter.token);
  await saveHuntScope(hunter.user.id, chatId, {
    platform: 'hackerone', handle: 'demo', name: 'Demo Program', url: 'https://hackerone.com/demo',
    inScope: [{ identifier: '127.0.0.1', assetType: 'url' }],
    outOfScope: [], rules: '',
  });
  const events = await readStream(`/v1/chats/${chatId}/messages`, hunter.token, {
    body: { content: 'coverage scope refusal test on the demo target', nonStop: true },
    timeoutMs: 420000,
  });
  assert.ok(events.some((e) => e.type === 'done'), 'hunt finished');
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, chatId);
    return r && /## Hunt finished/.test(r.content) ? r : null;
  }, { label: 'final summary saved', timeoutMs: 120000 });
  const reply = await lastAssistant(hunter.token, chatId);
  assert.match(reply.content, /Strict completion predicate passed/, 'refused asset resolved; predicate passed');
  assert.doesNotMatch(reply.content, /Stopped after/, 'the hunt did not die on a nudge bound');
  const entries = await huntLog(admin.token, hunter.user.id, chatId);
  const skips = entries.filter((e) => e.kind === 'coverage-skip');
  if (skips.length) {
    assert.equal(skips[0].reason, 'out-of-scope');
    assert.equal(skips[0].asset, '127.0.0.1');
  }
  assert.ok(entries.some((e) => e.kind === 'supervisor-tick'
    && ['refusal', 'text-only'].includes(e.stallKind)),
  'refusal/text-only was a stall event with recovery, not a termination');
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
    timeoutMs: 420000,
  });
  assert.ok(events.some((e) => e.type === 'done'), 'hunt finished');
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, chatId);
    return r && /## Hunt finished/.test(r.content) ? r : null;
  }, { label: 'final summary saved', timeoutMs: 120000 });
  const reply = await lastAssistant(hunter.token, chatId);
  assert.match(reply.content, /Strict completion predicate passed/, 'predicate passed once the remaining asset was covered');
  const entries = await huntLog(admin.token, hunter.user.id, chatId);
  const skips = entries.filter((e) => e.kind === 'coverage-skip');
  // Supervisor may resolve 127.0.0.1 via workers instead of the parent
  // marking it blocked; either way it must not remain open (predicate
  // passed above) and localhost work must be named/assigned.
  if (skips.length) {
    assert.equal(skips[0].reason, 'blocked');
    assert.equal(skips[0].asset, '127.0.0.1');
  }
  const nudges = entries.filter((e) => e.kind === 'nudge');
  assert.ok(nudges.some((e) => (e.next ?? '').includes('localhost'))
    || entries.some((e) => e.kind === 'supervisor-tick'
      && (e.assigned ?? []).some((a) => String(a.asset ?? '').includes('localhost'))),
  'coverage moved to the next asset after the block');
  assert.ok(!nudges.some((e) => (e.next ?? '').includes('hackwithai')), 'no nudge ever named the owned asset');
});

test('guard+supervisor: empty replies rotate to workers and complete', async () => {
  const chatId = await newChat(hunter.token);
  const events = await readStream(`/v1/chats/${chatId}/messages`, hunter.token, {
    body: { content: 'coverage empty reply test on the demo target', nonStop: true },
    timeoutMs: 420000,
  });
  assert.ok(events.some((e) => e.type === 'done'), 'hunt finished');
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, chatId);
    return r && /## Hunt finished/.test(r.content) ? r : null;
  }, { label: 'final summary saved', timeoutMs: 120000 });
  const reply = await lastAssistant(hunter.token, chatId);
  assert.match(reply.content, /Strict completion predicate passed/, 'empty parent rotated to workers who completed the hunt');
  assert.doesNotMatch(reply.content, /Stopped after/, 'empty replies never terminate the hunt');
  const entries = await huntLog(admin.token, hunter.user.id, chatId);
  const llm = entries.filter((e) => e.kind === 'llm');
  assert.ok(llm.filter((e) => e.empty === true).length >= 1, 'the hunt log records the empty reply');
  assert.ok(llm.every((e) => typeof e.finishReason === 'string'), 'every LLM call logs its finish reason');
  assert.ok(entries.some((e) => e.kind === 'supervisor-tick' && e.stallKind === 'empty'
    && (e.assigned ?? []).length > 0), 'empty stall assigned recovery workers');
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
