/**
 * Non-stop cycle — backend admin user/activity rows must read junk-safe
 * at source. Admin Users/Activity coerce before render, but
 * adminUserRow/eventRow passed the stored row raw into /admin/users,
 * /admin/users/:id, /admin/activity and the CSV export: object
 * name/email/type/meta reached clients as stored, a path-like id went
 * into detail/block/grant routes, unbounded text/counts bloated every
 * page, a junk stored date threw in toISOString and 500'd the whole
 * list, junk meta.mode posed as a real mode, and createdDeviceHash —
 * documented "never shown" — was sent to the client unused.
 * Mappers now apply the model/frontend caps and closed sets, the
 * device hash stays server-side; valid rows keep exact shapes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-admin-user-junk-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { adminUserRow, eventRow } = await import('../src/services/activity.js');

const ID = '0123456789abcdef01234567';
const AT = new Date('2026-12-19T10:00:00.000Z');
const validUser = {
  _id: new mongoose.Types.ObjectId(ID),
  name: 'Bhavesh Sharma',
  email: 'bhavesh@example.com',
  googleEmail: 'bhavesh@gmail.com',
  googlePictureUrl: 'https://lh3.googleusercontent.com/a/photo=s96-c',
  isGuest: false,
  googleSub: 'g-123',
  createdAt: AT,
  lastLoginAt: AT,
  lastActiveAt: null,
  loginCount: 12,
  messageCount: 340,
  huntCount: 3,
  credits: 50000,
  blockedAt: null,
  blockedReason: null,
  blockedBy: null,
  createdDeviceHash: 'a'.repeat(64),
};

test('valid admin user row keeps exact shape, device hash never sent', () => {
  assert.deepEqual(adminUserRow(validUser), {
    id: ID,
    name: 'Bhavesh Sharma',
    email: 'bhavesh@example.com',
    googleEmail: 'bhavesh@gmail.com',
    avatarUrl: 'https://lh3.googleusercontent.com/a/photo=s96-c',
    type: 'google',
    createdAt: AT.toISOString(),
    lastLoginAt: AT.toISOString(),
    lastActiveAt: null,
    loginCount: 12,
    messageCount: 340,
    huntCount: 3,
    credits: 50000,
    blocked: false,
    blockedReason: null,
    blockedAt: null,
    blockedBy: null,
  });
  // Guest placeholder email is never shown; email-only type stays.
  const guest = adminUserRow({ ...validUser, isGuest: true, googleSub: undefined });
  assert.equal(guest.type, 'guest');
  assert.equal(guest.email, null);
  assert.equal(adminUserRow({ ...validUser, googleSub: undefined }).type, 'email');
  // A real block keeps its reason/actor; string dates still read.
  const blocked = adminUserRow({
    ...validUser, blockedAt: AT.toISOString(), blockedReason: 'device_abuse', blockedBy: 'auto',
  });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.blockedReason, 'device_abuse');
  assert.equal(blocked.blockedBy, 'auto');
  assert.equal(blocked.blockedAt, AT.toISOString());
});

test('junk user fields coerce inert, junk dates never throw', () => {
  const row = adminUserRow({
    _id: '../../admin/users/x',
    name: { evil: 1 },
    email: ['a@b.c'],
    googleEmail: { evil: 1 },
    googlePictureUrl: 'javascript:alert(1)',
    isGuest: 'false',
    googleSub: { evil: 1 },
    createdAt: new Date('junk'),
    lastLoginAt: 'not-a-date',
    lastActiveAt: { at: 1 },
    loginCount: '12',
    messageCount: Number.NaN,
    huntCount: -5,
    credits: Number.POSITIVE_INFINITY,
    blockedAt: 'whenever',
    blockedReason: 'because-i-said-so',
    blockedBy: { evil: 1 },
    createdDeviceHash: { evil: 1 },
  });
  assert.deepEqual(row, {
    id: '',
    name: '',
    email: null,
    googleEmail: null,
    avatarUrl: null,
    type: 'email', // junk isGuest/googleSub never pose as guest/google
    createdAt: null,
    lastLoginAt: null,
    lastActiveAt: null,
    loginCount: 0,
    messageCount: 0,
    huntCount: 0,
    credits: 0,
    // Enforcement blocks on any truthy blockedAt, so the row must too —
    // but the torn date/reason/actor read null, never fabricated.
    blocked: true,
    blockedReason: null,
    blockedAt: null,
    blockedBy: null,
  });
  for (const junk of [null, undefined, 'x', 42, [], {}]) {
    const out = adminUserRow(junk);
    assert.equal(out.id, '');
    assert.equal(out.blocked, false);
    assert.equal(out.createdAt, null);
    assert.equal('createdDeviceHash' in out, false);
  }
  // Text capped at model/frontend limits, counts bounded.
  const big = adminUserRow({
    ...validUser,
    name: 'n'.repeat(900),
    email: `${'e'.repeat(400)}@example.com`,
    loginCount: 1e15,
    credits: 123.9,
  });
  assert.equal(big.name.length, 60);
  assert.equal(big.email.length, 254);
  assert.equal(big.loginCount, 1_000_000_000);
  assert.equal(big.credits, 123);
});

const validEvent = {
  _id: new mongoose.Types.ObjectId(ID),
  userId: new mongoose.Types.ObjectId('0123456789abcdef01234568'),
  type: 'login',
  method: 'google',
  device: 'Chrome on Android',
  meta: { via: 'chat', chatId: 'chat_1' },
  at: AT,
};

test('valid activity event keeps exact shape', () => {
  const users = new Map([['0123456789abcdef01234568', { name: 'Bhavesh Sharma' }]]);
  assert.deepEqual(eventRow(validEvent, users), {
    id: ID,
    userId: '0123456789abcdef01234568',
    userName: 'Bhavesh Sharma',
    type: 'login',
    method: 'google',
    device: 'Chrome on Android',
    meta: { via: 'chat', chatId: 'chat_1' },
    at: AT.toISOString(),
  });
  // Settings keys / mode / tokens meta survive exactly.
  assert.deepEqual(
    eventRow({ ...validEvent, type: 'settings_changed', method: null, meta: { keys: ['theme', 'language'] } }).meta,
    { keys: ['theme', 'language'] },
  );
  assert.deepEqual(
    eventRow({ ...validEvent, type: 'mode_changed', meta: { mode: 'production' } }).meta,
    { mode: 'production' },
  );
  assert.deepEqual(
    eventRow({ ...validEvent, type: 'tokens_granted', meta: { email: 'a@b.c', tokens: 1000 } }).meta,
    { email: 'a@b.c', tokens: 1000 },
  );
  // No user lookup (detail timeline) reads null name, string date reads.
  assert.equal(eventRow({ ...validEvent, at: AT.toISOString() }).userName, null);
  assert.equal(eventRow({ ...validEvent, at: AT.toISOString() }).at, AT.toISOString());
});

test('junk event fields coerce inert, junk date never 500s the list', () => {
  const row = eventRow({
    _id: '../activity/x',
    userId: { evil: 1 },
    type: { evil: 1 },
    method: 'carrier-pigeon',
    device: ['Chrome'],
    meta: {
      via: { evil: 1 },
      keys: 'theme',
      mode: 'staging-ish',
      email: { evil: 1 },
      tokens: Number.NaN,
      chatId: '../chat',
      outcome: { evil: 1 },
      secret: 'must-not-pass',
    },
    at: 'not-a-date',
  }, new Map([['', { name: { evil: 1 } }]]));
  assert.deepEqual(row, {
    id: '',
    userId: '',
    userName: null,
    type: 'unknown',
    method: null,
    device: null,
    meta: null, // every junk meta field dropped, unknown keys never pass
    at: null,
  });
  for (const junk of [null, undefined, 'x', 42, [], {}]) {
    const out = eventRow(junk);
    assert.equal(out.id, '');
    assert.equal(out.type, 'unknown');
    assert.equal(out.at, null);
  }
  // A newer backend event type still shows as itself (plain token only).
  assert.equal(eventRow({ ...validEvent, type: 'future_event' }).type, 'future_event');
  assert.equal(eventRow({ ...validEvent, type: 'Login!' }).type, 'unknown');
  // Meta lists keep only real strings, capped like the write path.
  assert.deepEqual(
    eventRow({ ...validEvent, meta: { keys: ['theme', { x: 1 }, 42, 'k'.repeat(90), ...Array(30).fill('x')] } }).meta,
    { keys: ['theme', 'k'.repeat(40), ...Array(18).fill('x')] },
  );
  assert.equal(eventRow({ ...validEvent, device: 'd'.repeat(900) }).device.length, 60);
});

test('junk fuzz: mappers never throw and never emit raw objects', () => {
  const junk = [null, undefined, 0, 1, -1, Number.NaN, Number.POSITIVE_INFINITY, '', 'x', '../x', true, false,
    [], [1, { a: 1 }], {}, { a: 1 }, new Date('junk'), AT, '2026-12-19T10:00:00.000Z', 1e15, 'a'.repeat(5000)];
  let seed = 42;
  const pick = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return junk[seed % junk.length]; };
  for (let i = 0; i < 3000; i += 1) {
    const user = adminUserRow({
      _id: pick(), name: pick(), email: pick(), googleEmail: pick(), googlePictureUrl: pick(),
      isGuest: pick(), googleSub: pick(), createdAt: pick(), lastLoginAt: pick(), lastActiveAt: pick(),
      loginCount: pick(), messageCount: pick(), huntCount: pick(), credits: pick(),
      blockedAt: pick(), blockedReason: pick(), blockedBy: pick(), createdDeviceHash: pick(),
    });
    assert.match(user.id, /^[A-Za-z0-9_-]{0,80}$/);
    assert.ok(['guest', 'google', 'email'].includes(user.type));
    assert.equal(typeof user.name, 'string');
    assert.ok(user.name.length <= 60);
    for (const k of ['loginCount', 'messageCount', 'huntCount', 'credits']) {
      assert.ok(Number.isInteger(user[k]) && user[k] >= 0 && user[k] <= 1_000_000_000, k);
    }
    assert.equal('createdDeviceHash' in user, false);
    JSON.stringify(user);

    const event = eventRow({
      _id: pick(), userId: pick(), type: pick(), method: pick(), device: pick(),
      meta: { via: pick(), keys: pick(), mode: pick(), email: pick(), tokens: pick(), chatId: pick(), outcome: pick(), action: pick(), governor: pick(), linked: pick() },
      at: pick(),
    });
    assert.match(event.id, /^[A-Za-z0-9_-]{0,80}$/);
    assert.match(event.type, /^[a-z_]{1,40}$/);
    assert.ok(event.method === null || ['email', 'google', 'guest'].includes(event.method));
    if (event.meta) {
      for (const v of Object.values(event.meta)) {
        assert.ok(typeof v !== 'object' || Array.isArray(v));
        if (Array.isArray(v)) assert.ok(v.every((s) => typeof s === 'string' && s.length <= 40));
      }
      if ('mode' in event.meta) assert.ok(['test', 'production'].includes(event.meta.mode));
    }
    JSON.stringify(event);
  }
});
