/**
 * Profile avatars (Google `picture` claim) + admin user analytics.
 *
 * Google is a local JWKS server with our own RSA key (same pattern as
 * auth-guest-google.test.js), so the real ID-token verification runs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const JWKS_PORT = 11438;
const ADMIN_EMAIL = `boss-admin-${Date.now()}@example.com`;
process.env.GOOGLE_CLIENT_ID = CLIENT_ID;
process.env.GOOGLE_JWKS_URL = `http://127.0.0.1:${JWKS_PORT}/certs`;
process.env.GUEST_MAX_NEW_PER_IP_PER_DAY = '50';
process.env.ADMIN_EMAILS = ADMIN_EMAIL;

const { setup } = await import('./helpers/setup.js');

const googleKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'analytics-kid';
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
    name: 'Bhavna Google',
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
const { ActivityEvent, csvCell } = await import('../src/services/activity.js');
const { User } = await import('../src/db/models/account.js');
const UA_ANDROID = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36';
const PIC1 = 'https://lh3.googleusercontent.com/a/photo-one=s96-c';
const PIC2 = 'https://lh3.googleusercontent.com/a/photo-two=s96-c';

let admin;
let normal;

test('setup', async () => {
  admin = await t.signupAdmin('Admin', ADMIN_EMAIL);
  normal = await signup('Normal Person');
});

// ---------------------------------------------------------------- avatars

test('Google sign-in saves the picture as avatarUrl; refreshed on the next login', async () => {
  const sub = `g-${crypto.randomUUID()}`;
  const email = `pic-${Date.now()}@gmail.com`;
  const first = await request.post('/v1/auth/google').set('User-Agent', UA_ANDROID).send({ credential: googleToken({ sub, email, picture: PIC1 }).credential });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.user.avatarUrl, PIC1);
  assert.equal((await request.get('/v1/me').set(auth(first.body.token))).body.avatarUrl, PIC1);

  const again = await request.post('/v1/auth/google').send({ credential: googleToken({ sub, email, picture: PIC2 }).credential });
  assert.equal(again.body.user.avatarUrl, PIC2, 'photo refreshed on each Google login');
  assert.equal((await request.get('/v1/me').set(auth(again.body.token))).body.avatarUrl, PIC2);
});

test('a non-Google or non-https picture is never exposed', async () => {
  for (const picture of ['javascript:alert(1)', 'http://lh3.googleusercontent.com/a/x', 'https://evil.example.com/a.png']) {
    const res = await request.post('/v1/auth/google').send({ credential: googleToken({ picture }).credential });
    assert.equal(res.status, 200);
    assert.equal(res.body.user.avatarUrl, null, picture);
  }
});

test('guest upgrade with Google and /auth/link/google both save the photo', async () => {
  const guest = await request.post('/v1/auth/guest').send({ deviceId: crypto.randomBytes(16).toString('hex') });
  const up = await request.post('/v1/auth/guest/upgrade/google').set(auth(guest.body.token)).send({ credential: googleToken({ picture: PIC1 }).credential });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.user.avatarUrl, PIC1);

  const emailUser = await signup('Email Only');
  assert.equal((await request.get('/v1/me').set(auth(emailUser.token))).body.avatarUrl, null, 'no photo: the frontend shows the first letter');
  const link = await request.post('/v1/auth/link/google').set(auth(emailUser.token)).send({ credential: googleToken({ picture: PIC2 }).credential });
  assert.equal(link.status, 200, JSON.stringify(link.body));
  assert.equal(link.body.user.avatarUrl, PIC2);
});

// ---------------------------------------------------------------- access

test('admin analytics: 401 without auth, 403 for non-admins and guests', async () => {
  const paths = ['/v1/admin/stats', '/v1/admin/users', `/v1/admin/users/${'a'.repeat(24)}`, '/v1/admin/activity', '/v1/admin/export.csv'];
  const guest = await request.post('/v1/auth/guest').send({ deviceId: crypto.randomBytes(16).toString('hex') });
  for (const p of paths) {
    assert.equal((await request.get(p)).status, 401, p);
    assert.equal((await request.get(p).set(auth(normal.token))).status, 403, p);
    assert.equal((await request.get(p).set(auth(guest.body.token))).status, 403, p);
  }
});

// ---------------------------------------------------------------- events

test('events: signup/login with method + coarse device, logout, guest_created, google_linked, settings_changed', async () => {
  const email = `events-${Date.now()}@example.com`;
  const res = await request.post('/v1/auth/signup').set('User-Agent', UA_ANDROID).send({ name: 'Events', email, password: 'correct horse battery 9' });
  assert.equal(res.status, 201);
  const userId = res.body.user.id;
  await request.post('/v1/auth/login').set('User-Agent', UA_ANDROID).send({ email, password: 'correct horse battery 9' });
  await request.patch('/v1/settings').set(auth(res.body.token)).send({ theme: 'dark' });
  await request.post('/v1/auth/link/google').set(auth(res.body.token)).send({ credential: googleToken().credential });
  await request.post('/v1/auth/logout').set(auth(res.body.token));

  const events = await ActivityEvent.find({ userId }).sort({ at: 1 }).lean();
  const types = events.map((e) => e.type);
  for (const type of ['signup', 'login', 'settings_changed', 'google_linked', 'logout']) assert.ok(types.includes(type), `${type} in ${types}`);
  const logins = events.filter((e) => e.type === 'login');
  assert.equal(logins.length, 2, 'signup session + explicit login');
  assert.ok(logins.every((e) => e.method === 'email'));
  assert.equal(logins[0].device, 'Chrome on Android');
  const settings = events.find((e) => e.type === 'settings_changed');
  assert.deepEqual(settings.meta.keys, ['theme'], 'only setting names, never values');

  // Nothing identifying beyond what we promised: no IPs, no user agent strings.
  const raw = JSON.stringify(events);
  assert.ok(!raw.includes('127.0.0.1') && !raw.includes('::ffff') && !raw.includes('Mozilla'), raw);

  const user = await User.findById(userId).lean();
  assert.equal(user.loginCount, 2);
  assert.ok(user.lastLoginAt);

  const guest = await request.post('/v1/auth/guest').send({ deviceId: crypto.randomBytes(16).toString('hex') });
  const g = await ActivityEvent.find({ userId: guest.body.user.id }).lean();
  assert.ok(g.some((e) => e.type === 'guest_created'));
  assert.ok(g.some((e) => e.type === 'login' && e.method === 'guest'));
});

test('message_sent + hunt_started/finished are logged as metadata only (no message text)', async () => {
  const user = await signup('Chatter');
  const secretText = `my private note ${crypto.randomUUID()}`;
  const chat = await request.post('/v1/chats').set(auth(user.token)).send({});
  // No worker in this file: the turn stays queued, so read only the response
  // headers (the turn has been accepted by then) and drop the stream.
  const controller = new AbortController();
  const res = await fetch(`${t.base}/v1/chats/${chat.body.id}/messages`, {
    method: 'POST',
    headers: { ...auth(user.token), 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ content: secretText }),
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  controller.abort();
  const rows = await ActivityEvent.find({ userId: user.user.id }).lean();
  const types = rows.map((e) => e.type);
  assert.ok(types.includes('message_sent'), types.join());
  assert.ok(types.includes('hunt_started'), types.join());
  assert.ok(!JSON.stringify(rows).includes(secretText), 'message contents never stored');
  const doc = await User.findById(user.user.id).lean();
  assert.equal(doc.messageCount, 1);
  assert.equal(doc.huntCount, 1);
}, { timeout: 20000 });

// ---------------------------------------------------------------- stats & lists

test('GET /admin/stats: totals, new/active counts, daily series and 12-month table', async () => {
  const res = await request.get('/v1/admin/stats?days=7').set(auth(admin.token));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const s = res.body;
  const total = await User.countDocuments({});
  assert.equal(s.totals.users, total);
  assert.equal(s.totals.users, s.totals.guests + s.totals.google + s.totals.emailOnly);
  assert.ok(s.totals.google >= 3 && s.totals.guests >= 1);
  assert.ok(s.newUsers.today >= 1 && s.newUsers.week >= s.newUsers.today && s.newUsers.month >= s.newUsers.today);
  assert.ok(s.active.last24h >= 1 && s.active.last30d >= s.active.last24h);
  assert.equal(s.daily.length, 7);
  const today = s.daily.at(-1);
  assert.equal(today.date, new Date().toISOString().slice(0, 10));
  assert.ok(today.signups >= 1 && today.logins >= 1);
  assert.equal(s.monthly.length, 12);
  assert.equal(s.monthly.at(-1).month, new Date().toISOString().slice(0, 7));
  assert.equal(s.retentionDays, 365);

  assert.equal((await request.get('/v1/admin/stats?days=90').set(auth(admin.token))).body.daily.length, 90);
  assert.equal((await request.get('/v1/admin/stats?days=5').set(auth(admin.token))).status, 400);
});

test('GET /admin/users: pagination, search and type filter; rows carry counts', async () => {
  const all = await request.get('/v1/admin/users?limit=2').set(auth(admin.token));
  assert.equal(all.status, 200);
  assert.equal(all.body.items.length, 2);
  assert.ok(all.body.total >= 6 && all.body.pages >= 3);
  const row = all.body.items[0];
  for (const key of ['id', 'name', 'email', 'type', 'avatarUrl', 'createdAt', 'lastLoginAt', 'loginCount', 'messageCount', 'huntCount']) assert.ok(key in row, key);
  assert.ok(!('passwordHash' in row) && !('googleSub' in row));

  const search = await request.get('/v1/admin/users?q=chatter').set(auth(admin.token));
  assert.equal(search.body.items.length, 1);
  assert.equal(search.body.items[0].messageCount, 1);
  assert.equal(search.body.items[0].huntCount, 1);

  const guests = await request.get('/v1/admin/users?type=guest&limit=100').set(auth(admin.token));
  assert.ok(guests.body.items.length >= 1 && guests.body.items.every((u) => u.type === 'guest' && u.email === null));
  const google = await request.get('/v1/admin/users?type=google&limit=100').set(auth(admin.token));
  assert.ok(google.body.items.every((u) => u.type === 'google'));
  assert.ok(google.body.items.some((u) => u.avatarUrl === PIC2));
  const emailOnly = await request.get('/v1/admin/users?type=email&q=normal').set(auth(admin.token));
  assert.equal(emailOnly.body.items.length, 1);
  assert.equal(emailOnly.body.items[0].type, 'email');

  // Regex metacharacters are searched literally.
  assert.equal((await request.get('/v1/admin/users?q=.*').set(auth(admin.token))).body.items.length, 0);
  assert.equal((await request.get('/v1/admin/users?type=root').set(auth(admin.token))).status, 400);
});

test('GET /admin/users/:id: profile + timeline; 404 for unknown', async () => {
  const res = await request.get(`/v1/admin/users/${normal.user.id}`).set(auth(admin.token));
  assert.equal(res.status, 200);
  assert.equal(res.body.user.name, 'Normal Person');
  assert.ok(res.body.activity.some((e) => e.type === 'signup'));
  assert.equal((await request.get(`/v1/admin/users/${'b'.repeat(24)}`).set(auth(admin.token))).status, 404);
});

test('GET /admin/activity: paginated, filter by type and date', async () => {
  const res = await request.get('/v1/admin/activity?limit=5').set(auth(admin.token));
  assert.equal(res.status, 200);
  assert.equal(res.body.items.length, 5);
  assert.ok(res.body.items[0].userName);
  const sorted = res.body.items.map((e) => e.at);
  assert.deepEqual(sorted, [...sorted].sort().reverse(), 'newest first');

  const logins = await request.get('/v1/admin/activity?type=login&limit=200').set(auth(admin.token));
  assert.ok(logins.body.items.length >= 3 && logins.body.items.every((e) => e.type === 'login' && e.method));

  const today = new Date().toISOString().slice(0, 10);
  const day = await request.get(`/v1/admin/activity?from=${today}&to=${today}`).set(auth(admin.token));
  assert.ok(day.body.total >= 1);
  const future = await request.get('/v1/admin/activity?from=2099-01-01').set(auth(admin.token));
  assert.equal(future.body.total, 0);
  assert.equal((await request.get('/v1/admin/activity?type=drop_tables').set(auth(admin.token))).status, 400);
});

test('GET /admin/export.csv: users + monthly table, formula-injection safe', async () => {
  await signup('=HYPERLINK("http://x")');
  const res = await request.get('/v1/admin/export.csv').set(auth(admin.token));
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /text\/csv/);
  assert.match(res.headers['content-disposition'], /attachment; filename="b0ss-users-\d{4}-\d{2}-\d{2}\.csv"/);
  const text = res.text;
  assert.ok(text.startsWith('"id","name","email","type","created","last_login","logins","messages","hunts"'));
  assert.ok(text.includes('"month","new_users","of_which_guests"'));
  assert.ok(text.includes(`"'=HYPERLINK(""http://x"")"`), 'leading = is neutralised');
  assert.equal(csvCell('+1'), '"+1"', 'plain signed number stays numeric');
  assert.equal(csvCell(' =1+1'), `"' =1+1"`, 'leading space does not bypass the guard');
});

test('activity events expire: TTL index uses ACTIVITY_RETENTION_DAYS', async () => {
  await ActivityEvent.init(); // index builds are async; wait for them instead of racing
  const indexes = await ActivityEvent.collection.indexes();
  const ttl = indexes.find((i) => i.key?.at === 1 && 'expireAfterSeconds' in i);
  assert.ok(ttl, JSON.stringify(indexes));
  assert.equal(ttl.expireAfterSeconds, 365 * 86400);
});

test('teardown', async () => {
  jwks.close();
  await t.teardown();
});
