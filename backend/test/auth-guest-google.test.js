/**
 * Guest accounts (one per device) and Sign in with Google.
 *
 * Google is replaced by a local JWKS server and tokens we sign ourselves with
 * our own RSA key, so the real verification code path runs without internet.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const JWKS_PORT = 11437;
process.env.GOOGLE_CLIENT_ID = CLIENT_ID;
process.env.GOOGLE_JWKS_URL = `http://127.0.0.1:${JWKS_PORT}/certs`;
process.env.GUEST_MAX_NEW_PER_IP_PER_DAY = '20';
const OWNER_EMAIL = `owner-${Date.now()}@gmail.com`;
process.env.ADMIN_EMAILS = OWNER_EMAIL;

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

const t = await setup({ startWorker: false });
const { request, auth, signup } = t;
const newDevice = () => crypto.randomBytes(16).toString('hex');

test('guest: a new device gets a guest account', async () => {
  const res = await request.post('/v1/auth/guest').send({ deviceId: newDevice() });
  assert.equal(res.status, 200);
  assert.ok(res.body.token);
  assert.equal(res.body.user.isGuest, true);
  assert.equal(res.body.user.email, null, 'guests never expose the placeholder email');
  assert.match(res.body.user.name, /^Guest [0-9A-F]{4}$/);
  const me = await request.get('/v1/me').set(auth(res.body.token));
  assert.equal(me.status, 200);
  assert.equal(me.body.isGuest, true);
});

test('guest: the same device always gets the same account back', async () => {
  const deviceId = newDevice();
  const first = await request.post('/v1/auth/guest').send({ deviceId });
  const second = await request.post('/v1/auth/guest').send({ deviceId });
  assert.equal(first.body.user.id, second.body.user.id);
  assert.notEqual(first.body.token, second.body.token, 'each visit is its own session');
  const other = await request.post('/v1/auth/guest').send({ deviceId: newDevice() });
  assert.notEqual(other.body.user.id, first.body.user.id);
});

test('guest: bad device ids are rejected', async () => {
  for (const deviceId of ['', 'short', 'z'.repeat(32), 'a'.repeat(33)]) {
    const res = await request.post('/v1/auth/guest').send({ deviceId });
    assert.equal(res.status, 400, `deviceId ${JSON.stringify(deviceId)} should be rejected`);
  }
});

test('guest: Armory, connectors and wallet top-ups need a saved account', async () => {
  const { body } = await request.post('/v1/auth/guest').send({ deviceId: newDevice() });
  const h = auth(body.token);
  const armory = await request.post('/v1/armory/platforms/hackerone/connect').set(h).send({ credentials: { username: 'x', token: 'y' } });
  assert.equal(armory.status, 403);
  assert.equal(armory.body.error.code, 'guest_restricted');
  const topup = await request.post('/v1/wallet/topups').set(h).send({ amount: 100 });
  assert.equal(topup.body.error.code, 'guest_restricted');
  const connector = await request.post('/v1/connectors/github/connect').set(h).send({});
  assert.equal(connector.body.error.code, 'guest_restricted');
  // Hunting itself works for guests.
  const chat = await request.post('/v1/chats').set(h).send({ title: 'Guest hunt' });
  assert.equal(chat.status, 201);
});

test('guest upgrade: keeps the same account and its hunts, unlinks the device', async () => {
  const deviceId = newDevice();
  const guest = (await request.post('/v1/auth/guest').send({ deviceId })).body;
  const chat = await request.post('/v1/chats').set(auth(guest.token)).send({ title: 'Before upgrade' });
  const email = `saved-${Date.now()}@example.com`;

  const up = await request.post('/v1/auth/guest/upgrade').set(auth(guest.token)).send({ name: 'Saved Sam', email, password: 'correct-horse-battery' });
  assert.equal(up.status, 200);
  assert.equal(up.body.user.id, guest.user.id);
  assert.equal(up.body.user.isGuest, false);
  assert.equal(up.body.user.email, email);

  // Same session keeps working and still sees the hunt.
  const hunt = await request.get(`/v1/chats/${chat.body.id}`).set(auth(guest.token));
  assert.equal(hunt.status, 200);
  // Password login now works.
  const login = await request.post('/v1/auth/login').send({ email, password: 'correct-horse-battery' });
  assert.equal(login.body.user.id, guest.user.id);
  // The device no longer opens the saved account without a password.
  const again = await request.post('/v1/auth/guest').send({ deviceId });
  assert.notEqual(again.body.user.id, guest.user.id);
  assert.equal(again.body.user.isGuest, true);
  // A second upgrade is refused.
  const twice = await request.post('/v1/auth/guest/upgrade').set(auth(guest.token)).send({ email: `x${email}`, password: 'correct-horse-battery' });
  assert.equal(twice.body.error.code, 'not_a_guest');
});

test('guest upgrade: an email already in use is refused', async () => {
  const taken = await signup('Taken');
  const guest = (await request.post('/v1/auth/guest').send({ deviceId: newDevice() })).body;
  const res = await request.post('/v1/auth/guest/upgrade').set(auth(guest.token)).send({ email: taken.user.email, password: 'correct-horse-battery' });
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'email_taken');
});

test('google: a valid token signs in, and the same Google account returns the same user', async () => {
  const { credential, claims } = googleToken();
  const first = await request.post('/v1/auth/google').send({ credential });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.user.email, claims.email);
  assert.equal(first.body.user.googleLinked, true);
  assert.equal(first.body.user.hasPassword, false);
  const second = await request.post('/v1/auth/google').send({ credential: googleToken({ sub: claims.sub, email: claims.email }).credential });
  assert.equal(second.body.user.id, first.body.user.id);
  // Google-only accounts cannot be opened with a password guess.
  const pw = await request.post('/v1/auth/login').send({ email: claims.email, password: 'anything-at-all' });
  assert.equal(pw.status, 401);
});

test('google: links to an existing email account only when Google verified the email', async () => {
  const existing = await signup('Email First');
  const unverified = await request.post('/v1/auth/google').send({ credential: googleToken({ email: existing.user.email, email_verified: false }).credential });
  assert.notEqual(unverified.status, 200, 'an unverified email must not take over an account');
  const verified = await request.post('/v1/auth/google').send({ credential: googleToken({ email: existing.user.email }).credential });
  assert.equal(verified.status, 200);
  assert.equal(verified.body.user.id, existing.user.id);
});

test('google: forged, foreign and expired tokens are rejected', async () => {
  const cases = {
    'signed by an unknown key': googleToken({}, { key: strangerKey.privateKey }).credential,
    'unknown kid': googleToken({}, { kid: 'nope' }).credential,
    'aud is another app': googleToken({ aud: 'someone-else.apps.googleusercontent.com' }).credential,
    'wrong issuer': googleToken({ iss: 'https://evil.example.com' }).credential,
    expired: googleToken({ exp: Math.floor(Date.now() / 1000) - 3600 }).credential,
    'alg none': (() => {
      const [, payload] = googleToken().credential.split('.');
      return `${Buffer.from(JSON.stringify({ alg: 'none', kid: KID })).toString('base64url')}.${payload}.`;
    })(),
    'tampered payload': (() => {
      const [h, , s] = googleToken().credential.split('.');
      const evil = Buffer.from(JSON.stringify({ iss: 'accounts.google.com', aud: CLIENT_ID, sub: 'admin', email: 'a@b.c', email_verified: true, exp: 9e9 })).toString('base64url');
      return `${h}.${evil}.${s}`;
    })(),
  };
  for (const [label, credential] of Object.entries(cases)) {
    const res = await request.post('/v1/auth/google').send({ credential });
    assert.equal(res.status, 422, `${label}: expected 422, got ${res.status}`);
    assert.equal(res.body.error.code, 'google_token_invalid', label);
  }
});

test('google upgrade: a guest can save their account with Google', async () => {
  const guest = (await request.post('/v1/auth/guest').send({ deviceId: newDevice() })).body;
  const { credential, claims } = googleToken({ name: 'Guest Turned Google' });
  const res = await request.post('/v1/auth/guest/upgrade/google').set(auth(guest.token)).send({ credential });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.user.id, guest.user.id);
  assert.equal(res.body.user.isGuest, false);
  assert.equal(res.body.user.email, claims.email);
  const login = await request.post('/v1/auth/google').send({ credential: googleToken({ sub: claims.sub, email: claims.email }).credential });
  assert.equal(login.body.user.id, guest.user.id);
});

test('guest: new guests per IP are capped, returning devices are not', async () => {
  const returning = newDevice();
  const firstVisit = await request.post('/v1/auth/guest').send({ deviceId: returning });
  assert.equal(firstVisit.status, 200, 'under the cap a new device gets in');
  let capped = null;
  for (let i = 0; i < 25 && !capped; i += 1) {
    const res = await request.post('/v1/auth/guest').send({ deviceId: newDevice() });
    if (res.status === 429) capped = res;
  }
  assert.ok(capped, 'the per-IP cap should kick in');
  assert.ok(capped.headers['retry-after']);
  const back = await request.post('/v1/auth/guest').send({ deviceId: returning });
  assert.equal(back.status, 200, 'a returning device still gets in');
});

// ---------------------------------------------------------------- admin takeover (security)

test('typing the admin email at sign-up (or in Profile) does not make anyone an admin', async () => {
  const squatter = await signup('Squatter', OWNER_EMAIL);
  const me = await request.get('/v1/me').set(auth(squatter.token));
  assert.equal(me.body.user?.isAdmin ?? me.body.isAdmin, false);
  for (const path of ['/v1/admin/stats', '/v1/admin/users', '/v1/admin/inbox', '/v1/admin/control-token']) {
    const res = await request[path.endsWith('control-token') ? 'post' : 'get'](path).set(auth(squatter.token));
    assert.ok([403, 404].includes(res.status), `${path} -> ${res.status}`);
  }
  // Renaming an ordinary account's email to the admin's is refused (taken) — and a
  // fresh address that later appears in ADMIN_EMAILS still needs Google to count.
  const other = await signup('Other');
  const rename = await request.patch('/v1/me').set(auth(other.token)).send({ email: OWNER_EMAIL });
  assert.ok(rename.status >= 400);
});

test('the real owner signing in with Google takes the account back: squatter password + sessions die, admin unlocks', async () => {
  const squatterLogin = await request.post('/v1/auth/login').send({ email: OWNER_EMAIL, password: 'correct-horse-battery' });
  assert.equal(squatterLogin.status, 200);

  const { credential } = googleToken({ email: OWNER_EMAIL, email_verified: true, name: 'Real Owner' });
  const owner = await request.post('/v1/auth/google').send({ credential });
  assert.equal(owner.status, 200);
  const me = await request.get('/v1/me').set(auth(owner.body.token));
  assert.equal(me.body.user?.isAdmin ?? me.body.isAdmin, true);
  assert.equal((await request.get('/v1/admin/stats').set(auth(owner.body.token))).status, 200);

  // The squatter's old session and password no longer work.
  assert.equal((await request.get('/v1/me').set(auth(squatterLogin.body.token))).status, 401);
  const again = await request.post('/v1/auth/login').send({ email: OWNER_EMAIL, password: 'correct-horse-battery' });
  assert.equal(again.status, 401);
});

test('teardown', async () => {
  await new Promise((r) => jwks.close(r));
  await t.teardown();
});
