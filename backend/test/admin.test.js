/**
 * Admins: owners (ADMIN_EMAILS) + admins granted from the Admin panel.
 * Only a Google-verified email counts. Normal users can't reach any admin
 * route and can't make themselves admin. The old server On/Off control
 * (control tokens) is gone.
 * ADMIN_EMAILS is set here only for the test; real values live in the host's env.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setup } from './helpers/setup.js';

const ADMIN_EMAIL = `admin-${Date.now()}@example.com`;
process.env.ADMIN_EMAILS = ` ${ADMIN_EMAIL.toUpperCase()} , other@example.com`;
const t = await setup({ startWorker: false });
const { request, auth, signup } = t;
const { User } = await import('../src/db/models/account.js');
const { ActivityEvent } = await import('../src/services/activity.js');

let admin;
let normal;
const linkGoogle = (id, email) => User.updateOne({ _id: id }, { $set: { googleSub: `g-test-${crypto.randomUUID()}`, googleEmail: email.toLowerCase() } });

test('setup users', async () => {
  admin = await t.signupAdmin('Admin', ADMIN_EMAIL);
  normal = await signup('Normal');
});

test('/me reports isAdmin only for a Google-verified owner email (case-insensitive)', async () => {
  assert.equal((await request.get('/v1/me').set(auth(admin.token))).body.isAdmin, true);
  assert.equal((await request.get('/v1/me').set(auth(normal.token))).body.isAdmin, false);
});

test('signing up with the owner address (no Google) is not admin', async () => {
  const copy = await signup('Copycat', 'other@example.com');
  assert.equal((await request.get('/v1/me').set(auth(copy.token))).body.isAdmin, false);
  assert.equal((await request.get('/v1/admin/platform').set(auth(copy.token))).status, 403);
});

test('normal users get 403 on every admin route, signed-out users 401', async () => {
  const routes = [
    ['get', '/v1/admin/platform'],
    ['put', '/v1/admin/platform/mode', { mode: 'production' }],
    ['post', '/v1/admin/platform/admins', { email: 'me@example.com' }],
    ['delete', `/v1/admin/platform/admins/${encodeURIComponent(ADMIN_EMAIL)}`],
    ['get', '/v1/admin/stats'],
    ['get', '/v1/admin/users'],
    ['get', '/v1/admin/usage'],
    ['get', '/v1/admin/inbox'],
    ['post', `/v1/admin/users/${normal.user.id}/grant-tokens`, { amount: 100 }],
  ];
  for (const [method, url, body] of routes) {
    const res = await request[method](url).set(auth(normal.token)).send(body);
    assert.equal(res.status, 403, `${method} ${url}`);
    assert.equal((await request[method](url).send(body)).status, 401, `${method} ${url} signed out`);
  }
});

test('the server On/Off control token route is gone', async () => {
  assert.equal((await request.post('/v1/admin/control-token').set(auth(admin.token))).status, 404);
});

test('owner grants admin; it counts only once that address is Google-verified', async () => {
  const email = `helper-${Date.now()}@gmail.com`;
  const helper = await signup('Helper', email);
  const res = await request.post('/v1/admin/platform/admins').set(auth(admin.token)).send({ email: email.toUpperCase() });
  assert.equal(res.status, 201);
  const row = res.body.admins.find((a) => a.email === email);
  assert.ok(row && !row.owner && row.grantedBy === ADMIN_EMAIL.toLowerCase());
  assert.equal(row.active, false, 'not Google-verified yet');

  // Same address, password account only: still not admin.
  assert.equal((await request.get('/v1/me').set(auth(helper.token))).body.isAdmin, false);
  await linkGoogle(helper.user.id, email);
  assert.equal((await request.get('/v1/me').set(auth(helper.token))).body.isAdmin, true);
  const list = await request.get('/v1/admin/platform').set(auth(helper.token));
  assert.equal(list.status, 200);
  assert.equal(list.body.admins.find((a) => a.email === email).active, true);

  // Granting twice is a no-op (200, still listed once).
  const again = await request.post('/v1/admin/platform/admins').set(auth(admin.token)).send({ email });
  assert.equal(again.status, 200);
  assert.equal(again.body.admins.filter((a) => a.email === email).length, 1);

  // A granted admin can't remove an owner.
  const kick = await request.delete(`/v1/admin/platform/admins/${encodeURIComponent(ADMIN_EMAIL)}`).set(auth(helper.token));
  assert.equal(kick.status, 409);
  assert.equal((await request.get('/v1/me').set(auth(admin.token))).body.isAdmin, true);

  // Owner removes the helper: admin rights gone right away.
  const removed = await request.delete(`/v1/admin/platform/admins/${encodeURIComponent(email)}`).set(auth(admin.token));
  assert.equal(removed.status, 200);
  assert.ok(!removed.body.admins.some((a) => a.email === email));
  assert.equal((await request.get('/v1/me').set(auth(helper.token))).body.isAdmin, false);
  assert.equal((await request.get('/v1/admin/platform').set(auth(helper.token))).status, 403);

  // Both changes are in the activity log, with the email in meta.
  const events = await ActivityEvent.find({ userId: admin.user.id, type: { $in: ['admin_granted', 'admin_revoked'] } }).lean();
  assert.deepEqual(events.map((e) => e.type).sort(), ['admin_granted', 'admin_revoked']);
  assert.ok(events.every((e) => e.meta?.email === email));
});

test('a normal user cannot grant themselves admin', async () => {
  const me = (await request.get('/v1/me').set(auth(normal.token))).body;
  const res = await request.post('/v1/admin/platform/admins').set(auth(normal.token)).send({ email: me.email });
  assert.equal(res.status, 403);
  // Nor via profile edits: changing your email to an owner address doesn't help.
  await request.patch('/v1/me').set(auth(normal.token)).send({ email: 'other@example.com' });
  assert.equal((await request.get('/v1/me').set(auth(normal.token))).body.isAdmin, false);
});

test('bad emails are rejected', async () => {
  const res = await request.post('/v1/admin/platform/admins').set(auth(admin.token)).send({ email: 'not-an-email' });
  assert.equal(res.status, 400);
});

test('guests are never admins', async () => {
  const guest = await request.post('/v1/auth/guest').send({ deviceId: crypto.randomBytes(16).toString('hex') });
  assert.equal(guest.body.user.isAdmin, false);
  assert.equal((await request.get('/v1/admin/platform').set(auth(guest.body.token))).status, 403);
});

test('server health is read-only and admin-only', async () => {
  assert.equal((await request.get('/v1/admin/health').set(auth(normal.token))).status, 403);
  const res = await request.get('/v1/admin/health').set(auth(admin.token));
  assert.equal(res.status, 200);
  assert.equal(res.body.api.ok, true);
  assert.equal(res.body.db, 'up');
  assert.ok(res.body.host.totalBytes > 0);
  assert.ok(Array.isArray(res.body.recentErrors));
  assert.equal(typeof res.body.restarts.last24h, 'number');
  assert.equal(typeof res.body.queue.huntsRunning, 'number');
});

test('admin grants tokens: balance, wallet row and audit event (non-admin 403, signed out 401)', async () => {
  const { WalletTransaction } = await import('../src/db/models/ops.js');
  const target = await signup('Grant Target');
  const before = (await User.findById(target.user.id).lean()).credits ?? 0;

  // Non-admins and signed-out callers can't grant.
  assert.equal((await request.post(`/v1/admin/users/${target.user.id}/grant-tokens`).set(auth(normal.token)).send({ amount: 1000 })).status, 403);
  assert.equal((await request.post(`/v1/admin/users/${target.user.id}/grant-tokens`).send({ amount: 1000 })).status, 401);
  assert.equal((await User.findById(target.user.id).lean()).credits, before);

  const res = await request.post(`/v1/admin/users/${target.user.id}/grant-tokens`).set(auth(admin.token)).send({ amount: 250000 });
  assert.equal(res.status, 200);
  assert.equal(res.body.granted, 250000);
  assert.equal(res.body.credits, before + 250000);
  assert.equal(res.body.user.credits, before + 250000);

  const after = await User.findById(target.user.id).lean();
  assert.equal(after.credits, before + 250000);
  assert.ok(after.rechargedAt, 'rechargedAt is set like the top-up approve path');

  const tx = await WalletTransaction.findOne({ userId: target.user.id, type: 'topup', status: 'succeeded' }).sort({ createdAt: -1 }).lean();
  assert.ok(tx);
  assert.equal(tx.credits, 250000);
  assert.match(tx.description, /Admin grant/);

  const events = await ActivityEvent.find({ userId: admin.user.id, type: 'tokens_granted' }).lean();
  assert.equal(events.length, 1);
  assert.equal(events[0].meta.tokens, 250000);
  assert.equal(events[0].meta.email, String(target.user.email).toLowerCase());
});

test('grant-tokens validates the amount and the target', async () => {
  const target = await signup('Grant Target 2');
  for (const bad of [0, -5, 1.5, '1000', 10_000_001, null]) {
    const res = await request.post(`/v1/admin/users/${target.user.id}/grant-tokens`).set(auth(admin.token)).send({ amount: bad });
    assert.equal(res.status, 400, `amount ${JSON.stringify(bad)}`);
  }
  // Missing amount, unknown user, and a malformed id are rejected too.
  assert.equal((await request.post(`/v1/admin/users/${target.user.id}/grant-tokens`).set(auth(admin.token)).send({})).status, 400);
  assert.equal((await request.post('/v1/admin/users/000000000000000000000000/grant-tokens').set(auth(admin.token)).send({ amount: 100 })).status, 404);
  assert.equal((await request.post('/v1/admin/users/not-an-id/grant-tokens').set(auth(admin.token)).send({ amount: 100 })).status, 400);
  // Nothing was credited by the rejected calls.
  const target2 = await signup('Grant Target 3');
  const before = (await User.findById(target2.user.id).lean()).credits ?? 0;
  for (const bad of [0, 10_000_001]) {
    assert.equal((await request.post(`/v1/admin/users/${target2.user.id}/grant-tokens`).set(auth(admin.token)).send({ amount: bad })).status, 400);
  }
  assert.equal((await User.findById(target2.user.id).lean()).credits, before);
});

test('teardown', async () => {
  await t.teardown();
});
