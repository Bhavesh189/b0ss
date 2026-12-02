/**
 * Second push of the round: agent goals (with their own runs), the public
 * Feed of DISCLOSED bugs only, Library grouping/preview, and the War Room
 * graph. Mock LLM + mock platforms; no real AI or platform calls.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.BUGCROWD_PUBLIC_ORIGIN = 'http://127.0.0.1:11436';
process.env.ADMIN_EMAILS = 'feed-admin@gmail.com';
const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { request, auth, signup } = t;
const goals = await import('../src/services/goals.js');
const S = await import('../src/services/scheduler.js');
const { buildTools, runTool } = await import('../src/services/tools.js');
const platform = await import('../src/services/platform.js');
const showcase = await import('../src/services/showcase.js');
const { PlatformSubmission } = await import('../src/db/models/billing.js');
const { User } = await import('../src/db/models/account.js');
const mocks = await import('../tools/mock-platforms.js');

let alice;
let bob;
let chatId;

async function callTool(userId, name, args, job = null, chat = chatId) {
  const ctx = { userId, chatId: chat, job };
  const tools = buildTools(ctx);
  return runTool(ctx, tools, { id: `call_${name}`, name, arguments: JSON.stringify(args) });
}

test('setup accounts', async () => {
  alice = await signup('Alice Goals');
  bob = await signup('Bob Other');
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'recon example.com' });
  chatId = chat.body.id;
});

test('goals: agent and sub-agent goals show their creator; user can pause, resume, delete', async () => {
  const fakeJob = { _id: '6b0000000000000000000001', kind: 'turn', title: 'Hunt' };
  const sub = { _id: '6b0000000000000000000002', kind: 'subagent', title: 'Subdomain sweep' };
  const a = await callTool(alice.user.id, 'create_goal', { title: 'Test staging auth', target: 'staging.example.com', reason: 'Login page leaks a debug header' }, fakeJob);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.goal.createdBy.kind, 'agent');
  const b = await callTool(alice.user.id, 'create_goal', { title: 'Check old API version', inMinutes: 30 }, sub);
  assert.equal(b.goal.createdBy.kind, 'subagent');
  assert.equal(b.goal.createdBy.label, 'Subdomain sweep');
  assert.ok(b.goal.runAt, 'scheduled goal has a run time');

  const list = await request.get('/v1/goals').set(auth(alice.token));
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 2);
  // Not visible to someone else.
  assert.equal((await request.get('/v1/goals').set(auth(bob.token))).body.items.length, 0);
  assert.equal((await request.patch(`/v1/goals/${b.goal.id}`).set(auth(bob.token)).send({ status: 'paused' })).status, 404);

  // A user cannot fake the creator.
  const forged = await request.post('/v1/goals').set(auth(alice.token)).send({ title: 'x', createdBy: { kind: 'agent' } });
  assert.equal(forged.status, 400);

  const paused = await request.patch(`/v1/goals/${b.goal.id}`).set(auth(alice.token)).send({ status: 'paused' });
  assert.equal(paused.body.status, 'paused');
  const resumed = await request.patch(`/v1/goals/${b.goal.id}`).set(auth(alice.token)).send({ status: 'open' });
  assert.equal(resumed.body.status, 'open');

  const upd = await callTool(alice.user.id, 'update_goal', { goalId: a.goal.id, progress: 40, nextStep: 'Replay login with header' }, fakeJob);
  assert.equal(upd.goal.progress, 40);
  const done = await callTool(alice.user.id, 'complete_goal', { goalId: a.goal.id, outcome: 'Header only on staging; no impact' }, fakeJob);
  assert.equal(done.goal.status, 'done');

  const del = await request.delete(`/v1/goals/${a.goal.id}`).set(auth(alice.token));
  assert.equal(del.status, 204);
  // Goal runs are not listed as ordinary schedules.
  const scheds = await request.get('/v1/schedules').set(auth(alice.token));
  if (scheds.status === 200) assert.ok(!(scheds.body.items ?? scheds.body).some?.((s) => s.kind === 'goal'));
});

test('goals: a due goal starts its own hunt; a user without balance gets it paused instead', async () => {
  const fakeJob = { _id: '6b0000000000000000000003', kind: 'turn', title: 'Hunt' };
  const g = await callTool(alice.user.id, 'create_goal', { title: 'Follow up on /graphql', inMinutes: 5 }, fakeJob);
  const res = await S.schedulerTick({ now: new Date(Date.now() + 6 * 60_000) });
  const mine = res.find((r) => r.fired && r.chatId);
  assert.ok(mine, JSON.stringify(res));
  const after = (await goals.listGoals(alice.user.id)).items.find((x) => x.id === g.goal.id);
  assert.equal(after.status, 'in_progress');
  assert.ok(after.chatId);
  assert.equal(after.runCount, 1);

  // Bob has no balance and is not an admin: his goal pauses instead of running for free.
  await User.updateOne({ _id: bob.user.id }, { $set: { credits: 0, freeMessagesUsed: 1 } });
  const bg = await goals.createGoal(bob.user.id, { title: 'Bob goal', inMinutes: 5 }, { createdBy: { kind: 'agent', label: 'B0SS' } });
  const res2 = await S.schedulerTick({ now: new Date(Date.now() + 6 * 60_000) });
  assert.ok(res2.some((r) => r.skipped === 'recharge_required'), JSON.stringify(res2));
  const bobGoal = (await goals.listGoals(bob.user.id)).items.find((x) => x.id === bg.id);
  assert.equal(bobGoal.status, 'paused');
});

test('feed: nothing before disclosure; HackerOne disclosure verified via API shows up credited to B0SS only', async () => {
  const h1 = await request.post('/v1/armory/platforms/hackerone/connect').set(auth(alice.token)).send({ credentials: { username: 'alice-h1', token: 'valid-token' } });
  assert.equal(h1.status, 200);
  for (let i = 0; i < 50; i += 1) {
    if ((await platform.findPrograms(alice.user.id, { query: 'example' })).some((p) => p.handle === 'example')) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const example = (await platform.findPrograms(alice.user.id, { query: 'example' })).find((p) => p.handle === 'example');
  const draft = await platform.draftReport(alice.user.id, chatId, { programId: example.programId, title: 'SSRF in image proxy', severity: 'critical', asset: 'api.example.com', body: '## Steps\n1. secret payload http://169.254.169.254/', impact: 'Cloud metadata read' });
  const { approval } = await platform.requestSubmission(alice.user.id, draft.id, { chatId });
  assert.equal((await request.post(`/v1/approvals/${approval.id}/approve`).set(auth(alice.token)).send({})).status, 200);
  let sub = await PlatformSubmission.findById(draft.id).lean();
  assert.equal(sub.status, 'submitted');

  // Filed but not disclosed: not in the feed, even after a check.
  const check = await callTool(alice.user.id, 'check_disclosure', { submission: String(sub._id) });
  assert.equal(check.disclosed, false);
  let pub = await request.get('/v1/public/feed');
  assert.equal(pub.status, 200);
  assert.equal(pub.body.items.length, 0);

  // The program discloses it on HackerOne.
  mocks.discloseMockReport(sub.platformReportId, '2026-12-20T10:00:00Z');
  const check2 = await callTool(alice.user.id, 'check_disclosure', { submission: String(sub._id) });
  assert.equal(check2.disclosed, true, JSON.stringify(check2));
  pub = await request.get('/v1/public/feed');
  assert.equal(pub.body.items.length, 1);
  const item = pub.body.items[0];
  assert.equal(item.credit, 'B0SS');
  assert.equal(item.priority, 'P1');
  assert.equal(item.title, 'SSRF in image proxy');
  assert.equal(item.publicUrl, `https://hackerone.com/reports/${sub.platformReportId}`);
  const raw = JSON.stringify(pub.body);
  assert.ok(!raw.includes('Alice'), 'never the user\'s name');
  assert.ok(!raw.includes(alice.user.id), 'never the user id');
  assert.ok(!raw.includes('169.254'), 'never the PoC body');
  assert.ok(!raw.includes('userId'));
  assert.ok(item.timeline.some((s) => s.label === 'Publicly disclosed'));

  // Owner opts out: gone from the public feed, still in "mine".
  const mine = await request.get('/v1/feed').set(auth(alice.token));
  assert.equal(mine.body.mine.length, 1);
  assert.equal((await request.patch(`/v1/feed/${item.id}`).set(auth(bob.token)).send({ optedOut: true })).status, 404);
  const out = await request.patch(`/v1/feed/${item.id}`).set(auth(alice.token)).send({ optedOut: true });
  assert.equal(out.body.optedOut, true);
  assert.equal((await request.get('/v1/public/feed')).body.items.length, 0);
  await request.patch(`/v1/feed/${item.id}`).set(auth(alice.token)).send({ optedOut: false });
  assert.equal((await request.get('/v1/public/feed')).body.items.length, 1);

  // Admin hide (admins only).
  assert.equal((await request.patch(`/v1/admin/feed/${item.id}`).set(auth(alice.token)).send({ hidden: true })).status, 403);
  const admin = await t.signupAdmin('Admin Feed', 'feed-admin@gmail.com');
  const hid = await request.patch(`/v1/admin/feed/${item.id}`).set(auth(admin.token)).send({ hidden: true });
  assert.equal(hid.status, 200, JSON.stringify(hid.body));
  assert.equal((await request.get('/v1/public/feed')).body.items.length, 0);
  await request.patch(`/v1/admin/feed/${item.id}`).set(auth(admin.token)).send({ hidden: false });
});

test('feed: Bugcrowd needs a real public disclosure page that names the report', async () => {
  const sub = await PlatformSubmission.create({ userId: alice.user.id, chatId, platform: 'bugcrowd', programName: 'Bugcrowd Example', title: 'Open redirect on login', severity: 'medium', body: 'x', status: 'submitted', platformReportId: 'bc-77' });
  const uuid = crypto.randomUUID();
  // Wrong host, wrong path, page missing: all refused.
  for (const url of ['https://evil.example/disclosures/' + uuid, 'http://127.0.0.1:11436/submissions/' + uuid, `http://127.0.0.1:11436/disclosures/${uuid}/x`]) {
    const r = await request.post(`/v1/platform/submissions/${sub._id}/disclosure`).set(auth(alice.token)).send({ url });
    assert.equal(r.status, 400, url);
  }
  // A page that is public but is about another report: refused.
  mocks.BC_DISCLOSURES.set(uuid, 'Something else entirely');
  assert.equal((await request.post(`/v1/platform/submissions/${sub._id}/disclosure`).set(auth(alice.token)).send({ url: `http://127.0.0.1:11436/disclosures/${uuid}/x` })).status, 400);
  mocks.BC_DISCLOSURES.set(uuid, 'Open redirect on login');
  // Bob can't publish Alice's report.
  assert.equal((await request.post(`/v1/platform/submissions/${sub._id}/disclosure`).set(auth(bob.token)).send({ url: `http://127.0.0.1:11436/disclosures/${uuid}/x` })).status, 404);
  const ok = await request.post(`/v1/platform/submissions/${sub._id}/disclosure`).set(auth(alice.token)).send({ url: `http://127.0.0.1:11436/disclosures/${uuid}/x` });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.priority, 'P3');
  assert.equal(ok.body.credit, 'B0SS');
  const pub = await request.get('/v1/public/feed');
  assert.ok(pub.body.items.some((i) => i.platform === 'bugcrowd'));
});

test('library: agent files are auto-saved, grouped by hunt, previewable', async () => {
  const w = await callTool(alice.user.id, 'file_write', { path: 'logs/nmap-example.log', content: 'PORT 443 open\n' });
  assert.ok(w.libraryFileId, JSON.stringify(w));
  const scratch = await callTool(alice.user.id, 'file_write', { path: 'tmp/raw.txt', content: 'scratch' });
  assert.equal(scratch.libraryFileId, undefined, 'scratch stays out of the Library');
  const r = await callTool(alice.user.id, 'write_report', { title: 'SSRF writeup', markdown: '# SSRF\nDetails' });
  assert.ok(r.markdownFile && r.file);

  const list = await request.get('/v1/files').query({ chatId }).set(auth(alice.token));
  assert.equal(list.status, 200);
  const names = list.body.items.map((f) => f.name);
  assert.ok(names.includes('nmap-example.log'));
  assert.ok(names.includes('SSRF writeup.md'));
  assert.ok(names.includes('SSRF writeup.pdf'));
  assert.ok(list.body.items.every((f) => f.chatId === chatId));
  const log = list.body.items.find((f) => f.name === 'nmap-example.log');
  assert.equal(log.category, 'log');
  assert.equal(log.source, 'agent');
  const prev = await request.get(`/v1/files/${log.id}/preview`).set(auth(alice.token));
  assert.equal(prev.status, 200);
  assert.match(prev.body.text, /PORT 443/);
  assert.equal((await request.get(`/v1/files/${log.id}/preview`).set(auth(bob.token))).status, 404);
  const search = await request.get('/v1/files').query({ q: 'nmap' }).set(auth(alice.token));
  assert.equal(search.body.items.length, 1);
});

test('war room: nodes, links, chains with combined impact, timeline, isolation', async () => {
  const host = await callTool(alice.user.id, 'add_graph_node', { type: 'asset', label: 'api.example.com' });
  assert.equal(host.node.target, 'example.com');
  const f1 = await callTool(alice.user.id, 'add_graph_node', { type: 'finding', label: 'Open redirect on /login', severity: 'low', evidence: '302 to attacker', parentId: host.node.id });
  const f2 = await callTool(alice.user.id, 'add_graph_node', { type: 'finding', label: 'OAuth token in Referer', severity: 'medium', evidence: 'token leaks', parentId: host.node.id });
  const again = await callTool(alice.user.id, 'add_graph_node', { type: 'finding', label: 'open redirect on /login', severity: 'medium' });
  assert.equal(again.created, false, 'same finding is updated, not duplicated');
  const link = await callTool(alice.user.id, 'link_findings', { from: f1.node.id, to: f2.node.id, relation: 'leads_to' });
  assert.equal(link.ok, true);
  const chain = await callTool(alice.user.id, 'propose_chain', { title: 'Redirect + token leak = ATO', steps: [f1.node.id, f2.node.id], impact: 'Account takeover', severity: 'critical' });
  assert.equal(chain.chain.severity, 'critical');
  const bad = await callTool(alice.user.id, 'propose_chain', { title: 'x', steps: [f1.node.id, 'node_nope'], impact: 'y' });
  assert.equal(bad.ok, false);

  const g = await request.get('/v1/warroom').set(auth(alice.token));
  assert.equal(g.status, 200);
  assert.equal(g.body.targets[0].target, 'example.com', JSON.stringify(g.body.targets));
  assert.equal(g.body.targets[0].findings, 2);
  assert.equal(g.body.nodes.length, 3);
  assert.ok(g.body.edges.length >= 3);
  assert.equal(g.body.chains.length, 1);
  assert.equal((await request.get('/v1/warroom').set(auth(bob.token))).body.nodes.length, 0);

  const ch = await request.patch(`/v1/warroom/chains/${g.body.chains[0].id}`).set(auth(alice.token)).send({ status: 'confirmed' });
  assert.equal(ch.body.status, 'confirmed');
  const tl = await request.get(`/v1/warroom/timeline/${chatId}`).set(auth(alice.token));
  assert.equal(tl.status, 200);
  assert.ok(Array.isArray(tl.body.items));
  assert.equal((await request.get(`/v1/warroom/timeline/${chatId}`).set(auth(bob.token))).status, 404);
  const del = await request.delete(`/v1/warroom/nodes/${f2.node.id}`).set(auth(alice.token));
  assert.equal(del.status, 204);
  const g2 = await request.get('/v1/warroom').set(auth(alice.token));
  assert.equal(g2.body.chains.length, 0, 'a chain with a deleted step goes too');
});

test('teardown', async () => {
  await t.teardown();
});
