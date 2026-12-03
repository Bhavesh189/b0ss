/**
 * Chat UX round (Bhavesh, 2026-12-03):
 *  - the composer never locks: messages typed while B0SS replies are folded
 *    into the running turn (POST /chats/:id/inputs) and answered in ONE reply;
 *    the text before them stays its own bubble (no glued/merged text);
 *  - every folded message still counts against the test-mode limit;
 *  - ONE connect card per platform per chat: asking again reuses it, extra
 *    copies are cleaned up (superseded);
 *  - connect -> the hunt announces it, a ✅ reaction lands on the user's message;
 *  - Ignore on a connect card; a stopped hunt is never resumed by its card;
 *  - GET /chats/:id says running / waiting / idle.
 * Mock LLM only, no real AI calls.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.PLATFORM_MODE_DEFAULT = 'test';
process.env.ADMIN_EMAILS = 'chat-admin@gmail.com';
process.env.GUEST_MESSAGE_LIMIT = '100000';
process.env.TEST_SIGNUP_CREDITS = '100000000';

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

let admin;

test('setup: admin + a roomy test-mode limit', async () => {
  admin = await signupAdmin('Chat Admin', 'chat-admin@gmail.com');
  const lim = await request.put('/v1/admin/platform/limits').set(auth(admin.token)).send({ testMessageLimit: 50 });
  assert.equal(lim.status, 200);
});

test('typing while B0SS replies: folded into the turn, answered together, separate bubbles', async () => {
  const amy = await signup('Amy');
  const chatId = await newChat(amy.token);
  const stream = readStream(`/v1/chats/${chatId}/messages`, amy.token, { body: { content: 'fold test one' }, timeoutMs: 30000 });
  // Wait until the turn is really running (a fixed sleep was flaky under load);
  // B0SS is then mid-step (its first answer takes 1.5 s).
  const { Job } = await import('../src/db/models/ops.js');
  await waitFor(() => Job.exists({ chatId, kind: 'turn', status: 'running' }), { timeoutMs: 10000, label: 'turn running' });
  await new Promise((r) => setTimeout(r, 250));
  const extra = await request.post(`/v1/chats/${chatId}/inputs`).set(auth(amy.token)).send({ content: 'fold test two' });
  assert.equal(extra.status, 202, JSON.stringify(extra.body));
  assert.equal(extra.body.folded, true);
  assert.equal(extra.body.message.role, 'user');

  const events = await stream;
  const types = events.map((e) => e.type);
  assert.equal(types.filter((x) => x === 'done').length, 1, types.join(','));
  assert.ok(events.some((e) => e.type === 'user_message' && e.data.folded), 'folded message reached the open stream');
  const done = events.find((e) => e.type === 'done');
  assert.equal(done.data.message.content, 'Together: fold test one + fold test two');

  const list = await messages(amy.token, chatId);
  assert.deepEqual(list.map((m) => [m.role, m.content]), [
    ['user', 'fold test one'],
    ['assistant', 'Looking…'], // said before the extra message: its own bubble
    ['user', 'fold test two'],
    ['assistant', 'Together: fold test one + fold test two'],
  ]);
  await waitFor(async () => (await request.get(`/v1/chats/${chatId}`).set(auth(amy.token))).body.status === 'idle', { label: 'idle after the reply' });
});

test('/inputs with no running reply starts a normal turn', async () => {
  const ben = await signup('Ben');
  const chatId = await newChat(ben.token);
  const res = await request.post(`/v1/chats/${chatId}/inputs`).set(auth(ben.token)).send({ content: 'hello there' });
  assert.equal(res.status, 202);
  assert.equal(res.body.folded, false);
  await waitFor(async () => (await messages(ben.token, chatId)).some((m) => m.role === 'assistant'), { label: 'reply' });
});

test('folded messages count against the test-mode limit (spam cannot bypass it)', async () => {
  const lim = await request.put('/v1/admin/platform/limits').set(auth(admin.token)).send({ testMessageLimit: 2 });
  assert.equal(lim.status, 200);
  const cal = await signup('Cal');
  const chatId = await newChat(cal.token);
  const stream = readStream(`/v1/chats/${chatId}/messages`, cal.token, { body: { content: 'fold test a' }, timeoutMs: 30000 });
  await new Promise((r) => setTimeout(r, 300));
  const second = await request.post(`/v1/chats/${chatId}/inputs`).set(auth(cal.token)).send({ content: 'fold test b' });
  assert.equal(second.status, 202);
  const third = await request.post(`/v1/chats/${chatId}/inputs`).set(auth(cal.token)).send({ content: 'fold test c' });
  assert.equal(third.status, 402, JSON.stringify(third.body));
  await stream;
  const back = await request.put('/v1/admin/platform/limits').set(auth(admin.token)).send({ testMessageLimit: 50 });
  assert.equal(back.status, 200);
});

test('one connect card per platform per chat: reused, duplicates cleaned up', async () => {
  const dee = await signup('Dee');
  const chatId = await newChat(dee.token);
  const { requestPlatformConnect } = await import('../src/services/connectCards.js');
  const first = await requestPlatformConnect(dee.user.id, { platform: 'hackerone', chatId });
  const again = await requestPlatformConnect(dee.user.id, { platform: 'hackerone', chatId });
  assert.equal(again.reused, true);
  assert.equal(again.approvalId, first.approvalId);
  assert.match(again.note, /ALREADY in this chat/);

  // A duplicate made by mistake (old code) is hidden when the chat is listed
  const { createApproval } = await import('../src/services/agentCore.js');
  const dup = await createApproval(dee.user.id, { chatId, title: 'Connect HackerOne', action: 'armory.connect', extra: { platform: 'hackerone', platformName: 'HackerOne' } });
  const list = await request.get(`/v1/approvals?status=all&chatId=${chatId}`).set(auth(dee.token));
  const connect = list.body.items.filter((a) => a.kind === 'connect');
  const pending = connect.filter((a) => a.status === 'pending');
  assert.equal(pending.length, 1, JSON.stringify(connect.map((a) => [a.id, a.status])));
  assert.equal(pending[0].id, first.approvalId);
  const dupNow = connect.find((a) => a.id === dup.id);
  assert.ok(!dupNow || dupNow.status === 'superseded');

  // Another platform still gets its own card
  const other = await requestPlatformConnect(dee.user.id, { platform: 'bugcrowd', chatId });
  assert.notEqual(other.approvalId, first.approvalId);
  assert.ok(!other.reused);

  // Ignore = deny: the card stays in the history as "Ignored"
  const ignore = await request.post(`/v1/approvals/${other.approvalId}/deny`).set(auth(dee.token)).send({ reason: 'ignored' });
  assert.equal(ignore.status, 200, JSON.stringify(ignore.body));
  const after = await request.get(`/v1/approvals?status=all&chatId=${chatId}`).set(auth(dee.token));
  assert.equal(after.body.items.find((a) => a.id === other.approvalId).status, 'denied');
});

test('connect: B0SS announces it, reacts ✅, card flips to Connected', async () => {
  const eve = await signup('Eve');
  const chatId = await newChat(eve.token);
  const stream = readStream(`/v1/chats/${chatId}/messages`, eve.token, { body: { content: 'Check my Bugcrowd programs' }, timeoutMs: 30000 });
  const card = await waitFor(async () => {
    const res = await request.get(`/v1/approvals?status=pending&chatId=${chatId}`).set(auth(eve.token));
    return res.body.items.find((a) => a.kind === 'connect') ?? null;
  }, { label: 'connect card' });
  const events = await stream;
  assert.ok(events.some((e) => e.type === 'waiting'), 'stream ends while the card waits');
  const waiting = await request.get(`/v1/chats/${chatId}`).set(auth(eve.token));
  assert.equal(waiting.body.status, 'waiting');
  assert.equal(waiting.body.running, false);

  const ok = await request.post('/v1/armory/platforms/bugcrowd/connect').set(auth(eve.token)).send({ credentials: { token: 'valid-user:valid-secret' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  await waitFor(async () => (await messages(eve.token, chatId)).some((m) => m.role === 'assistant' && /Bugcrowd is linked/.test(m.content)), { label: 'resumed answer' });
  const list = await messages(eve.token, chatId);
  const asked = list.find((m) => m.role === 'user' && m.content === 'Check my Bugcrowd programs');
  assert.equal(asked.reactions?.agent, '✅');
  const cards = await request.get(`/v1/approvals?status=all&chatId=${chatId}`).set(auth(eve.token));
  assert.equal(cards.body.items.find((a) => a.id === card.id).status, 'approved');
  const { huntSteps } = await import('../src/services/huntSteps.js');
  const steps = await huntSteps(eve.user.id, chatId);
  assert.ok(steps.items.some((s) => s.text === 'Bugcrowd connected'));
  const texts = steps.items.map((s) => s.text);
  assert.equal(new Set(texts).size, texts.length, `no duplicate steps: ${texts.join(' | ')}`);
});

test('a stopped hunt is not resumed by its card', async () => {
  const fay = await signup('Fay');
  const chatId = await newChat(fay.token);
  const stream = readStream(`/v1/chats/${chatId}/messages`, fay.token, { body: { content: 'Check my Bugcrowd programs' }, timeoutMs: 30000 });
  const card = await waitFor(async () => {
    const res = await request.get(`/v1/approvals?status=pending&chatId=${chatId}`).set(auth(fay.token));
    return res.body.items.find((a) => a.kind === 'connect') ?? null;
  }, { label: 'connect card' });
  await stream;
  const stop = await request.post(`/v1/chats/${chatId}/cancel`).set(auth(fay.token)).send({});
  assert.ok([200, 202, 204].includes(stop.status), String(stop.status));
  const ok = await request.post('/v1/armory/platforms/bugcrowd/connect').set(auth(fay.token)).send({ credentials: { token: 'valid-user:valid-secret' } });
  assert.equal(ok.status, 200);
  await waitFor(async () => {
    const cards = await request.get(`/v1/approvals?status=all&chatId=${chatId}`).set(auth(fay.token));
    return cards.body.items.find((a) => a.id === card.id)?.status === 'approved';
  }, { label: 'card marked connected' });
  await new Promise((r) => setTimeout(r, 1500));
  const list = await messages(fay.token, chatId);
  assert.ok(!list.some((m) => /Bugcrowd is linked/.test(m.content)), 'no auto-resume after Stop');
  await waitFor(async () => (await request.get(`/v1/chats/${chatId}`).set(auth(fay.token))).body.status === 'idle', { label: 'idle after stop' });
});

test('teardown', async () => {
  await t.teardown();
});
