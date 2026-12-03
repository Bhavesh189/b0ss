/**
 * Test / Production mode (Admin panel).
 *   TEST (the live default): every non-admin account gets N test messages
 *   (default 10, editable in the panel) in total, ever. A wallet balance, Google login or new chat opens nothing;
 *   top-ups are closed; calls are blocked. Notice is predefined, in the
 *   user's language, zero AI tokens.
 *   PRODUCTION: N free messages (default 5, editable), then a balance. Admin unlimited in both.
 * Mock LLM only, no real AI calls.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.PLATFORM_MODE_DEFAULT = 'test';
process.env.ADMIN_EMAILS = 'mode-admin@gmail.com';
// A generous production limit on purpose: test mode must use its own limit.
process.env.GUEST_MESSAGE_LIMIT = '100000';
process.env.TEST_SIGNUP_CREDITS = '100000000';

const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { request, auth, signup, signupAdmin, readStream } = t;
const { User } = await import('../src/db/models/account.js');

async function newChat(token) {
  const chat = await request.post('/v1/chats').set(auth(token)).send({ title: '' });
  assert.equal(chat.status, 201);
  return chat.body.id;
}
async function sendRaw(token, chatId, content) {
  const res = await fetch(`${t.base}/v1/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { ...auth(token), 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ content }),
  });
  const isJson = res.headers.get('content-type')?.includes('application/json');
  const body = isJson ? await res.json() : null;
  if (!isJson) await res.body?.cancel();
  return { status: res.status, body };
}
async function waitIdle(token, chatId) {
  for (let i = 0; i < 100; i += 1) {
    const chat = await request.get(`/v1/chats/${chatId}`).set(auth(token));
    if (!chat.body.running && !chat.body.isRunning && chat.body.status !== 'running') return;
    await new Promise((r) => setTimeout(r, 100));
  }
}
const say = async (token, chatId, content) => {
  const events = await readStream(`/v1/chats/${chatId}/messages`, token, { body: { content } });
  await waitIdle(token, chatId);
  return events;
};

let admin;
let user;

test('starts in TEST mode by default', async () => {
  admin = await signupAdmin('Mode Admin', 'mode-admin@gmail.com');
  user = await signup('Paid Tester');
  const me = await request.get('/v1/me').set(auth(user.token));
  assert.equal(me.body.platformMode, 'test');
  assert.equal(me.body.access, 'free', 'a balance does not count in test mode');
  assert.equal(me.body.freeMessagesLeft, 10, 'default test limit is 10');
  const state = await request.get('/v1/admin/platform').set(auth(admin.token));
  assert.equal(state.status, 200);
  assert.equal(state.body.mode, 'test');
  assert.equal(state.body.testMessageLimit, 10);
  // Make the run short: 2 test messages per account.
  const lim = await request.put('/v1/admin/platform/limits').set(auth(admin.token)).send({ testMessageLimit: 2 });
  assert.equal(lim.status, 200);
  assert.equal(lim.body.testMessageLimit, 2);
  assert.equal((await request.get('/v1/me').set(auth(user.token))).body.freeMessagesLeft, 2);
  assert.ok(state.body.admins.some((a) => a.email === 'mode-admin@gmail.com' && a.owner));
});

test('test mode: N messages, then nothing (even with a balance, a new chat, Google)', async () => {
  const chatId = await newChat(user.token);
  const first = await say(user.token, chatId, 'hello, check example.com please');
  assert.ok(first.some((e) => e.type === 'done'), 'first message gets a reply');
  const two = await say(user.token, chatId, 'second test message');
  assert.ok(two.some((e) => e.type === 'done'), 'second message gets a reply');

  const second = await sendRaw(user.token, chatId, 'and again');
  assert.equal(second.status, 402);
  assert.equal(second.body.error.details.variant, 'testing');
  assert.equal(second.body.error.details.reason, 'test_mode');
  assert.equal(second.body.error.details.action, 'none');
  assert.match(second.body.error.details.text, /testing/);

  const other = await sendRaw(user.token, await newChat(user.token), 'new chat?');
  assert.equal(other.status, 402);

  await User.updateOne({ _id: user.user.id }, { $set: { googleSub: 'g-mode-1', googleEmail: 'tester@gmail.com', credits: 999999999, rechargedAt: new Date() } });
  const after = await sendRaw(user.token, chatId, 'linked google and paid');
  assert.equal(after.status, 402);
  assert.equal(after.body.error.details.variant, 'testing');

  const me = await request.get('/v1/me').set(auth(user.token));
  assert.equal(me.body.needsRecharge, true);
  assert.equal(me.body.access, 'blocked');

  const call = await request.post('/v1/calls').set(auth(user.token)).send({ voiceId: null });
  assert.equal(call.status, 402);
});

test('test mode notice follows the saved language (Hindi)', async () => {
  await User.updateOne({ _id: user.user.id }, { $set: { language: 'hi' } });
  const res = await sendRaw(user.token, await newChat(user.token), 'फिर से भेजो');
  assert.equal(res.status, 402);
  assert.equal(res.body.error.details.language, 'hi');
  assert.match(res.body.error.details.text, /परीक्षण/);
});

test('test mode: wallet top-ups are closed for normal users', async () => {
  const wallet = await request.get('/v1/wallet').set(auth(user.token));
  assert.equal(wallet.status, 200);
  assert.equal(wallet.body.platformMode, 'test');
  assert.equal(wallet.body.topupsOpen, false);
  const topup = await request.post('/v1/wallet/topups').set(auth(user.token)).send({ packId: 'starter' });
  assert.equal(topup.status, 403);
  assert.equal(topup.body.error.code, 'test_mode');
});

test('admin is unlimited in test mode', async () => {
  const chatId = await newChat(admin.token);
  for (const text of ['one', 'two', 'three']) {
    const events = await say(admin.token, chatId, `admin message ${text}`);
    assert.ok(events.some((e) => e.type === 'done'), `admin ${text}`);
  }
  assert.equal((await request.get('/v1/me').set(auth(admin.token))).body.access, 'admin');
});

test('switching to production: the balance works again; back to test blocks again', async () => {
  const flip = await request.put('/v1/admin/platform/mode').set(auth(admin.token)).send({ mode: 'production' });
  assert.equal(flip.status, 200);
  assert.equal(flip.body.mode, 'production');
  assert.equal(flip.body.modeChangedBy, 'mode-admin@gmail.com');
  assert.equal((await request.get('/v1/me').set(auth(user.token))).body.platformMode, 'production');
  assert.equal((await request.get('/v1/me').set(auth(user.token))).body.access, 'paid');

  const chatId = await newChat(user.token);
  const events = await say(user.token, chatId, 'paid message in production');
  assert.ok(events.some((e) => e.type === 'done'));
  assert.equal((await request.get('/v1/wallet').set(auth(user.token))).body.topupsOpen, (await request.get('/v1/wallet').set(auth(user.token))).body.paymentsAvailable);

  const back = await request.put('/v1/admin/platform/mode').set(auth(admin.token)).send({ mode: 'test' });
  assert.equal(back.body.mode, 'test');
  const blocked = await sendRaw(user.token, chatId, 'test again');
  assert.equal(blocked.status, 402);
  assert.equal(blocked.body.error.details.variant, 'testing');
});

test('production free-message limit is editable', async () => {
  await request.put('/v1/admin/platform/mode').set(auth(admin.token)).send({ mode: 'production' });
  const lim = await request.put('/v1/admin/platform/limits').set(auth(admin.token)).send({ freeMessageLimit: 3 });
  assert.equal(lim.body.freeMessageLimit, 3);
  const fresh = await signup('Fresh Prod');
  await User.updateOne({ _id: fresh.user.id }, { $set: { credits: 0 } });
  assert.equal((await request.get('/v1/me').set(auth(fresh.token))).body.freeMessagesLeft, 3);
  assert.equal((await request.put('/v1/admin/platform/limits').set(auth(admin.token)).send({ testMessageLimit: 0 })).status, 400);
  assert.equal((await request.put('/v1/admin/platform/limits').set(auth(user.token)).send({ freeMessageLimit: 99 })).status, 403);
  await request.put('/v1/admin/platform/mode').set(auth(admin.token)).send({ mode: 'test' });
});

test('mode switch: bad values rejected, non-admins refused', async () => {
  assert.equal((await request.put('/v1/admin/platform/mode').set(auth(admin.token)).send({ mode: 'off' })).status, 400);
  assert.equal((await request.put('/v1/admin/platform/mode').set(auth(user.token)).send({ mode: 'production' })).status, 403);
  assert.equal((await request.get('/v1/me').set(auth(user.token))).body.platformMode, 'test');
});

test('teardown', async () => {
  await t.teardown();
});
