/**
 * Gap 6 — self-made helper agents + concurrency (mock LLM only, no real AI).
 *
 *  - the agent defines its own specialists on the fly (free-form title + brief
 *    it writes) and their summaries come back into the parent turn;
 *  - two independent LLM-only sub-agents run concurrently (overlap proven,
 *    not just sequential completion);
 *  - at most 2 running sub-agents per parent: a 3rd concurrent spawn is refused;
 *  - sub-agent spend rolls up to the parent hunt's token cap;
 *  - sub-agents inherit the same scope guardrail as the parent.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

process.env.TEST_PORT_BASE = '26434';
process.env.ADMIN_EMAILS = 'sub-admin@example.com';
const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { request, auth, signup, signupAdmin, readStream } = t;
const { Job } = await import('../src/db/models/ops.js');
const { spawnSubagent, runTurn, AGENT_MAX_SUBAGENTS_PER_PARENT } = await import('../src/services/agent.js');
const { runMetered } = await import('../src/services/metering.js');
const { addOwnedAsset } = await import('../src/services/scope.js');
const { buildTools, runTool } = await import('../src/services/tools.js');
const { addMessage } = await import('../src/services/chats.js');

const PB = Number(process.env.TEST_PORT_BASE || 26434);
const TARGET = `http://127.0.0.1:${PB + 1}/target-page`;

async function waitFor(fn, { timeoutMs = 30000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
const newChat = async (token) => (await request.post('/v1/chats').set(auth(token)).send({})).body.id;
const messages = async (token, chatId) => (await request.get(`/v1/chats/${chatId}/messages`).set(auth(token))).body.items;
const lastAssistant = async (token, chatId) =>
  [...(await messages(token, chatId))].reverse().find((m) => m.role === 'assistant');
const mockRequests = async () => (await fetch(`http://127.0.0.1:${PB}/__requests`).then((r) => r.json()));

let admin;
let hunter;
let chatId;

test('setup: admin + hunter, owned asset, free message burned', async () => {
  admin = await signupAdmin('Sub Admin', 'sub-admin@example.com');
  hunter = await signup('Sub Hunter');
  await addOwnedAsset(hunter.user.id, { identifier: '127.0.0.1' });
  chatId = await newChat(hunter.token);
  const events = await readStream(`/v1/chats/${chatId}/messages`, hunter.token, { body: { content: 'hello there' } });
  assert.ok(events.some((e) => e.type === 'done'), 'first turn finished');
});

test('agent-defined specialist: free-form brief, summary merged into the parent, spend rolled up', async () => {
  const chat = await newChat(hunter.token);
  const events = await readStream(`/v1/chats/${chat}/messages`, hunter.token, {
    body: { content: 'please use a sub-agent to scan subdomains' },
    timeoutMs: 60000,
  });
  assert.ok(events.some((e) => e.type === 'done'), 'turn finished');
  const reply = await lastAssistant(hunter.token, chat);
  assert.match(reply.content, /3 subdomains/, 'final reply carries the sub-agent summary');

  // The specialist was defined by the agent itself: free-form title + brief.
  const child = await Job.findOne({ kind: 'subagent', chatId: chat }).lean();
  assert.ok(child, 'a sub-agent job exists');
  assert.equal(child.title, 'Subdomain scan');
  assert.equal(child.payload.brief, 'Run a subdomain scan and report what you find.');
  // The child made exactly one mock-LLM call (100 prompt + 50 completion).
  assert.equal(child.usage?.promptTokens, 100);
  assert.equal(child.usage?.completionTokens, 50);

  // The result reached the parent's next LLM turn: it is in the parent job's
  // checkpoint transcript as a user message (takeInbox clears the payload
  // copy, so the transcript is the proof it was fed back in).
  const parent = await Job.findOne({ kind: 'turn', chatId: chat }).sort({ createdAt: -1 }).lean();
  const merged = (parent.payload?.checkpoint?.messages ?? []).find(
    // Architecture upgrade: the summary arrives framed as untrusted data.
    (m) => m.role === 'user' && /Sub-agent finished:/.test(m.content) && m.content.includes('UNTRUSTED_TOOL_OUTPUT') && /Title: Subdomain scan/.test(m.content) && /Sub-agent summary: found 3 subdomains/.test(m.content),
  );
  assert.ok(merged, 'sub-agent summary was merged into the parent transcript');
  // …and the child's spend rolled up onto the parent job.
  assert.equal(parent.payload?.subagentTokens, 150);
  assert.equal(parent.payload?.subagentCalls, 1);
});

test('cap: a 3rd concurrent spawn is refused when 2 are already running for the parent', async () => {
  assert.equal(AGENT_MAX_SUBAGENTS_PER_PARENT, 2);
  const parentId = new mongoose.Types.ObjectId();
  // Two siblings already active for this parent (queued counts: they have
  // started, neither has finished). Created directly so the worker cannot
  // finish one mid-test and drop the count below the cap.
  const sibs = [];
  for (const title of ['Sibling A', 'Sibling B']) {
    // runAfter in the future: queued (so they count as running for the cap)
    // but never due, so the live worker cannot claim and finish one mid-test.
    sibs.push(await Job.create({ userId: hunter.user.id, kind: 'subagent', chatId, title, payload: { brief: 'hold', chatId }, depth: 1, parentJobId: parentId, status: 'queued', runAfter: new Date(Date.now() + 3600_000) }));
  }
  try {
    await assert.rejects(
      () => spawnSubagent(hunter.user.id, { chatId, parentJobId: parentId, title: 'Sibling C', brief: 'one too many', depth: 1 }),
      (err) => err.code === 'rate_limited',
      '3rd spawn refused with rate_limited',
    );
    // One slot free again: the same spawn now succeeds.
    await Job.deleteOne({ _id: sibs[0]._id });
    const ok = await spawnSubagent(hunter.user.id, { chatId, parentJobId: parentId, title: 'Sibling C', brief: 'fits now', depth: 1 });
    assert.ok(ok._id, 'spawn succeeds once a slot frees up');
    await Job.deleteOne({ _id: ok._id });
  } finally {
    await Job.deleteMany({ _id: { $in: sibs.map((s) => s._id) } });
  }
});

test('concurrency: two LLM-only sub-agents run at the same time (overlap, not sequential)', async () => {
  const parentId = new mongoose.Types.ObjectId();
  const a = await spawnSubagent(hunter.user.id, { chatId, parentJobId: parentId, title: 'Overlap A', brief: 'recon A: report what you find', depth: 1 });
  const b = await spawnSubagent(hunter.user.id, { chatId, parentJobId: parentId, title: 'Overlap B', brief: 'recon B: report what you find', depth: 1 });
  // Poll fast: both jobs take ~50ms+ (Mongo + mock-LLM round trip each), so a
  // 2ms poll must catch a moment when both are `running` at once.
  let overlapped = false;
  let seen = null;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const docs = await Job.find({ _id: { $in: [a._id, b._id] } }, { status: 1, startedAt: 1, finishedAt: 1 }).lean();
    seen = docs;
    if (docs.length === 2 && docs.every((d) => d.status === 'running')) {
      overlapped = true;
      break;
    }
    if (docs.length === 2 && docs.every((d) => d.status === 'done')) break;
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.equal(overlapped, true, `both sub-agents running at once; last seen: ${JSON.stringify(seen)}`);
  await waitFor(async () => {
    const n = await Job.countDocuments({ _id: { $in: [a._id, b._id] }, status: 'done' });
    return n === 2 ? true : null;
  }, { label: 'both sub-agents done' });
  const done = await Job.find({ _id: { $in: [a._id, b._id] } }, { status: 1, startedAt: 1, finishedAt: 1 }).lean();
  // Timestamps agree with the poll: each started before the other finished.
  const [da, db] = done;
  assert.ok(da.startedAt < db.finishedAt && db.startedAt < da.finishedAt, 'startedAt/finishedAt overlap');
});

test('spend roll-up: sub-agent tokens trip the parent turn cap before any parent LLM call', async () => {
  const chat = await newChat(hunter.token);
  const userMessage = await addMessage(hunter.user.id, chat, { role: 'user', content: 'hunt the demo target' });
  // A turn whose sub-agents already spent far more than any turn budget.
  // runAfter is in the future so the live worker never claims it first.
  const job = await Job.create({
    userId: hunter.user.id, kind: 'turn', chatId: chat, title: 'Cap test',
    payload: { chatId: chat, userMessageId: userMessage.id, subagentTokens: 1_000_000_000, subagentCalls: 3 },
    status: 'queued', runAfter: new Date(Date.now() + 3600_000),
  });
  const before = (await mockRequests()).length;
  const fresh = await Job.findById(job._id);
  await assert.rejects(
    () => runMetered({ userId: hunter.user.id, chatId: chat, jobId: String(job._id), kind: 'turn' }, () => runTurn(fresh)),
    (err) => err.code === 'budget_exceeded',
    'parent cap trips on rolled-up sub-agent spend',
  );
  // The cap fired before the first LLM call of this turn: no new request.
  assert.equal((await mockRequests()).length, before, 'no LLM call was made for the capped turn');
});

test('scope: a sub-agent attempting an out-of-scope target is refused (in-scope control passes)', async () => {
  const subJob = await Job.create({
    userId: hunter.user.id, kind: 'subagent', chatId, title: 'Scope probe',
    payload: { brief: 'probe scope', chatId }, depth: 1, parentJobId: new mongoose.Types.ObjectId(),
    status: 'running', runAfter: new Date(), leaseOwner: 'test', leaseUntil: new Date(Date.now() + 3600_000),
  });
  // The sub-agent's own toolset (same buildTools as the parent, minus the
  // ask-the-user tools — exactly what runSubagent hands it).
  const tools = buildTools({ userId: hunter.user.id, chatId, job: subJob }).filter(
    (tl) => !['request_approval', 'request_vault_secret', 'react_to_message'].includes(tl.name),
  );
  const ctx = { userId: hunter.user.id, chatId, job: subJob };
  const refused = await runTool(ctx, tools, { id: 't-oos', name: 'http_fetch', arguments: JSON.stringify({ url: 'https://out-of-scope.example.com/' }) });
  assert.equal(refused.ok, false);
  assert.match(String(refused.error), /not in scope/i, 'out-of-scope fetch refused for the sub-agent');
  const allowed = await runTool(ctx, tools, { id: 't-ok', name: 'http_fetch', arguments: JSON.stringify({ url: TARGET }) });
  assert.equal(allowed.ok, true, 'in-scope fetch still works for the sub-agent');
  await Job.deleteOne({ _id: subJob._id });
});

test('LLM-driven out-of-scope sub-agent: the scope refusal reaches the parent reply', async () => {
  const chat = await newChat(hunter.token);
  const events = await readStream(`/v1/chats/${chat}/messages`, hunter.token, {
    body: { content: 'sub-agent out-of-scope test: send a sub-agent to fetch the out-of-scope host' },
    timeoutMs: 60000,
  });
  assert.ok(events.some((e) => e.type === 'done'), 'turn finished');
  const reply = await lastAssistant(hunter.token, chat);
  assert.match(reply.content, /refused \(out of scope\)/, 'parent reply carries the sub-agent refusal');
  const child = await Job.findOne({ kind: 'subagent', chatId: chat }).lean();
  assert.ok(child, 'a sub-agent job exists');
  assert.equal(child.title, 'Out-of-scope probe');
});

test('teardown', async () => {
  await t.teardown();
});
