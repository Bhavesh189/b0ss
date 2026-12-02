/**
 * Google message gate: accounts without Google (guests AND email/password)
 * get one message and one reply, then must link Google. Google-linked
 * accounts are unlimited. Uses the mock LLM and a local fake Google JWKS.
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

test('gate: guest gets one message + reply, then google_login_required (no logout)', async () => {
  const g = await request.post('/v1/auth/guest').send({ deviceId: newDevice() });
  const token = g.body.token;
  assert.equal(g.body.user.freeMessagesLeft, 1);
  assert.equal(g.body.user.needsGoogle, false);
  const chatId = await newChat(token);
  const events = await readStream(`/v1/chats/${chatId}/messages`, token, { body: { content: 'hello there' } });
  assert.ok(events.some((e) => e.type === 'done'), 'first message gets a reply');
  await waitIdle(token, chatId);

  const me = await request.get('/v1/me').set(auth(token));
  assert.equal(me.body.freeMessagesLeft, 0);
  assert.equal(me.body.needsGoogle, true);

  // Second message, even in a brand-new chat: blocked with the gate code.
  const second = await sendRaw(token, await newChat(token), 'and again');
  assert.equal(second.status, 403);
  assert.equal(second.body.error.code, 'google_login_required');
  assert.equal(second.body.error.message, 'Sign in with Google to keep chatting.');

  // Session is still valid (the frontend must not log out on this 403).
  assert.equal((await request.get('/v1/me').set(auth(token))).status, 200);

  // Calls are blocked too.
  const call = await request.post('/v1/calls').set(auth(token)).send({ voiceId: null });
  assert.equal(call.status, 403);
  assert.equal(call.body.error.code, 'google_login_required');

  // Upgrade with Google keeps the account and lifts the limit.
  const { credential } = googleToken();
  const up = await request.post('/v1/auth/guest/upgrade/google').set(auth(token)).send({ credential });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.user.id, g.body.user.id);
  assert.equal(up.body.user.freeMessagesLeft, null);
  const third = await readStream(`/v1/chats/${chatId}/messages`, token, { body: { content: 'now with google' } });
  assert.ok(third.some((e) => e.type === 'done'));
});

test('gate: email/password account is gated too; /auth/link/google unlocks it', async () => {
  const u = await signup('Pass Word');
  const chatId = await newChat(u.token);
  await readStream(`/v1/chats/${chatId}/messages`, u.token, { body: { content: 'first' } });
  await waitIdle(u.token, chatId);
  const blocked = await sendRaw(u.token, chatId, 'second');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, 'google_login_required');

  // Regenerating the reply is also a reply: blocked.
  const msgs = await request.get(`/v1/chats/${chatId}/messages`).set(auth(u.token));
  const list = msgs.body.items ?? msgs.body;
  const reply = list.filter((m) => m.role === 'assistant').pop();
  if (reply) {
    const regen = await request.post(`/v1/chats/${chatId}/messages/${reply.id}/regenerate`).set(auth(u.token)).send({});
    assert.equal(regen.status, 403);
    assert.equal(regen.body.error.code, 'google_login_required');
  }

  const g = googleToken();
  const link = await request.post('/v1/auth/link/google').set(auth(u.token)).send({ credential: g.credential });
  assert.equal(link.status, 200, JSON.stringify(link.body));
  assert.equal(link.body.user.id, u.user.id);
  assert.equal(link.body.user.googleLinked, true);
  assert.equal(link.body.user.email, u.user.email, 'keeps its own email');
  assert.equal(link.body.user.needsGoogle, false);
  const after = await readStream(`/v1/chats/${chatId}/messages`, u.token, { body: { content: 'second, linked' } });
  assert.ok(after.some((e) => e.type === 'done'));

  // Google sign-in now opens the same account.
  const login = await request.post('/v1/auth/google').send({ credential: googleToken({ sub: g.claims.sub, email: g.claims.email }).credential });
  assert.equal(login.body.user.id, u.user.id);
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

test('teardown', async () => {
  await new Promise((r) => jwks.close(r));
  await t.teardown();
});
