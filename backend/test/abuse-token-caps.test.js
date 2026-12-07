/**
 * Account abuse + token caps (Bhavesh, 2026-12-03):
 *  - guests get 20,000 free tokens in total, then the "Sign up with Google"
 *    card (Google only); free Google/email users get 50,000; one unpaid
 *    message may spend at most 25,000 tokens. Paid users and admins are exempt.
 *  - more than 3 accounts from one device: the new account is created blocked,
 *    a restore request lands in the Admin Inbox, and the user sees a predefined
 *    notice in chat. Admins can block / approve any user and bulk-remove
 *    same-device accounts.
 * Uses the mock LLM; no real AI calls. Production mode (the caps don't apply
 * in test mode, by design: one ~16K hunt message would end a test allowance).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import WebSocket from 'ws';

process.env.ADMIN_EMAILS = 'r18-admin@example.com,r18-admin2@example.com';
process.env.TEST_SIGNUP_CREDITS = '0';
process.env.FREE_MESSAGE_TOKEN_BUDGET = '30000';
process.env.FREE_MESSAGE_MAX_STEPS = '6';
process.env.GUEST_MESSAGE_LIMIT = '100000';
process.env.FREE_MESSAGE_PER_IP = 'false';

const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { request, auth, signup, signupAdmin, readStream } = t;
const admin = await signupAdmin('R18 Admin', 'r18-admin@example.com');
const { User } = await import('../src/db/models/account.js');
const { UsageCounter } = await import('../src/db/models/billing.js');
const { AbuseRequest } = await import('../src/db/models/ops.js');
const { turnTokenBudget } = await import('../src/services/agent.js');

const newDevice = () => crypto.randomBytes(16).toString('hex');
const deviceHeader = (hex) => ({ 'x-b0ss-device': hex });

async function signupOnDevice(name, email, deviceHex) {
  const res = await request.post('/v1/auth/signup').set(deviceHeader(deviceHex)).send({ name, email, password: 'correct-horse-battery' });
  assert.equal(res.status, 201, `signup failed: ${JSON.stringify(res.body)}`);
  return { token: res.body.token, user: res.body.user };
}

async function seedFreeTokens(userId, tokens) {
  await UsageCounter.updateOne({ userId, period: 'all' }, { $set: { freeTokens: tokens } }, { upsert: true });
}

async function newChat(token) {
  const chat = await request.post('/v1/chats').set(auth(token)).send({ title: '' });
  assert.equal(chat.status, 201);
  return chat.body.id;
}

/** POSTs a message; returns the raw response (JSON error when gated). */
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

test('guest at the 20K token cap gets the Google-only card', async () => {
  const guest = await request.post('/v1/auth/guest').send({ deviceId: newDevice() });
  assert.equal(guest.status, 200);
  const userId = guest.body.user.id;
  await seedFreeTokens(userId, 20_000);
  const chatId = await newChat(guest.body.token);
  const res = await sendRaw(guest.body.token, chatId, 'hunt example.com');
  assert.equal(res.status, 402);
  assert.equal(res.body.error.code, 'recharge_required');
  assert.equal(res.body.error.details.variant, 'google_required');
  assert.equal(res.body.error.details.action, 'google_login');
  assert.equal(res.body.error.details.needsGoogle, true);
  // The exchange is saved in the hunt: the B0SS reply carries the Google variant.
  const messages = await request.get(`/v1/chats/${chatId}/messages`).set(auth(guest.body.token));
  assert.equal(messages.status, 200);
  const reply = messages.body.items.find((m) => m.role === 'assistant');
  assert.ok(reply, 'a B0SS reply is saved');
  assert.equal(reply.notice?.variant, 'google_required');
  assert.match(reply.content, /Google/);
});

test('guest under the cap hunts normally', async () => {
  const guest = await request.post('/v1/auth/guest').send({ deviceId: newDevice() });
  assert.equal(guest.status, 200);
  await seedFreeTokens(guest.body.user.id, 19_000);
  const chatId = await newChat(guest.body.token);
  const events = await readStream(`/v1/chats/${chatId}/messages`, guest.body.token, { method: 'POST', body: { content: 'hello' } });
  assert.ok(events.some((e) => e.type === 'done'), `expected done, got ${events.map((e) => e.type)}`);
});

test('free email user at the 50K cap gets the recharge card, not the Google card', async () => {
  const account = await signup();
  await seedFreeTokens(account.user.id, 50_000);
  const chatId = await newChat(account.token);
  const res = await sendRaw(account.token, chatId, 'hunt example.com');
  assert.equal(res.status, 402);
  assert.equal(res.body.error.details.variant, 'free');
  assert.equal(res.body.error.details.action, 'recharge');
});

test('a paid user past the free cap is not capped', async () => {
  const account = await signup();
  await User.updateOne({ _id: account.user.id }, { $set: { credits: 100_000 } });
  await seedFreeTokens(account.user.id, 60_000);
  const chatId = await newChat(account.token);
  const events = await readStream(`/v1/chats/${chatId}/messages`, account.token, { method: 'POST', body: { content: 'hello' } });
  assert.ok(events.some((e) => e.type === 'done'));
});

test('per-message budget: 25K for unpaid turns, full hunt budget when paid, none for admins', async () => {
  assert.equal(turnTokenBudget({ freeTurn: true }), 25_000);
  assert.equal(turnTokenBudget({}), 25_000);
  assert.equal(turnTokenBudget({ credits: 100 }), 400_000);
  assert.equal(turnTokenBudget({ isAdmin: true }), Infinity);
  // Admin-editable: the panel can lower the per-message cap and it applies at once.
  const put = await request.put('/v1/admin/platform/limits').set(auth(admin.token)).send({ perMessageTokenCap: 1000 });
  assert.equal(put.status, 200);
  assert.equal(put.body.perMessageTokenCap, 1000);
  assert.equal(turnTokenBudget({}), 1000);
  // …and restore it, so later suites see the default.
  const back = await request.put('/v1/admin/platform/limits').set(auth(admin.token)).send({ perMessageTokenCap: 25_000 });
  assert.equal(back.status, 200);
  assert.equal(turnTokenBudget({}), 25_000);
});

test('admin is exempt from the token cap', async () => {
  await seedFreeTokens(admin.user.id, 999_999);
  const chatId = await newChat(admin.token);
  const events = await readStream(`/v1/chats/${chatId}/messages`, admin.token, { method: 'POST', body: { content: 'hello' } });
  assert.ok(events.some((e) => e.type === 'done'));
});

test('fourth account from one device is created blocked, with an inbox request', async () => {
  const device = newDevice();
  const accounts = [];
  for (let i = 0; i < 3; i += 1) {
    accounts.push(await signupOnDevice(`Device User ${i}`, `r18-device-${Date.now()}-${i}@example.com`, device));
  }
  const fourth = await signupOnDevice('Device User 3', `r18-device-${Date.now()}-3@example.com`, device);
  assert.equal(fourth.user.blocked, true);
  const me = await request.get('/v1/me').set(auth(fourth.token));
  assert.equal(me.body.blocked, true);
  // The blocked user gets the predefined notice in chat, not a hunt.
  const chatId = await newChat(fourth.token);
  const res = await sendRaw(fourth.token, chatId, 'hunt example.com');
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'account_blocked');
  assert.match(res.body.error.message, /Support/);
  assert.equal(res.body.error.details.variant, 'blocked');
  const messages = await request.get(`/v1/chats/${chatId}/messages`).set(auth(fourth.token));
  const reply = messages.body.items.find((m) => m.role === 'assistant');
  assert.equal(reply?.notice?.kind, 'blocked');
  // The restore request is already in the Admin Inbox.
  const inbox = await request.get('/v1/admin/inbox?type=abuse&status=all').set(auth(admin.token));
  assert.equal(inbox.status, 200);
  const item = inbox.body.items.find((it) => it.user?.id === fourth.user.id);
  assert.ok(item, 'restore request in inbox');
  assert.equal(item.type, 'abuse');
  assert.match(item.message, /same device/);
  // Approve (unblock) from Admin: the user can hunt again.
  const unblock = await request.post(`/v1/admin/users/${fourth.user.id}/unblock`).set(auth(admin.token)).send({});
  assert.equal(unblock.status, 200);
  assert.equal(unblock.body.user.blocked, false);
  const after = await request.get('/v1/me').set(auth(fourth.token));
  assert.equal(after.body.blocked, false);
  const events = await readStream(`/v1/chats/${chatId}/messages`, fourth.token, { method: 'POST', body: { content: 'hello' } });
  assert.ok(events.some((e) => e.type === 'done'));
});

test('admin can block any user, but not an admin or themself', async () => {
  const victim = await signup();
  const blocked = await request.post(`/v1/admin/users/${victim.user.id}/block`).set(auth(admin.token)).send({});
  assert.equal(blocked.status, 200);
  assert.equal(blocked.body.user.blocked, true);
  const res = await sendRaw(victim.token, await newChat(victim.token), 'hello');
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'account_blocked');
  const blockAdmin = await request.post(`/v1/admin/users/${admin.user.id}/block`).set(auth(admin.token)).send({});
  assert.equal(blockAdmin.status, 409);
  // An admin email is never auto-blocked for device abuse either.
  const device = newDevice();
  for (let i = 0; i < 3; i += 1) {
    await signupOnDevice(`Exempt ${i}`, `r18-exempt-${Date.now()}-${i}@example.com`, device);
  }
  const adminAccount = await signupOnDevice('R18 Admin Two', 'r18-admin2@example.com', device);
  assert.equal(adminAccount.user.blocked, false);
});

test('bulk-remove deletes same-device accounts, never admins or self', async () => {
  const device = newDevice();
  const a1 = await signupOnDevice('Bulk One', `r18-bulk-${Date.now()}-1@example.com`, device);
  const a2 = await signupOnDevice('Bulk Two', `r18-bulk-${Date.now()}-2@example.com`, device);
  const a3 = await signupOnDevice('Bulk Three', `r18-bulk-${Date.now()}-3@example.com`, device);
  const out = await request.post('/v1/admin/users/bulk-delete').set(auth(admin.token)).send({ userIds: [a1.user.id, a2.user.id, admin.user.id, '000000000000000000000000'] });
  assert.equal(out.status, 200);
  assert.equal(out.body.deleted, 2);
  assert.equal(out.body.skipped.length, 2); // the admin + the missing id
  assert.equal(await User.findById(a1.user.id), null);
  assert.equal(await User.findById(a2.user.id), null);
  assert.ok(await User.findById(a3.user.id));
  // The deleted accounts can no longer sign in.
  const login = await request.post('/v1/auth/login').send({ email: a1.user.email, password: 'correct-horse-battery' });
  assert.equal(login.status, 401);
});

test('platform limits accept the new caps and reject bad values', async () => {
  const ok = await request.put('/v1/admin/platform/limits').set(auth(admin.token)).send({ guestTokenCap: 10_000, freeTokenCap: 40_000, maxAccountsPerDevice: 2 });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.guestTokenCap, 10_000);
  assert.equal(ok.body.freeTokenCap, 40_000);
  assert.equal(ok.body.maxAccountsPerDevice, 2);
  const bad = await request.put('/v1/admin/platform/limits').set(auth(admin.token)).send({ guestTokenCap: -5 });
  assert.equal(bad.status, 400);
  const badDevice = await request.put('/v1/admin/platform/limits').set(auth(admin.token)).send({ maxAccountsPerDevice: 0 });
  assert.equal(badDevice.status, 400);
  // Restore the defaults Bhavesh approved.
  const back = await request.put('/v1/admin/platform/limits').set(auth(admin.token)).send({ guestTokenCap: 20_000, freeTokenCap: 50_000, perMessageTokenCap: 25_000, maxAccountsPerDevice: 3 });
  assert.equal(back.status, 200);
  assert.equal(back.body.maxAccountsPerDevice, 3);
  // Only admins may change limits.
  const plain = await signup();
  const denied = await request.put('/v1/admin/platform/limits').set(auth(plain.token)).send({ guestTokenCap: 1 });
  assert.equal(denied.status, 403);
});

async function waitFor(fn, { timeoutMs = 10000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Opens a voice call over the WS and waits until it is listening. */
async function openCall(token) {
  const call = await request.post('/v1/calls').set(auth(token)).send({ voiceId: null });
  assert.equal(call.status, 201, JSON.stringify(call.body));
  const ws = new WebSocket(`${t.base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  ws.on('message', (raw, isBinary) => { if (!isBinary) frames.push(JSON.parse(raw.toString())); });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token, caps: ['playback'] }));
  await waitFor(() => frames.some((f) => f.type === 'state' && f.state === 'listening'), { label: 'listening' });
  return { call: call.body, ws, frames };
}

test('blocked user: a voice turn gets the 403 AND the exchange is saved in the hunt', async () => {
  const victim = await signup();
  // The call is opened while the account is fine, then it is blocked mid-call
  // (an admin blocks it, or the device-abuse rule fires): the next spoken turn
  // is refused over the socket, exactly like the chat gate refuses it.
  const { ws, frames } = await openCall(victim.token);
  await User.updateOne({ _id: victim.user.id }, { $set: { blockedAt: new Date(), blockedReason: 'admin' } });
  ws.send(JSON.stringify({ type: 'text', text: 'hunt example.com' }));
  const err = await waitFor(() => frames.find((f) => f.type === 'error'), { label: 'blocked error frame' });
  assert.equal(err.error.code, 'account_blocked');
  assert.equal(err.error.details.variant, 'blocked');
  assert.ok(err.error.details.savedUserMessageId, 'saved user message id in the error details');
  assert.ok(err.error.details.savedReplyId, 'saved reply id in the error details');
  const chatFrame = frames.find((f) => f.type === 'chat');
  assert.ok(chatFrame?.chatId, 'the hunt the exchange was saved in');
  ws.close();
  // Same as the chat gate: the spoken turn and the predefined blocked notice
  // are in the hunt, so a reload shows the same exchange.
  const messages = await waitFor(async () => {
    const r = await request.get(`/v1/chats/${chatFrame.chatId}/messages`).set(auth(victim.token));
    return r.body.items?.some((m) => m.role === 'assistant' && m.notice?.kind === 'blocked') ? r : null;
  }, { label: 'blocked exchange saved' });
  assert.deepEqual(messages.body.items.filter((m) => m.role === 'user').map((m) => m.content), ['hunt example.com']);
  const reply = messages.body.items.find((m) => m.role === 'assistant');
  assert.equal(reply.notice.kind, 'blocked');
  assert.match(reply.content, /Support/);
});

test('GET /me/usage carries the token-cap fields', async () => {
  // Guest: 20K lifetime cap, 25K per message.
  const guest = await request.post('/v1/auth/guest').send({ deviceId: newDevice() });
  await seedFreeTokens(guest.body.user.id, 6_000);
  const guestUsage = await request.get('/v1/me/usage').set(auth(guest.body.token));
  assert.equal(guestUsage.status, 200);
  assert.deepEqual(guestUsage.body.tokens.caps, {
    lifetime: { cap: 20_000, used: 6_000, remaining: 14_000 },
    perMessage: 25_000,
  });
  // Free email user: 50K lifetime cap.
  const free = await signup();
  await seedFreeTokens(free.user.id, 50_000);
  const freeUsage = await request.get('/v1/me/usage').set(auth(free.token));
  assert.equal(freeUsage.body.tokens.caps.lifetime.cap, 50_000);
  assert.equal(freeUsage.body.tokens.caps.lifetime.used, 50_000);
  assert.equal(freeUsage.body.tokens.caps.lifetime.remaining, 0);
  assert.equal(freeUsage.body.tokens.caps.perMessage, 25_000);
  // Paid user: no cap at all.
  const paid = await signup();
  await User.updateOne({ _id: paid.user.id }, { $set: { credits: 100_000 } });
  await seedFreeTokens(paid.user.id, 60_000);
  const paidUsage = await request.get('/v1/me/usage').set(auth(paid.token));
  assert.deepEqual(paidUsage.body.tokens.caps, { lifetime: null, perMessage: null });
  // Admin: unlimited, no cap.
  const adminUsage = await request.get('/v1/me/usage').set(auth(admin.token));
  assert.equal(adminUsage.body.tokens.unlimited, true);
  assert.deepEqual(adminUsage.body.tokens.caps, { lifetime: null, perMessage: null });
});

test('token caps do not apply in test mode (message count rules instead)', async () => {
  await request.put('/v1/admin/platform/mode').set(auth(admin.token)).send({ mode: 'test' });
  const guest = await request.post('/v1/auth/guest').send({ deviceId: newDevice() });
  await seedFreeTokens(guest.body.user.id, 99_999);
  const chatId = await newChat(guest.body.token);
  // Test mode still gates by message count (10 by default), not by tokens.
  const events = await readStream(`/v1/chats/${chatId}/messages`, guest.body.token, { method: 'POST', body: { content: 'hello' } });
  assert.ok(events.some((e) => e.type === 'done'));
  await request.put('/v1/admin/platform/mode').set(auth(admin.token)).send({ mode: 'production' });
});

test('teardown', async () => {
  await t.teardown();
});
