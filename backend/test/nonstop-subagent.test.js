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
const { buildCoverageChecklist, coverageStatus, toolActivityFromCall } = await import('../src/services/huntCoverage.js');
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
  // A 42-playbook hunt writes hundreds of log lines (more since the
  // Cycle 12 lifecycle kinds); a small limit would drop the earliest
  // nudges / coverage-skips, so read the whole log.
  (await request.get(`/v1/admin/hunt-logs/${userId}/${chatId}?limit=9999`).set(auth(adminToken))).body.entries;


// Cycle 15 deep-coverage activity: consult all + 28 distinct relevant
// tests + specialized tools (allocation cap 3/signature).
const deepActivity = (host) => [
  ...PLAYBOOKS.map((p) => ({ tool: 'get_playbook', playbookId: p.id, host, target: `https://${host}/` })),
  ...Array.from({ length: 28 }, (_, i) => toolActivityFromCall('http_fetch', {
    url: `https://${host}/target?q=probe${i}&id=${100 + i}&url=https://example.invalid/${i}&file=report${i}.txt`,
    method: 'POST',
    headers: { Authorization: 'Bearer mock', 'X-Forwarded-Host': `p${i}.example.invalid`, Origin: 'https://example.invalid', Upgrade: 'websocket' },
    body: JSON.stringify({ query: `{ f${i} }`, file: `u${i}.txt`, price: i + 1 }),
  }, { status: 200 })),
  ...Array.from({ length: 4 }, (_, i) => toolActivityFromCall('dns_lookup', { host, record: ['A', 'AAAA', 'CNAME', 'TXT'][i] }, { ok: true })),
  ...Array.from({ length: 4 }, (_, i) => toolActivityFromCall('port_scan', { host, ports: [80 + i] }, { ok: true })),
];

let admin;
let hunter;

/** Drive parent + queued supervisor workers by hand (worker loop off). */
async function driveHunt(job, chat) {
  // Bounded drive: a hunt that stops progressing must fail fast with
  // diagnostics, never look like a hung suite (governor pacing makes
  // each round seconds long; 100 silent rounds read as a hang).
  const driveDeadline = Date.now() + 240000;
  let idleRounds = 0;
  for (let round = 0; round < 100; round += 1) {
    if (Date.now() > driveDeadline) {
      throw new Error(`driveHunt exceeded 240s at round ${round} (chat ${chat})`);
    }
    const fresh = await Job.findById(job._id);
    try {
      await runMetered({ userId: hunter.user.id, chatId: chat, jobId: String(job._id), kind: 'turn' }, () => runTurn(fresh));
      return 'done';
    } catch (err) {
      if (!err.waiting) throw err;
    }
    const queued = await Job.find({ kind: 'subagent', chatId: chat, status: { $in: ['queued', 'waiting'] } }).lean();
    if (queued.length === 0) {
      idleRounds += 1;
      if (idleRounds >= 5) {
        const stuck = await Job.findById(job._id).lean();
        throw new Error(`driveHunt stuck: parent waiting 5 rounds with no queued workers `
          + `(round ${round}, job status ${stuck?.status}, `
          + `pausedForBalance=${JSON.stringify(stuck?.payload?.pausedForBalance ?? null)})`);
      }
    } else idleRounds = 0;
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
  const activity = deepActivity('127.0.0.1');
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
  assert.match(text, /A sub-agent finished without testing anything/);
  assert.match(text, /Sub-agent title: Recon helper/);
  assert.match(text, /Next uncovered check: headers-cors-cookies on 127\.0\.0\.1/);
  assert.match(text, /Do not call hunt_complete/);
  const closed = coverageStatus(list, deepActivity('127.0.0.1'));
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
  // Cycle 10: coverage runs in pool workers, not the parent — playbook
  // use shows in worker-pool-retire tool lists + coverage roll-up.
  const workerPlaybooks = entries.filter((e) => e.kind === 'worker-pool-retire'
    && (e.tools ?? []).includes('get_playbook'));
  assert.ok(workerPlaybooks.length >= 1, 'playbooks consulted by pool workers');
  assert.ok(entries.some((e) => e.kind === 'worker-pool-spawn'), 'manager pool spawns logged');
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

test('LLM-driven guard: manager pool spawns workers (parent cannot), supervisor finishes', async () => {
  const chat = await newChat(hunter.token);
  const userMessage = await addMessage(hunter.user.id, chat, { role: 'user', content: 'non-stop subagent guard test on the demo target' });
  const job = await enqueueJob(hunter.user.id, {
    kind: 'turn', chatId: chat, title: 'Non-stop sub-agent guard test',
    payload: { chatId: chat, userMessageId: userMessage.id, nonStop: true },
    runAfter: new Date(Date.now() + 3600_000), // worker is off; never claimed
  });
  // Cycle 10: spawning is not model-discretionary in a non-stop hunt.
  // The parent LLM tries spawn_subagent (mock script), the tool is not
  // in its toolset, and the supervisor/manager assigns queued intents
  // to fresh pool workers instead. Drive parent + workers by hand.
  assert.equal(await driveHunt(job, chat), 'done', 'parent hunt finishes via manager pool workers');
  const reply = await lastAssistant(hunter.token, chat);
  assert.match(reply.content, /## Hunt finished/, 'summary heading');
  assert.match(reply.content, /Strict completion predicate passed/, 'predicate-only completion');
  assert.match(reply.content, /report written|Full hunt report saved to the Library/, 'end-of-hunt report still written');
  const children = await Job.find({ kind: 'subagent', chatId: chat }).lean();
  assert.ok(children.length >= 1, 'manager spawned pool workers');
  assert.ok(children.every((c) => c.title !== 'XSS check'),
    'parent-discretionary XSS check sub-agent was never spawned');
  assert.ok(children.some((c) => c.payload?.worker?.pool === true
    && c.payload?.worker?.freshContext === true
    && c.payload?.worker?.tokenSlice > 0
    && c.payload?.worker?.stepBudget > 0),
  'pool workers carry fresh-context descriptor with slice + step budget');
  const entries = await huntLog(admin.token, hunter.user.id, chat);
  assert.ok(entries.some((e) => e.kind === 'worker-pool-spawn'), 'pool spawns logged');
  assert.ok(entries.some((e) => e.kind === 'supervisor-tick' && e.pool),
    'pool status in supervisor tick log');
  const end = entries.find((e) => e.kind === 'end');
  assert.equal(end.outcome, 'completed');
  assert.match(end.reason, /Strict completion predicate passed/);
});

test('teardown', async () => {
  await t.teardown();
});
