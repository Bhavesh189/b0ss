/**
 * Admin flag + control tokens for the laptop controller.
 * ADMIN_EMAILS is set here only for the test; real values live in the host's env.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { setup } from './helpers/setup.js';

const ADMIN_EMAIL = `admin-${Date.now()}@example.com`;
process.env.ADMIN_EMAILS = ` ${ADMIN_EMAIL.toUpperCase()} , other@example.com`;
const t = await setup({ startWorker: false });
const { request, auth, signup } = t;

let admin;
let normal;

test('setup users', async () => {
  admin = await t.signupAdmin('Admin', ADMIN_EMAIL);
  normal = await signup('Normal');
});

test('/me reports isAdmin only for ADMIN_EMAILS (case-insensitive)', async () => {
  assert.equal((await request.get('/v1/me').set(auth(admin.token))).body.isAdmin, true);
  assert.equal((await request.get('/v1/me').set(auth(normal.token))).body.isAdmin, false);
});

test('control token: admins only, signed with the derived key, not usable as an access token', async () => {
  assert.equal((await request.post('/v1/admin/control-token')).status, 401);
  assert.equal((await request.post('/v1/admin/control-token').set(auth(normal.token))).status, 403);

  const res = await request.post('/v1/admin/control-token').set(auth(admin.token));
  assert.equal(res.status, 200);
  const { token, expiresAt } = res.body;
  assert.ok(Date.parse(expiresAt) > Date.now());

  const key = crypto.createHmac('sha256', process.env.JWT_SECRET).update('b0ss-control-token-v1').digest();
  const claims = jwt.verify(token, key, { algorithms: ['HS256'], issuer: 'b0ss', audience: 'b0ss-control' });
  assert.equal(claims.email, ADMIN_EMAIL.toLowerCase());
  assert.equal(claims.typ, 'control');
  assert.throws(() => jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] }));

  // A control token must never work against the API itself
  assert.equal((await request.get('/v1/me').set(auth(token))).status, 401);
});

test('guests are never admins', async () => {
  const guest = await request.post('/v1/auth/guest').send({ deviceId: crypto.randomBytes(16).toString('hex') });
  assert.equal(guest.body.user.isAdmin, false);
  assert.equal((await request.post('/v1/admin/control-token').set(auth(guest.body.token))).status, 403);
});

test('teardown', async () => {
  await t.teardown();
});
