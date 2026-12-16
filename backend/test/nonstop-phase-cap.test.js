/**
 * Non-stop hunts, phase epoch (Cycle 9 supervisor):
 *  - with NONSTOP_MAX_PHASES=1 (epoch size) and a tiny per-phase token
 *    budget, crossing the phase boundary is an epoch checkpoint, NOT a
 *    termination: the hunt continues, and with nothing in scope it ends
 *    honestly as scope-exhausted — never phase_cap, never completed.
 * Mock LLM only, no real AI calls, no real hunts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ADMIN_EMAILS = 'hunt-admin@example.com';
process.env.AGENT_TOKEN_BUDGET_PER_HUNT = '100';
process.env.NONSTOP_MAX_PHASES = '1';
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

test('setup: burn the free message', async () => {
  admin = await signupAdmin('Cap Admin', 'hunt-admin@example.com');
  hunter = await signup('Cap Hunter');
  huntChat = await newChat(hunter.token);
  await readStream(`/v1/chats/${huntChat}/messages`, hunter.token, { body: { content: 'hello there' } });
});

test('phase epoch: boundary checkpoints and continues; vacuous scope ends scope-exhausted', async () => {
  const events = await readStream(`/v1/chats/${huntChat}/messages`, hunter.token, {
    body: { content: 'non-stop hunt test on the demo target', nonStop: true },
  });
  assert.ok(events.some((e) => e.type === 'done'), 'hunt finished');
  await waitFor(async () => (await request.get(`/v1/chats/${huntChat}`).set(auth(hunter.token))).body.status === 'idle', { label: 'idle after the hunt' });
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, huntChat);
    return r && /## Hunt ended — scope exhausted/.test(r.content) ? r : null;
  }, { label: 'scope-exhausted summary saved' });
  const reply = await lastAssistant(hunter.token, huntChat);
  assert.match(reply.content, /## Hunt ended — scope exhausted/, 'final summary posted');
  assert.doesNotMatch(reply.content, /phase limit/i, 'no phase-cap termination');
  assert.doesNotMatch(reply.content, /Tested everything in scope/, 'hunt_complete never ran');
  const log = await request.get(`/v1/admin/hunt-logs/${hunter.user.id}/${huntChat}`).set(auth(admin.token));
  assert.equal(log.status, 200);
  assert.ok(log.body.entries.some((e) => e.kind === 'phase'), 'epoch checkpoint logged');
  assert.ok(log.body.entries.some((e) => e.kind === 'supervisor-tick' && e.stallKind === 'phase'), 'supervisor replanned at the epoch checkpoint');
  assert.ok(log.body.entries.some((e) => e.kind === 'end' && e.outcome === 'scope-exhausted'), 'end logged as scope-exhausted, not phase_cap/completed');
});

test('teardown', async () => {
  await t.teardown();
});
