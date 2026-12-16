/**
 * Gap 7 — non-stop coverage for sub-agents (mock LLM only, no real AI).
 *
 *  - a sub-agent that ends early without covering its item does NOT end the
 *    hunt: the Cycle 9 supervisor records a stall and assigns recovery
 *    workers until the strict predicate passes;
 *  - a sub-agent's real testing activity counts as coverage for the parent;
 *  - completion is predicate-only (never a nudge bound), report intact.
 *
 * The worker is OFF in this file: turn jobs are created directly and runTurn
 * is called by hand, so a sub-agent result can be seeded into the parent's
 * inbox before the turn starts. (The full LLM-driven version — parent spawns
 * a real sub-agent mid-hunt — needs the mock-llm branch the coordinator is
 * merging; see human-hunter-code-d.md.)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

process.env.TEST_PORT_BASE = '26434';
process.env.ADMIN_EMAILS = 'sub-admin@example.com';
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
const t = await setup({ startWorker: false });
const { request, auth, signup, signupAdmin } = t;
const { Job } = await import('../src/db/models/ops.js');
const { runTurn, runSubagent, mergeSubagentCoverage, subagentEmptyNudgeText } = await import('../src/services/agent.js');
const { runMetered } = await import('../src/services/metering.js');
const { enqueueJob } = await import('../src/services/jobs.js');
const { addOwnedAsset } = await import('../src/services/scope.js');
const { addMessage } = await import('../src/services/chats.js');
const { buildCoverageChecklist, coverageStatus } = await import('../src/services/huntCoverage.js');
const { PLAYBOOKS } = await import('../src/services/playbooks.js');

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
  // A 42-playbook hunt writes ~260 log lines; the endpoint defaults to the
  // last 200, which would drop the earliest nudges / coverage-skips.
  (await request.get(`/v1/admin/hunt-logs/${userId}/${chatId}?limit=500`).set(auth(adminToken))).body.entries;

let admin;
let hunter;

/** Drive parent + queued supervisor workers by hand (worker loop off). */
async function driveHunt(job, chat) {
  for (let round = 0; round < 100; round += 1) {
    const fresh = await Job.findById(job._id);
    try {
      await runMetered({ userId: hunter.user.id, chatId: chat, jobId: String(job._id), kind: 'turn' }, () => runTurn(fresh));
      return 'done';
    } catch (err) {
      if (!err.waiting) throw err;
    }
    const queued = await Job.find({ kind: 'subagent', chatId: chat, status: { $in: ['queued', 'waiting'] } }).lean();
    for (const kid of queued) {
      await runMetered({ userId: hunter.user.id, chatId: chat, jobId: String(kid._id), kind: 'subagent' }, () => runSubagent(kid));
      await Job.updateOne({ _id: kid._id }, { $set: { status: 'done' } });
    }
  }
  throw new Error('driveHunt did not finish');
}

/** A non-stop turn job whose inbox already holds one finished sub-agent. */
async function seededNonStopTurn({ content, subagentResult }) {
  const chat = await newChat(hunter.token);
  const userMessage = await addMessage(hunter.user.id, chat, { role: 'user', content });
  const job = await enqueueJob(hunter.user.id, {
    kind: 'turn', chatId: chat, title: 'Non-stop sub-agent test',
    payload: { chatId: chat, userMessageId: userMessage.id, nonStop: true },
    runAfter: new Date(Date.now() + 3600_000), // worker is off; never claimed
  });
  await Job.updateOne({ _id: job._id }, { $set: { 'payload.subagentResults': [subagentResult] } });
  await driveHunt(job, chat);
  return chat;
}

const emptyResult = (title = 'Recon helper', trigger = 'keep hunting guard test') => ({
  title,
  // The summary names the hunt task: the mock LLM keys its branches off the
  // LAST user message, which after the merge is this result — without the
  // trigger phrase it would fall through to the generic sub-agent branch and
  // spawn a second sub-agent instead of running the guard flow. A real
  // sub-agent summary mentions its task the same way.
  summary: `${trigger} on the demo target: looked around, nothing found.`,
  jobId: new mongoose.Types.ObjectId().toString(),
  tested: false,
  coverageActivity: [],
});

test('setup: admin + hunter, owned asset', async () => {
  admin = await signupAdmin('Sub Admin', 'sub-admin@example.com');
  hunter = await signup('Sub Hunter');
  await addOwnedAsset(hunter.user.id, { identifier: '127.0.0.1' });
  const { User } = await import('../src/db/models/account.js');
  await User.updateOne({ _id: hunter.user.id }, { $set: { credits: 100000000 } });
});

test('merge: a sub-agent result with no activity adds nothing; real activity counts', () => {
  const list = buildCoverageChecklist({ assets: [{ identifier: '127.0.0.1', assetType: 'url' }] });
  assert.equal(coverageStatus(list, []).complete, false);
  // Empty finish: no coverage progress.
  assert.deepEqual(mergeSubagentCoverage([], emptyResult()), []);
  assert.deepEqual(mergeSubagentCoverage([{ tool: 'http_fetch', host: '127.0.0.1' }], { coverageActivity: null }), [{ tool: 'http_fetch', host: '127.0.0.1' }]);
  // Real work from a sub-agent: every playbook consulted + tested.
  const activity = [];
  for (const p of PLAYBOOKS) {
    activity.push({ tool: 'get_playbook', playbookId: p.id, host: '127.0.0.1' });
    activity.push({ tool: 'http_fetch', host: '127.0.0.1' });
  }
  const merged = mergeSubagentCoverage([], { coverageActivity: activity });
  assert.equal(merged.length, activity.length);
  const done = coverageStatus(list, merged);
  assert.equal(done.complete, true, 'sub-agent activity completes the checklist');
  assert.equal(done.covered, PLAYBOOKS.length);
});

test('re-nudge text: names the next uncovered check; silent when coverage is complete', () => {
  const list = buildCoverageChecklist({ assets: [{ identifier: '127.0.0.1', assetType: 'url' }] });
  const open = coverageStatus(list, []);
  const text = subagentEmptyNudgeText({ title: 'Recon helper' }, open);
  assert.match(text, /Sub-agent "Recon helper" finished without testing anything/);
  assert.match(text, /Next uncovered check: headers-cors-cookies on 127\.0\.0\.1/);
  assert.match(text, /Do not call hunt_complete/);
  const closed = coverageStatus(list, PLAYBOOKS.flatMap((p) => [
    { tool: 'get_playbook', playbookId: p.id, host: '127.0.0.1' },
    { tool: 'http_fetch', host: '127.0.0.1' },
  ]));
  assert.match(subagentEmptyNudgeText({ title: 'Recon helper' }, closed), /no uncovered check left/);
});

test('an early-ending sub-agent does NOT end the hunt: supervisor recovers and finishes', async () => {
  const chat = await seededNonStopTurn({ content: 'keep hunting guard test on the demo target', subagentResult: emptyResult() });
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, chat);
    return r && /## Hunt finished/.test(r.content) ? r : null;
  }, { label: 'final summary saved' });
  const reply = await lastAssistant(hunter.token, chat);
  assert.match(reply.content, /## Hunt finished/, 'summary heading');
  assert.match(reply.content, /Strict completion predicate passed/, 'predicate-only completion');
  assert.match(reply.content, /report written|Full hunt report saved to the Library/, 'end-of-hunt report still written');
  const entries = await huntLog(admin.token, hunter.user.id, chat);
  const reNudges = entries.filter((e) => e.kind === 'nudge' && e.subagentEmpty);
  assert.equal(reNudges.length, 1, 'exactly one empty-result stall');
  assert.equal(reNudges[0].covered, 0, 'the empty result counted as zero coverage');
  assert.equal(reNudges[0].subagentTitle, 'Recon helper');
  assert.ok(entries.some((e) => e.kind === 'supervisor-tick'
    && (e.assigned ?? []).length > 0), 'supervisor assigned recovery workers');
  const playbooks = entries.filter((e) => e.kind === 'tool' && e.tool === 'get_playbook');
  assert.ok(playbooks.length >= 1, 'playbooks consulted by parent/workers');
  const end = entries.find((e) => e.kind === 'end');
  assert.equal(end.outcome, 'completed');
  assert.match(end.reason, /Strict completion predicate passed/);
});

test('stubborn model + empty sub-agent: supervisor workers complete it, report written', async () => {
  const chat = await seededNonStopTurn({ content: 'keep hunting guard stubborn test on the demo target', subagentResult: emptyResult('Recon helper', 'keep hunting guard stubborn test') });
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, chat);
    return r && /## Hunt finished/.test(r.content) ? r : null;
  }, { label: 'final summary saved' });
  const reply = await lastAssistant(hunter.token, chat);
  assert.match(reply.content, /## Hunt finished/, 'summary heading');
  assert.match(reply.content, /Strict completion predicate passed/, 'never nudge-bound completed; workers completed coverage');
  assert.doesNotMatch(reply.content, /Stopped after/, 'no nudge-bound end');
  assert.match(reply.content, /report written|Full hunt report saved to the Library/, 'end-of-hunt report still written');
  const entries = await huntLog(admin.token, hunter.user.id, chat);
  const nudges = entries.filter((e) => e.kind === 'nudge');
  assert.ok(nudges.some((e) => e.subagentEmpty), 'the empty-result stall fired');
  assert.ok(entries.some((e) => e.kind === 'supervisor-tick'
    && (e.assigned ?? []).length > 0), 'supervisor assigned recovery workers');
  const end = entries.find((e) => e.kind === 'end');
  assert.equal(end.outcome, 'completed');
  assert.match(end.reason, /Strict completion predicate passed/);
});

test('LLM-driven guard: parent spawns a sub-agent, it ends early, supervisor finishes', async () => {
  const chat = await newChat(hunter.token);
  const userMessage = await addMessage(hunter.user.id, chat, { role: 'user', content: 'non-stop subagent guard test on the demo target' });
  const job = await enqueueJob(hunter.user.id, {
    kind: 'turn', chatId: chat, title: 'Non-stop sub-agent guard test',
    payload: { chatId: chat, userMessageId: userMessage.id, nonStop: true },
    runAfter: new Date(Date.now() + 3600_000), // worker is off; never claimed
  });
  // Drive the parent by hand: it spawns the sub-agent, then pauses waiting.
  const driveParent = async () => {
    const fresh = await Job.findById(job._id);
    try {
      await runMetered({ userId: hunter.user.id, chatId: chat, jobId: String(job._id), kind: 'turn' }, () => runTurn(fresh));
      return 'done';
    } catch (err) {
      if (err.waiting) return 'waiting';
      throw err;
    }
  };
  assert.equal(await driveParent(), 'waiting', 'parent pauses on its sub-agent');
  const child = await Job.findOne({ kind: 'subagent', chatId: chat }).lean();
  assert.ok(child, 'parent spawned a sub-agent');
  assert.equal(child.title, 'XSS check');
  // Run the child by hand (worker is off in this file): it ends early with
  // no testing, so the parent must re-nudge rather than end the hunt.
  await runMetered({ userId: hunter.user.id, chatId: chat, jobId: String(child._id), kind: 'subagent' }, () => runSubagent(child));
  const parent = await Job.findById(job._id).lean();
  const delivered = (parent.payload?.subagentResults ?? []).find((r) => r.title === 'XSS check');
  assert.ok(delivered, 'child delivered its result to the parent');
  assert.equal(delivered.tested, false, 'child did no testing');
  // Resume: supervisor assigns recovery workers; drive by hand to done.
  assert.equal(await driveHunt(job, chat), 'done', 'parent hunt finishes via supervisor workers');
  const reply = await lastAssistant(hunter.token, chat);
  assert.match(reply.content, /## Hunt finished/, 'summary heading');
  assert.match(reply.content, /Strict completion predicate passed/, 'predicate-only completion');
  assert.match(reply.content, /report written|Full hunt report saved to the Library/, 'end-of-hunt report still written');
  const entries = await huntLog(admin.token, hunter.user.id, chat);
  const reNudges = entries.filter((e) => e.kind === 'nudge' && e.subagentEmpty);
  assert.equal(reNudges.length, 1, 'exactly one re-nudge for the empty sub-agent result');
  assert.equal(reNudges[0].subagentTitle, 'XSS check');
  const end = entries.find((e) => e.kind === 'end');
  assert.equal(end.outcome, 'completed');
  assert.match(end.reason, /Strict completion predicate passed/);
});

test('teardown', async () => {
  await t.teardown();
});
