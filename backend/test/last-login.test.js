/**
 * Last login stays in sync: token refresh and session restore (GET /me) refresh
 * lastLoginAt + lastActiveAt when stale (throttled to once per ~10 min), and every
 * sign-in path (password, Google, guest create/re-entry) records the login event.
 *
 * The refresh / restore tests fail on the old code: refresh() only bumped the
 * session row and GET /me touched nothing on the user, so a user who stays
 * signed in kept a stale "Last login" in Admin forever.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const JWKS_PORT = 11441;
process.env.GOOGLE_CLIENT_ID = CLIENT_ID;
process.env.GOOGLE_JWKS_URL = `http://127.0.0.1:${JWKS_PORT}/certs`;
process.env.GUEST_MAX_NEW_PER_IP_PER_DAY = '50';

const { setup } = await import('./helpers/setup.js');

const googleKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'lastlogin-kid';
const jwks = http.createServer((_req, res) => {
  const jwk = googleKey.publicKey.export({ format: 'jwk' });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ keys: [{ ...jwk, kid: KID, alg: 'RS256', use: 'sig' }] }));
});
await new Promise((r) => jwks.listen(JWKS_PORT, r));

function googleToken(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    sub: `g-${crypto.randomUUID()}`,
    email: `g-${crypto.randomUUID().slice(0, 8)}@gmail.com`,
    email_verified: true,
    name: 'Login Test',
    iat: now,
    exp: now + 3600,
    ...overrides,
  };
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = `${enc({ alg: 'RS256', kid: KID, typ: 'JWT' })}.${enc(payload)}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(data), googleKey.privateKey).toString('base64url');
  return { credential: `${data}.${sig}`, claims: payload };
}

const t = await setup({ startWorker: false });
const { request, auth, signup } = t;
const { User } = await import('../src/db/models/account.js');
const { ActivityEvent } = await import('../src/services/activity.js');

const MIN = 60_000;
const fresh = (u) => Math.abs(Date.now() - new Date(u.lastLoginAt).getTime()) < MIN;
const setStale = (id, minsAgo) => User.updateOne({ _id: id }, { $set: { lastLoginAt: new Date(Date.now() - minsAgo * MIN), lastActiveAt: new Date(Date.now() - minsAgo * MIN) } });
const loadUser = (id) => User.findById(id).lean();

let alice;
let refreshToken;

test('setup user', async () => {
  alice = await signup('Alice LastLogin');
});

test('password login records the login event and lastLoginAt', async () => {
  const before = await ActivityEvent.countDocuments({ userId: alice.user.id, type: 'login' });
  const res = await request.post('/v1/auth/login').send({ email: alice.user.email, password: 'correct-horse-battery' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  refreshToken = res.body.refreshToken;
  const u = await loadUser(alice.user.id);
  assert.ok(fresh(u), 'lastLoginAt is now');
  assert.ok(fresh({ lastLoginAt: u.lastActiveAt }), 'lastActiveAt is now');
  assert.equal(await ActivityEvent.countDocuments({ userId: alice.user.id, type: 'login' }), before + 1);
});

test('token refresh updates a stale lastLoginAt', async () => {
  await setStale(alice.user.id, 20);
  const res = await request.post('/v1/auth/refresh').send({ refreshToken });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  refreshToken = res.body.refreshToken;
  const u = await loadUser(alice.user.id);
  assert.ok(fresh(u), 'refresh refreshed lastLoginAt');
  assert.ok(fresh({ lastLoginAt: u.lastActiveAt }), 'refresh refreshed lastActiveAt');
});

test('token refresh is throttled: a fresh lastLoginAt is left alone', async () => {
  const oneMinAgo = new Date(Date.now() - MIN);
  await User.updateOne({ _id: alice.user.id }, { $set: { lastLoginAt: oneMinAgo, lastActiveAt: oneMinAgo } });
  const res = await request.post('/v1/auth/refresh').send({ refreshToken });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  refreshToken = res.body.refreshToken;
  const u = await loadUser(alice.user.id);
  assert.equal(new Date(u.lastLoginAt).getTime(), oneMinAgo.getTime(), 'no rewrite inside the 10 min window');
  assert.equal(new Date(u.lastActiveAt).getTime(), oneMinAgo.getTime());
  // …but past the window it refreshes again.
  await setStale(alice.user.id, 11);
  const again = await request.post('/v1/auth/refresh').send({ refreshToken });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.ok(fresh(await loadUser(alice.user.id)), 'stale again after 11 min: refreshed');
});

test('session restore (GET /me) updates a stale lastLoginAt, throttled the same way', async () => {
  await setStale(alice.user.id, 20);
  const res = await request.get('/v1/me').set(auth(alice.token));
  assert.equal(res.status, 200);
  assert.ok(fresh(await loadUser(alice.user.id)), 'restore refreshed lastLoginAt');

  const oneMinAgo = new Date(Date.now() - MIN);
  await User.updateOne({ _id: alice.user.id }, { $set: { lastLoginAt: oneMinAgo, lastActiveAt: oneMinAgo } });
  const again = await request.get('/v1/me').set(auth(alice.token));
  assert.equal(again.status, 200);
  const u = await loadUser(alice.user.id);
  assert.equal(new Date(u.lastLoginAt).getTime(), oneMinAgo.getTime(), 'no rewrite inside the 10 min window');
});

test('returning guest re-entry records the login event and refreshes lastLoginAt', async () => {
  const deviceId = crypto.randomBytes(16).toString('hex');
  const first = await request.post('/v1/auth/guest').send({ deviceId });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const guestId = first.body.user.id;
  const before = await ActivityEvent.countDocuments({ userId: guestId, type: 'login' });
  await setStale(guestId, 20);
  const again = await request.post('/v1/auth/guest').send({ deviceId });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.user.id, guestId, 'same guest account comes back');
  assert.ok(fresh(await loadUser(guestId)), 're-entry refreshed lastLoginAt');
  assert.equal(await ActivityEvent.countDocuments({ userId: guestId, type: 'login' }), before + 1);
});

test('Google sign-in records the login event and refreshes lastLoginAt', async () => {
  const sub = `g-${crypto.randomUUID()}`;
  const email = `login-${Date.now()}@gmail.com`;
  const first = await request.post('/v1/auth/google').send({ credential: googleToken({ sub, email }).credential });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const userId = first.body.user.id;
  assert.ok(fresh(await loadUser(userId)), 'first Google sign-in sets lastLoginAt');
  const before = await ActivityEvent.countDocuments({ userId, type: 'login' });
  await setStale(userId, 20);
  const again = await request.post('/v1/auth/google').send({ credential: googleToken({ sub, email }).credential });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.user.id, userId, 'same account signs back in');
  assert.ok(fresh(await loadUser(userId)), 'returning Google sign-in refreshed lastLoginAt');
  assert.equal(await ActivityEvent.countDocuments({ userId, type: 'login' }), before + 1);
});

test('teardown', async () => {
  // Without this the JWKS server keeps the event loop alive and the file
  // never exits (hung the full suite under load).
  await new Promise((r) => jwks.close(r));
  await t.teardown();
});
