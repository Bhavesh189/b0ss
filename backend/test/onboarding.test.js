/**
 * /v1/onboarding: first-run checklist state is derived from real account
 * data, dismiss persists per user, and users never see each other's state.
 * Mock LLM + mock platforms; no real AI or platform calls.
 *
 * New signups start with no wallet balance here (TEST_SIGNUP_CREDITS=0) so
 * the wallet step starts undone — the default harness credit would flip it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.TEST_SIGNUP_CREDITS = '0';
const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { request, auth, signup, teardown } = t;
const { buildTools, runTool } = await import('../src/services/tools.js');
const { ArmoryCredential } = await import('../src/db/models/secrets.js');
const { User } = await import('../src/db/models/account.js');

let guest;
let alice;
let bob;
let chatId;

async function callTool(userId, name, args, chat = chatId) {
  const ctx = { userId, chatId: chat, job: null };
  const tools = buildTools(ctx);
  return runTool(ctx, tools, { id: `call_${name}`, name, arguments: JSON.stringify(args) });
}

async function state(token) {
  const res = await request.get('/v1/onboarding').set(auth(token));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

test('setup accounts', async () => {
  const deviceId = crypto.randomBytes(16).toString('hex');
  const g = await request.post('/v1/auth/guest').send({ deviceId });
  assert.equal(g.status, 200, JSON.stringify(g.body));
  guest = { token: g.body.token, user: g.body.user };
  alice = await signup('Alice Onboarding');
  bob = await signup('Bob Onboarding');
});

test('fresh guest: 0 of 5 done, nothing dismissed', async () => {
  const s = await state(guest.token);
  assert.equal(s.dismissed, false);
  assert.equal(s.total, 5);
  assert.equal(s.doneCount, 0);
  assert.deepEqual(s.steps.map((x) => x.id), ['account', 'platform', 'hunt', 'finding', 'wallet']);
  assert.ok(s.steps.every((x) => x.done === false));
});

test('fresh email account: only the account step is done', async () => {
  const s = await state(alice.token);
  assert.equal(s.doneCount, 1);
  assert.deepEqual(Object.fromEntries(s.steps.map((x) => [x.id, x.done])), {
    account: true, platform: false, hunt: false, finding: false, wallet: false,
  });
});

test('unauthenticated: 401', async () => {
  const res = await request.get('/v1/onboarding');
  assert.equal(res.status, 401);
});

test('creating a chat flips hunt', async () => {
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'first hunt example.com' });
  assert.equal(chat.status, 201, JSON.stringify(chat.body));
  chatId = chat.body.id;
  const s = await state(alice.token);
  assert.equal(s.steps.find((x) => x.id === 'hunt').done, true);
  assert.equal(s.doneCount, 2);
});

test('adding a finding node via the tool flips finding', async () => {
  const out = await callTool(alice.user.id, 'add_graph_node', { type: 'finding', label: 'Open redirect', severity: 'low', evidence: '302 to attacker' });
  assert.equal(out.ok, true, JSON.stringify(out));
  const s = await state(alice.token);
  assert.equal(s.steps.find((x) => x.id === 'finding').done, true);
  assert.equal(s.doneCount, 3);
});

test('linking a platform flips platform', async () => {
  await ArmoryCredential.create({
    userId: alice.user.id, platform: 'hackerone', status: 'connected',
    ciphertext: 'x', iv: 'x', tag: 'x', keyVersion: 1, maskedKey: '****test',
  });
  const s = await state(alice.token);
  assert.equal(s.steps.find((x) => x.id === 'platform').done, true);
  assert.equal(s.doneCount, 4);
});

test('topping up the wallet flips wallet', async () => {
  await User.updateOne({ _id: alice.user.id }, { $set: { credits: 5000 } });
  const s = await state(alice.token);
  assert.equal(s.steps.find((x) => x.id === 'wallet').done, true);
  assert.equal(s.doneCount, 5);
});

test('dismiss persists and re-open works', async () => {
  const off = await request.post('/v1/onboarding/dismiss').set(auth(alice.token)).send({ dismissed: true });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(off.body.dismissed, true);
  assert.equal(off.body.doneCount, 5);
  assert.equal((await state(alice.token)).dismissed, true);
  const on = await request.post('/v1/onboarding/dismiss').set(auth(alice.token)).send({ dismissed: false });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.dismissed, false);
  assert.equal((await state(alice.token)).dismissed, false);
});

test('dismiss validation: bad body is a 400', async () => {
  const res = await request.post('/v1/onboarding/dismiss').set(auth(alice.token)).send({ dismissed: 'yes' });
  assert.equal(res.status, 400);
});

test('per-user isolation: Bob is untouched by Alice', async () => {
  const s = await state(bob.token);
  assert.equal(s.doneCount, 1);
  assert.equal(s.steps.find((x) => x.id === 'account').done, true);
  assert.equal(s.steps.find((x) => x.id === 'hunt').done, false);
  assert.equal(s.dismissed, false);
  await request.post('/v1/onboarding/dismiss').set(auth(bob.token)).send({ dismissed: true });
  assert.equal((await state(alice.token)).dismissed, false, 'Bob dismissing must not hide Alice’s checklist');
  assert.equal((await state(bob.token)).dismissed, true);
});

test.after(async () => { await teardown(); });
