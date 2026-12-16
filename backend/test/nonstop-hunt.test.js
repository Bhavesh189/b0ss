/**
 * Non-stop hunts (Bhavesh, 2026-12-03):
 *  - a non-stop hunt keeps going after a final answer, reports the finding
 *    as soon as it is found, and ends with a summary (findings + spend)
 *    when the agent calls hunt_complete;
 *  - without nonStop the same script ends after the final answer, with no
 *    summary and no hunt_complete call;
 *  - GET /chats/:id/spend reports the hunt's tokens and $ from the
 *    provider's usage events;
 *  - GET /admin/hunt-logs/:userId/:chatId returns the structured hunt log
 *    (admin-only).
 * Mock LLM only, no real AI calls, no real hunts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ADMIN_EMAILS = 'hunt-admin@example.com';
const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { request, auth, signup, signupAdmin, readStream } = t;

async function waitFor(fn, { timeoutMs = 20000, label = 'condition' } = {}) {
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

let admin;
let hunter;
let huntChat;

test('setup: admin + hunter, free message burned on a normal turn', async () => {
  admin = await signupAdmin('Hunt Admin', 'hunt-admin@example.com');
  hunter = await signup('Hunter');
  huntChat = await newChat(hunter.token);
  const stream = readStream(`/v1/chats/${huntChat}/messages`, hunter.token, { body: { content: 'hello there' } });
  const events = await stream;
  assert.ok(events.some((e) => e.type === 'done'), 'first turn finished');
});

test('non-stop: keeps going, announces the finding, ends with a summary', async () => {
  const stream = readStream(`/v1/chats/${huntChat}/messages`, hunter.token, {
    body: { content: 'non-stop hunt test on the demo target', nonStop: true },
  });
  const events = await stream;
  assert.ok(events.some((e) => e.type === 'done'), 'non-stop hunt finished');
  await waitFor(async () => (await request.get(`/v1/chats/${huntChat}`).set(auth(hunter.token))).body.status === 'idle', { label: 'idle after the hunt' });
  // The summary is appended to the final reply; wait for it to be saved.
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, huntChat);
    return r && /## Hunt ended — scope exhausted/.test(r.content) ? r : null;
  }, { label: 'final summary saved' });
  const reply = await lastAssistant(hunter.token, huntChat);
  assert.match(reply.content, /Found a P1 XSS/, 'the finding is in the reply');
  assert.match(reply.content, /## Hunt ended — scope exhausted/, 'vacuous scope ends scope-exhausted, never completed (Cycle 9)');
  assert.match(reply.content, /Findings \(1\):/, 'summary lists the one finding');
  assert.match(reply.content, /XSS on search/, 'summary names the finding');
  assert.match(reply.content, /Spent: .* tokens/, 'summary shows spend');
});

test('spend: the hunt cost real (mock) tokens and dollars', async () => {
  // The hunt's own loop calls are 2 (300 tokens); the third call is the
  // fire-and-forget post-turn memory extraction, which lands under the hunt
  // job a moment after the turn ends — so wait for the spend to settle
  // instead of asserting the instant the previous test's summary appears.
  const res = await waitFor(async () => {
    const r = await request.get(`/v1/chats/${huntChat}/spend`).set(auth(hunter.token));
    if (r.status !== 200) return null;
    return r.body.current.tokens >= 450 ? r : null;
  }, { timeoutMs: 30000, label: 'spend to settle at >= 450 tokens for the hunt job' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.current.tokens >= 450, `non-stop job spent its loop calls: ${JSON.stringify(res.body)}`);
  assert.ok(res.body.current.costUsd > 0, JSON.stringify(res.body));
  assert.ok(res.body.total.tokens >= res.body.current.tokens, 'all-time total covers this hunt');
  assert.ok(res.body.total.tokens > res.body.current.tokens, 'the earlier free turn is in the total too');
});

test('hunt log: structured lines for the hunt, admin-only', async () => {
  const forbidden = await request.get(`/v1/admin/hunt-logs/${hunter.user.id}/${huntChat}`).set(auth(hunter.token));
  assert.equal(forbidden.status, 403, JSON.stringify(forbidden.body));
  const res = await request.get(`/v1/admin/hunt-logs/${hunter.user.id}/${huntChat}`).set(auth(admin.token));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const entries = res.body.entries;
  assert.ok(Array.isArray(entries) && entries.length > 0, 'log lines exist');
  const tool = entries.find((e) => e.kind === 'tool' && e.tool === 'write_report');
  assert.ok(tool, 'write_report logged');
  assert.equal(typeof tool.ms, 'number', 'duration logged');
  assert.ok('ramFreeMb' in tool && 'load1' in tool, 'machine snapshot logged');
  assert.ok(entries.some((e) => e.kind === 'llm' && e.tokens > 0), 'LLM call logged with tokens');
  assert.ok(entries.some((e) => e.kind === 'end' && e.outcome === 'scope-exhausted'), 'hunt end logged as scope-exhausted');
  assert.ok(res.body.spend.current.tokens > 0, 'spend rides along with the log');
});

test('without nonStop the same script ends after the final answer', async () => {
  const other = await signup('Normal Hunter');
  const chatId = await newChat(other.token);
  await readStream(`/v1/chats/${chatId}/messages`, other.token, { body: { content: 'hello there' } });
  const events = await readStream(`/v1/chats/${chatId}/messages`, other.token, { body: { content: 'non-stop hunt test on the demo target' } });
  assert.ok(events.some((e) => e.type === 'done'));
  await waitFor(async () => (await request.get(`/v1/chats/${chatId}`).set(auth(other.token))).body.status === 'idle', { label: 'idle after the normal turn' });
  await waitFor(async () => (await messages(other.token, chatId)).filter((m) => m.role === 'assistant').length >= 2, { label: 'second assistant reply saved' });
  const reply = await lastAssistant(other.token, chatId);
  assert.match(reply.content, /Found a P1 XSS/);
  assert.doesNotMatch(reply.content, /## Hunt finished/, 'no final summary without non-stop');
  const log = await request.get(`/v1/admin/hunt-logs/${other.user.id}/${chatId}`).set(auth(admin.token));
  assert.equal(log.status, 200);
  assert.ok(!log.body.entries.some((e) => e.kind === 'tool' && e.tool === 'hunt_complete'), 'hunt_complete never ran');
});

test('spend: a chat with no hunts reports zero', async () => {
  const fresh = await signup('Fresh');
  const chatId = await newChat(fresh.token);
  const res = await request.get(`/v1/chats/${chatId}/spend`).set(auth(fresh.token));
  assert.equal(res.status, 200);
  assert.equal(res.body.current, null);
  assert.equal(res.body.total.tokens, 0);
});

test('teardown', async () => {
  await t.teardown();
});
