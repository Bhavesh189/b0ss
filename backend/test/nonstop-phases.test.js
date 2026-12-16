/**
 * Non-stop hunts, phase boundaries (Bhavesh, 2026-12-03):
 *  - when the per-phase token budget is crossed, the hunt does NOT stop:
 *    it compacts context, starts a new phase/epoch and keeps going
 *    (Cycle 9: NONSTOP_MAX_PHASES is the epoch size, never a cap);
 *  - with nothing in scope the supervisor ends it scope-exhausted.
 * Mock LLM only, no real AI calls, no real hunts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ADMIN_EMAILS = 'hunt-admin@example.com';
process.env.AGENT_TOKEN_BUDGET_PER_HUNT = '100';
process.env.NONSTOP_MAX_PHASES = '3';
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
  admin = await signupAdmin('Phase Admin', 'hunt-admin@example.com');
  hunter = await signup('Phase Hunter');
  huntChat = await newChat(hunter.token);
  await readStream(`/v1/chats/${huntChat}/messages`, hunter.token, { body: { content: 'hello there' } });
});

test('phase boundary: crossing the token budget starts a new epoch, hunt continues to scope-exhausted', async () => {
  const events = await readStream(`/v1/chats/${huntChat}/messages`, hunter.token, {
    body: { content: 'non-stop hunt test on the demo target', nonStop: true },
  });
  assert.ok(events.some((e) => e.type === 'done'), 'hunt finished');
  await waitFor(async () => (await request.get(`/v1/chats/${huntChat}`).set(auth(hunter.token))).body.status === 'idle', { label: 'idle after the hunt' });
  await waitFor(async () => {
    const r = await lastAssistant(hunter.token, huntChat);
    return r && /## Hunt ended — scope exhausted/.test(r.content) ? r : null;
  }, { label: 'final summary saved' });
  const reply = await lastAssistant(hunter.token, huntChat);
  assert.match(reply.content, /Found a P1 XSS/, 'the finding is announced');
  assert.match(reply.content, /## Hunt ended — scope exhausted/, 'final summary posted');
  assert.match(reply.content, /Spent: .* tokens/, 'spend shown');
  const log = await request.get(`/v1/admin/hunt-logs/${hunter.user.id}/${huntChat}`).set(auth(admin.token));
  assert.equal(log.status, 200);
  const phases = log.body.entries.filter((e) => e.kind === 'phase');
  assert.ok(phases.length >= 1, `crossed at least one phase boundary: ${JSON.stringify(log.body.entries.map((e) => e.kind))}`);
  assert.ok(log.body.entries.some((e) => e.kind === 'end' && e.outcome === 'scope-exhausted'), 'hunt continued past the epoch checkpoint and ended scope-exhausted (vacuous scope)');
});

test('teardown', async () => {
  await t.teardown();
});
