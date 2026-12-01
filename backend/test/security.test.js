/**
 * Security: per-resource authorisation (no IDOR), SSRF guard, validation,
 * refresh-token rotation with reuse detection, password-change semantics.
 * Runs with ALLOW_PRIVATE_NETWORK_TARGETS=false (the default).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { setup } from './helpers/setup.js';

const t = await setup({ allowPrivateTargets: false });
const { request, auth, signup, base } = t;

let alice;
let bob;

test('setup users', async () => {
  alice = await signup('Alice');
  bob = await signup('Bob');
});

test('no IDOR: Bob cannot read, rename or delete Alice\'s hunt', async () => {
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'Alice hunt' });
  const chatId = chat.body.id;
  for (const [method, url, body] of [
    ['get', `/v1/chats/${chatId}`],
    ['get', `/v1/chats/${chatId}/messages`],
    ['patch', `/v1/chats/${chatId}`, { title: 'pwned' }],
    ['delete', `/v1/chats/${chatId}`],
  ]) {
    const res = await request[method](url).set(auth(bob.token)).send(body ?? {});
    assert.equal(res.status, 404, `${method} ${url} should 404, got ${res.status}`);
  }
  const mine = await request.get(`/v1/chats/${chatId}`).set(auth(alice.token));
  assert.equal(mine.status, 200);
});

test('SSRF: internal addresses are refused', async () => {
  const { safeFetch } = await import('../src/services/scope.js');
  await assert.rejects(safeFetch('http://169.254.169.254/latest/meta-data/'), /internal/);
  await assert.rejects(safeFetch('http://127.0.0.1:8080/admin'), /internal/);
  await assert.rejects(safeFetch('http://localhost:8080/admin'), /internal/);
  await assert.rejects(safeFetch('http://[::1]/'), /internal/);
});

test('scope guard: out-of-scope targets are refused by the tools', async () => {
  const { assertInScope } = await import('../src/services/scope.js');
  await assert.rejects(assertInScope(alice.user.id, 'https://victim.example.org'), /not in scope/);
});

test('refresh token rotation + reuse detection', async () => {
  const login = await request.post('/v1/auth/login').send({ email: alice.user.email, password: 'correct-horse-battery' });
  const refreshToken = login.body.refreshToken;
  assert.ok(refreshToken);

  const first = await request.post('/v1/auth/refresh').send({ refreshToken });
  assert.equal(first.status, 200);
  assert.notEqual(first.body.refreshToken, refreshToken);

  // Replaying the old token revokes the whole session (theft signal).
  const replay = await request.post('/v1/auth/refresh').send({ refreshToken });
  assert.equal(replay.status, 401);

  const me = await request.get('/v1/me').set(auth(login.body.token));
  assert.equal(me.status, 401, 'session revoked after token reuse');
});

test('wrong current password is 403, never 401', async () => {
  const res = await request.post('/v1/me/password').set(auth(alice.token)).send({ currentPassword: 'wrong-password', newPassword: 'new-correct-horse' });
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'wrong_password');
  const me = await request.get('/v1/me').set(auth(alice.token));
  assert.equal(me.status, 200, 'still signed in after a wrong password');
});

test('validation: bad input is 400 with a field', async () => {
  const res = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'x'.repeat(500) });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'validation');
  assert.equal(res.body.error.details.field, 'title');
});

test('voice socket: no auth frame closes with 4401', async () => {
  const call = await request.post('/v1/calls').set(auth(alice.token)).send({ voiceId: null });
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const code = await new Promise((resolve) => {
    ws.on('close', (c) => resolve(c));
    ws.on('error', () => resolve(-1));
    setTimeout(() => resolve('timeout'), 8000);
  });
  assert.equal(code, 4401);
});

test('voice socket: auth frame gets a listening state', async () => {
  const call = await request.post('/v1/calls').set(auth(alice.token)).send({ voiceId: null });
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const state = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no state frame')), 8000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: alice.token })));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'state') {
        clearTimeout(timer);
        resolve(msg.state);
      }
    });
    ws.on('error', reject);
  });
  assert.equal(state, 'listening');
  ws.send(JSON.stringify({ type: 'end' }));
  ws.close();
});

test('teardown', async () => {
  await t.teardown();
});
