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
const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { request, auth, signup, signupAdmin, readStream } = t;
const { addOwnedAsset } = await import('../src/services/scope.js');
const {
  buildCoverageChecklist,
  coverageStatus,
  coverageNudgeText,
  isItemCovered,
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
  (await request.get(`/v1/admin/hunt-logs/${userId}/${chatId}`).set(auth(adminToken))).body.entries;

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
  assert.equal(list.total, 20);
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
  assert.equal(capped.total, 100);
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
  assert.equal(status.total, 10);
  assert.equal(status.covered, 0);
  assert.equal(status.complete, false);
  assert.equal(status.next.playbookId, 'headers-cors-cookies');
  assert.match(coverageNudgeText(status), /Next uncovered check: headers-cors-cookies on example\.com/);
  assert.match(coverageNudgeText(status), /Coverage so far: 0\/10/);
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
  assert.equal(done.covered, 10);
  assert.equal(coverageStatus(buildCoverageChecklist({ assets: [] }), []).complete, true);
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
  assert.ok(nudges.length >= 9, `the guard nudged the hunt back repeatedly: ${nudges.length} nudges`);
  assert.ok(nudges.some((e) => e.huntCompleteRejected), 'an early hunt_complete was rejected, not accepted');
  const playbooks = entries.filter((e) => e.kind === 'tool' && e.tool === 'get_playbook');
  assert.equal(playbooks.length, 10, 'every playbook was actually consulted before the hunt ended');
  const fetches = entries.filter((e) => e.kind === 'tool' && e.tool === 'http_fetch');
  assert.equal(fetches.length, 10, 'every playbook was actually tested before the hunt ended');
  const end = entries.find((e) => e.kind === 'end');
  assert.equal(end.outcome, 'completed');
  assert.match(end.reason, /Coverage checklist complete/);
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
  assert.match(reply.content, /Coverage 0\/10/, 'end reason says what was left uncovered');
  assert.match(reply.content, /Full hunt report saved to the Library/, 'end-of-hunt report still written on a nudge-bound end');
  const entries = await huntLog(admin.token, hunter.user.id, chatId);
  const nudges = entries.filter((e) => e.kind === 'nudge');
  assert.equal(nudges.length, 2, 'exactly the configured max nudges, no empty loop');
  const end = entries.find((e) => e.kind === 'end');
  assert.equal(end.outcome, 'completed');
  assert.match(end.reason, /after 2 nudges/);
});

test('teardown', async () => {
  await t.teardown();
});
