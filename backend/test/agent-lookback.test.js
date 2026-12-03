/**
 * "Agent like Muse" audit: the look-back tools the agent uses when it is not
 * sure what already happened, and the one hard guardrail.
 *  - hunt_steps on a past hunt returns what ran, in order, with status;
 *  - read_past_messages finds earlier hunt messages by keyword;
 *  - list_past_jobs answers (empty is fine);
 *  - another user's hunt id is never readable (not found);
 *  - http_fetch refuses an out-of-scope target (authorisation / scope).
 * Calls the real tool handlers; no LLM at all.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { buildTools, runTool } = await import('../src/services/tools.js');
const { appendEvent } = await import('../src/storage/eventLog.js');
const { addMessage } = await import('../src/services/chats.js');
const { request, auth, signup } = t;
let alice;
let bob;
let pastHunt;

const call = (user, chatId, name, args = {}) => {
  const ctx = { userId: user.user.id, chatId, job: null };
  return runTool(ctx, buildTools(ctx), { id: 'tc1', name, arguments: JSON.stringify(args) });
};

test('setup: a past hunt with steps and messages', async () => {
  alice = await signup('Alice');
  bob = await signup('Bob');
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'Old hunt' });
  pastHunt = chat.body.id;
  const uid = alice.user.id;
  await addMessage(uid, pastHunt, { role: 'user', content: 'recon on staging.example.com please' });
  await addMessage(uid, pastHunt, { role: 'assistant', content: 'Found an exposed swagger file on staging.example.com' });
  await appendEvent(uid, pastHunt, 'user_message', { content: 'recon on staging.example.com please' });
  await appendEvent(uid, pastHunt, 'status', { state: 'recon', label: 'Recon on staging.example.com', action: 'http_fetch' });
  await appendEvent(uid, pastHunt, 'status', { state: 'scanning', label: 'Scanning ports on staging.example.com', action: 'run_command' });
  await appendEvent(uid, pastHunt, 'done', {});
});

test('hunt_steps: a new hunt can look back at what a past hunt already did', async () => {
  const fresh = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'New hunt' });
  const out = await call(alice, fresh.body.id, 'hunt_steps', { chatId: pastHunt });
  assert.equal(out.ok, true, JSON.stringify(out));
  const texts = out.steps.map((s) => s.text);
  assert.ok(texts.some((x) => /Recon on staging\.example\.com/.test(x)), JSON.stringify(out.steps));
  assert.ok(texts.some((x) => /Scanning ports/.test(x)));
  assert.ok(out.steps.every((s) => s.status === 'done'), 'finished hunt: every step done');
});

test('read_past_messages: finds the earlier finding by keyword', async () => {
  const out = await call(alice, null, 'read_past_messages', { query: 'swagger' });
  assert.equal(out.ok, true);
  assert.ok(JSON.stringify(out.hits).includes('swagger'), JSON.stringify(out));
});

test('list_past_jobs answers', async () => {
  const out = await call(alice, null, 'list_past_jobs', {});
  assert.equal(out.ok, true);
  assert.ok(Array.isArray(out.jobs));
});

test("isolation: Bob's agent cannot read Alice's hunt", async () => {
  const steps = await call(bob, null, 'hunt_steps', { chatId: pastHunt });
  assert.equal(steps.ok, false);
  const msgs = await call(bob, null, 'read_past_messages', { query: 'swagger' });
  assert.ok(!JSON.stringify(msgs).includes('swagger'));
});

test('the one guardrail: out-of-scope targets are refused', async () => {
  const out = await call(alice, null, 'http_fetch', { url: 'https://not-in-any-scope.example.org/' });
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.match(JSON.stringify(out), /scope/i);
});

test('teardown', async () => {
  await t.teardown();
});
