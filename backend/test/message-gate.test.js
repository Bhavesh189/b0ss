/**
 * Message gate: every non-admin account gets ONE free message (one reply) in
 * its lifetime, then needs a recharged balance. One free message per device
 * and per signup network too. Admins (Google-verified ADMIN_EMAILS) are
 * unlimited. The blocked answer is a predefined text in the user's language.
 * Uses the mock LLM and a local fake Google JWKS. No real AI calls.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const JWKS_PORT = 11438;
process.env.GOOGLE_CLIENT_ID = CLIENT_ID;
process.env.GOOGLE_JWKS_URL = `http://127.0.0.1:${JWKS_PORT}/certs`;
process.env.GUEST_MAX_NEW_PER_IP_PER_DAY = '20';
process.env.GUEST_MESSAGE_LIMIT = '1';
process.env.FREE_MESSAGE_PER_IP = 'true';
process.env.TEST_SIGNUP_CREDITS = '0';
process.env.FREE_MESSAGE_TOKEN_BUDGET = '30000';
process.env.FREE_MESSAGE_MAX_STEPS = '6';
process.env.ADMIN_EMAILS = 'gate-admin@gmail.com';

const { setup } = await import('./helpers/setup.js');

// --- a fake Google: one signing key served as JWKS, plus a key Google never published
const googleKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const strangerKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'test-kid-1';
const jwks = http.createServer((_req, res) => {
  const jwk = googleKey.publicKey.export({ format: 'jwk' });
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' });
  res.end(JSON.stringify({ keys: [{ ...jwk, kid: KID, alg: 'RS256', use: 'sig' }] }));
});
await new Promise((r) => jwks.listen(JWKS_PORT, r));

function googleToken(overrides = {}, { key = googleKey.privateKey, kid = KID, alg = 'RS256' } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg, kid, typ: 'JWT' };
  const payload = {
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    sub: `g-${crypto.randomUUID()}`,
    email: `g-${crypto.randomUUID().slice(0, 8)}@gmail.com`,
    email_verified: true,
    name: 'Gita Google',
    iat: now,
    exp: now + 3600,
    ...overrides,
  };
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = `${enc(header)}.${enc(payload)}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(data), key).toString('base64url');
  return { credential: `${data}.${sig}`, claims: payload };
}

const t = await setup();
const { User, FreeMessageClaim } = await import('../src/db/models/account.js');
// Each test simulates its own network: wipe the per-IP claims between tests.
const freshNetwork = () => FreeMessageClaim.deleteMany({ key: /^ip:/ });
const { request, auth, signup, readStream } = t;
const newDevice = () => crypto.randomBytes(16).toString('hex');

async function newChat(token) {
  const chat = await request.post('/v1/chats').set(auth(token)).send({ title: '' });
  assert.equal(chat.status, 201);
  return chat.body.id;
}

/** POSTs a message without reading the stream; returns status + JSON body when it is an error. */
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


async function sendRawDevice(token, chatId, content, device) {
  const res = await fetch(`${t.base}/v1/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { ...auth(token), 'Content-Type': 'application/json', Accept: 'text/event-stream', 'x-b0ss-device': device },
    body: JSON.stringify({ content }),
  });
  const isJson = res.headers.get('content-type')?.includes('application/json');
  const body = isJson ? await res.json() : null;
  if (!isJson) await res.body?.cancel();
  return { status: res.status, body };
}

test('gate: one free message + reply, then 402 recharge_required (no logout)', async () => {
  await freshNetwork();
  const g = await request.post('/v1/auth/guest').send({ deviceId: newDevice() });
  const token = g.body.token;
  assert.equal(g.body.user.freeMessagesLeft, 1);
  assert.equal(g.body.user.access, 'free');
  const chatId = await newChat(token);
  const events = await readStream(`/v1/chats/${chatId}/messages`, token, { body: { content: 'hello there, please check example.com' } });
  assert.ok(events.some((e) => e.type === 'done'), 'first message gets a reply');
  await waitIdle(token, chatId);

  const me = await request.get('/v1/me').set(auth(token));
  assert.equal(me.body.freeMessagesLeft, 0);
  assert.equal(me.body.needsRecharge, true);
  assert.equal(me.body.language, 'en');

  // Second message in the same chat: blocked.
  const second = await sendRaw(token, chatId, 'and again please');
  assert.equal(second.status, 402);
  assert.equal(second.body.error.code, 'recharge_required');
  assert.equal(second.body.error.details.variant, 'free');
  assert.equal(second.body.error.details.needsAccount, true, 'guests are told to sign in first');
  assert.match(second.body.error.details.text, /B0SS/);
  // Out of recharge (r15): the message is kept and B0SS answers it in the chat
  // with the predefined text (zero AI tokens), saved with its recharge notice.
  assert.ok(second.body.error.details.savedUserMessageId && second.body.error.details.savedReplyId);
  const saved = (await request.get(`/v1/chats/${chatId}/messages`).set(auth(token))).body;
  const list = saved.items ?? saved.messages ?? [];
  const blocked = list.find((m) => m.id === second.body.error.details.savedUserMessageId);
  const answer = list.find((m) => m.id === second.body.error.details.savedReplyId);
  assert.equal(blocked?.content, 'and again please');
  assert.equal(answer?.role, 'assistant');
  assert.equal(answer?.notice?.kind, 'recharge');
  assert.equal(answer?.content, second.body.error.details.text);

  // Session is still valid (the frontend must not log out on this 402).
  assert.equal((await request.get('/v1/me').set(auth(token))).status, 200);
  // Calls are blocked too.
  const call = await request.post('/v1/calls').set(auth(token)).send({ voiceId: null });
  assert.equal(call.status, 402);
  assert.equal(call.body.error.code, 'recharge_required');
});

test('gate: a new chat does not reset it, nor does linking Google; regenerate is blocked', async () => {
  await freshNetwork();
  const u = await signup('Pass Word');
  const chatId = await newChat(u.token);
  await readStream(`/v1/chats/${chatId}/messages`, u.token, { body: { content: 'first message here' } });
  await waitIdle(u.token, chatId);
  const fresh = await sendRaw(u.token, await newChat(u.token), 'second, in a new hunt');
  assert.equal(fresh.status, 402);
  assert.equal(fresh.body.error.code, 'recharge_required');

  const msgs = await request.get(`/v1/chats/${chatId}/messages`).set(auth(u.token));
  const reply = (msgs.body.items ?? msgs.body).filter((m) => m.role === 'assistant').pop();
  assert.ok(reply);
  const regen = await request.post(`/v1/chats/${chatId}/messages/${reply.id}/regenerate`).set(auth(u.token)).send({});
  assert.equal(regen.status, 402);

  const link = await request.post('/v1/auth/link/google').set(auth(u.token)).send({ credential: googleToken().credential });
  assert.equal(link.status, 200, JSON.stringify(link.body));
  assert.equal(link.body.user.needsRecharge, true, 'Google alone does not unlock more messages');
  assert.equal((await sendRaw(u.token, chatId, 'third try')).status, 402);
});

test('gate: recharge unlocks; running out mid-use shows the balance variant', async () => {
  await freshNetwork();
  const u = await signup('Recharger');
  const chatId = await newChat(u.token);
  await readStream(`/v1/chats/${chatId}/messages`, u.token, { body: { content: 'first message here' } });
  await waitIdle(u.token, chatId);
  assert.equal((await sendRaw(u.token, chatId, 'blocked now')).status, 402);

  // A verified top-up (what an admin approving a UPI payment does).
  await User.updateOne({ _id: u.user.id }, { $inc: { credits: 1_000_000, balanceMinor: 9900 }, $set: { rechargedAt: new Date() } });
  const ok = await readStream(`/v1/chats/${chatId}/messages`, u.token, { body: { content: 'after recharge' } });
  assert.ok(ok.some((e) => e.type === 'done'));
  await waitIdle(u.token, chatId);
  const after = (await User.findById(u.user.id).lean()).credits;
  assert.ok(after < 1_000_000, 'tokens were taken from the balance');

  await User.updateOne({ _id: u.user.id }, { $set: { credits: 0 } });
  const empty = await sendRaw(u.token, chatId, 'out of balance');
  assert.equal(empty.status, 402);
  assert.equal(empty.body.error.details.variant, 'balance');
  assert.equal(empty.body.error.details.reason, 'balance_finished');
});

test('gate: blocked text follows the user language (zero AI calls)', async () => {
  await freshNetwork();
  const u = await signup('Hindi User');
  const chatId = await newChat(u.token);
  await readStream(`/v1/chats/${chatId}/messages`, u.token, { body: { content: 'नमस्ते, कृपया मेरी साइट की जांच करें' } });
  await waitIdle(u.token, chatId);
  assert.equal((await request.get('/v1/me').set(auth(u.token))).body.language, 'hi');
  const hi = await sendRaw(u.token, chatId, 'नमस्ते फिर से');
  assert.equal(hi.body.error.details.language, 'hi');
  assert.match(hi.body.error.details.text, /रिचार्ज/);
  const ar = await sendRaw(u.token, chatId, 'مرحبا، أحتاج إلى مساعدة في حسابي من فضلك');
  assert.equal(ar.body.error.details.language, 'ar');
  assert.equal(ar.body.error.details.dir, 'rtl');
});

test('gate: one free message per device and per signup network', async () => {
  await freshNetwork();
  const device = newDevice();
  const a = await signup('Device A');
  const chatA = await newChat(a.token);
  const first = await sendRawDevice(a.token, chatA, 'first message from this device', device);
  assert.notEqual(first.status, 402);
  await waitIdle(a.token, chatA);

  // Another account on the SAME network: blocked by the network rule.
  const b = await signup('Device B');
  const sameNet = await sendRawDevice(b.token, await newChat(b.token), 'free message again?', newDevice());
  assert.equal(sameNet.status, 402);
  assert.equal(sameNet.body.error.code, 'recharge_required');

  // New network, but the SAME device: blocked by the device rule.
  await freshNetwork();
  const c = await signup('Device C');
  const sameDevice = await sendRawDevice(c.token, await newChat(c.token), 'and from the same browser', device);
  assert.equal(sameDevice.status, 402);
});

test('gate: admins are unlimited (no gate, no balance, no budgets) and still metered', async () => {
  await freshNetwork();
  const g = googleToken({ email: 'gate-admin@gmail.com' });
  const login = await request.post('/v1/auth/google').send({ credential: g.credential });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.equal(login.body.user.isAdmin, true);
  assert.equal(login.body.user.freeMessagesLeft, null);
  const token = login.body.token;
  const chatId = await newChat(token);
  for (const text of ['one', 'two', 'three']) {
    const ev = await readStream(`/v1/chats/${chatId}/messages`, token, { body: { content: `admin message ${text}` } });
    assert.ok(ev.some((e) => e.type === 'done'), `admin message ${text}`);
    await waitIdle(token, chatId);
  }
  const { UsageEvent } = await import('../src/db/models/billing.js');
  assert.ok((await UsageEvent.countDocuments({ userId: login.body.user.id })) >= 3, 'admin usage is still recorded');
  assert.equal((await User.findById(login.body.user.id).lean()).credits, 0, 'admin balance untouched');
});

test('signup: per-network cap on new accounts', async () => {
  const { reloadConfig } = await import('../src/config/env.js');
  process.env.SIGNUP_MAX_PER_IP_PER_HOUR = '1';
  process.env.NODE_ENV = 'test';
  reloadConfig();
  // Tests run with a 100x bucket; this suite has already signed up several accounts,
  // so push past 100 quickly by checking the limit function through the API.
  let last;
  for (let i = 0; i < 101; i += 1) {
    last = await request.post('/v1/auth/signup').send({ name: 'Cap', email: `cap-${crypto.randomUUID().slice(0, 8)}@example.com`, password: 'a-long-password-123' });
    if (last.status === 429) break;
  }
  assert.equal(last.status, 429);
  assert.equal(last.body.error.code, 'rate_limited');
  process.env.SIGNUP_MAX_PER_IP_PER_HOUR = '5';
  reloadConfig();
});

test('link/google: 409 when that Google account belongs to another user', async () => {
  const a = await signup('Alpha');
  const b = await signup('Beta');
  const g = googleToken();
  assert.equal((await request.post('/v1/auth/link/google').set(auth(a.token)).send({ credential: g.credential })).status, 200);
  const again = await request.post('/v1/auth/link/google').set(auth(b.token)).send({ credential: googleToken({ sub: g.claims.sub, email: g.claims.email }).credential });
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, 'google_taken');
  // A different Google account on an already-linked account: 409 too.
  const other = await request.post('/v1/auth/link/google').set(auth(a.token)).send({ credential: googleToken().credential });
  assert.equal(other.status, 409);
  assert.equal(other.body.error.code, 'google_already_linked');
});

test('link/google: rejects bad tokens, unverified email and guests', async () => {
  const u = await signup('Checks');
  const forged = googleToken({}, { key: strangerKey.privateKey });
  const bad = await request.post('/v1/auth/link/google').set(auth(u.token)).send({ credential: forged.credential });
  assert.equal(bad.status, 422);
  assert.equal(bad.body.error.code, 'google_token_invalid');
  const unverified = await request.post('/v1/auth/link/google').set(auth(u.token)).send({ credential: googleToken({ email_verified: false }).credential });
  assert.equal(unverified.status, 422);
  const g = await request.post('/v1/auth/guest').send({ deviceId: newDevice() });
  const guest = await request.post('/v1/auth/link/google').set(auth(g.body.token)).send({ credential: googleToken().credential });
  assert.equal(guest.status, 400);
  assert.equal(guest.body.error.code, 'use_guest_upgrade');
  assert.equal((await request.post('/v1/auth/link/google').send({ credential: googleToken().credential })).status, 401);
});

test('gate: a provider error (e.g. 404) does NOT use up the free message; a success does', async () => {
  await freshNetwork();
  const { config } = await import('../src/config/env.js');
  const g = await request.post('/v1/auth/guest').send({ deviceId: newDevice() });
  const token = g.body.token;
  const chatId = await newChat(token);
  const realBase = config.AI_BASE_URL;
  config.AI_BASE_URL = realBase.replace(/\/v1$/, '/missing'); // mock answers 404 here, like a wrong base URL
  let events;
  try {
    events = await readStream(`/v1/chats/${chatId}/messages`, token, { body: { content: 'check example.com please' } });
  } finally {
    config.AI_BASE_URL = realBase;
  }
  const err = events.find((e) => e.type === 'error');
  assert.ok(err, 'the failed turn reports an error');
  assert.match(err.data?.error?.message ?? err.error?.message ?? JSON.stringify(err), /status 404/);
  assert.match(JSON.stringify(err), /freeMessageRefunded/);
  await waitIdle(token, chatId);
  let me = await request.get('/v1/me').set(auth(token));
  assert.equal(me.body.freeMessagesLeft, 1, 'free message refunded after the provider error');

  // Now the provider works: the retry gets its reply and only then uses the free message.
  const ok = await readStream(`/v1/chats/${chatId}/messages`, token, { body: { content: 'check example.com please' } });
  assert.ok(ok.some((e) => e.type === 'done'));
  await waitIdle(token, chatId);
  me = await request.get('/v1/me').set(auth(token));
  assert.equal(me.body.freeMessagesLeft, 0);
  const again = await sendRaw(token, chatId, 'one more');
  assert.equal(again.status, 402);
});


test('teardown', async () => {
  await new Promise((r) => jwks.close(r));
  await t.teardown();
});
