// Signed-in user: every auth answer (GET /me, login, signup, guest,
// Google, profile save) landed in AuthContext raw, so an object name or
// email crashed AccountMenu/HomeScreen ("Objects are not valid as a
// React child", name.trim is not a function) on every screen, a truthy
// string isGuest/isAdmin/blocked fabricated guest/admin/blocked UI, and
// a junk id broke the same-account checks. authUser coerces at the edge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { authUser } from '../src/context/authUser.js';

const backend = {
  id: '507f1f77bcf86cd799439011', name: 'Bhavesh Sharma', email: 'b@example.com',
  avatarUrl: 'https://lh3.googleusercontent.com/a/photo=s96-c', isGuest: false,
  hasPassword: true, googleLinked: true, freeMessagesLeft: 1, access: 'free',
  needsRecharge: false, blocked: false, language: 'hi', isAdmin: false,
  platformMode: 'production',
};

test('valid backend, mock and standby shapes exact', () => {
  assert.deepEqual(authUser(backend), backend);
  assert.deepEqual(authUser({ ...backend, freeMessagesLeft: null, access: 'admin', isAdmin: true }),
    { ...backend, freeMessagesLeft: null, access: 'admin', isAdmin: true });
  const mock = { id: 'usr_local', name: '', email: '', avatarUrl: null };
  assert.deepEqual(authUser(mock), mock);
  const standby = { id: 'guest', name: '', email: '', avatarUrl: null, isGuest: true };
  assert.deepEqual(authUser(standby), standby);
  const guest = { ...backend, email: null, isGuest: true, hasPassword: false, language: null };
  assert.deepEqual(authUser(guest), guest);
});

test('no safe id, no user: junk never becomes a signed-in account', () => {
  for (const id of [undefined, null, '', '../admin', 'a/b', 'a b', { id: 1 }, 42, 'x'.repeat(81)]) {
    assert.equal(authUser({ id, name: 'x' }), null, String(id));
  }
  for (const junk of [null, undefined, 'user', 42, [], true]) assert.equal(authUser(junk), null);
});

test('junk fields coerced, fabricated flags dropped', () => {
  const user = authUser({
    id: 'usr_1', name: { x: 1 }, email: ['a@b.c'], avatarUrl: { href: 'x' },
    isGuest: 'false', hasPassword: 'yes', googleLinked: 1, freeMessagesLeft: 'lots',
    access: 'superuser', needsRecharge: 'no', blocked: 'false', language: { code: 'hi' },
    isAdmin: 'true', platformMode: 'staging', rechargedAt: 'not-a-date', extra: 'dropped',
  });
  assert.deepEqual(user, { id: 'usr_1', name: '', email: null, avatarUrl: null, freeMessagesLeft: 0 });
  assert.equal(authUser({ id: 'usr_1', name: 'x'.repeat(200) }).name.length, 60);
  assert.equal(authUser({ id: 'usr_1', email: 'e'.repeat(400) }).email.length, 254);
  assert.equal(authUser({ id: 'usr_1', avatarUrl: 'h'.repeat(3000) }).avatarUrl.length, 2048);
  assert.equal(authUser({ id: 'usr_1', language: 'l'.repeat(40) }).language.length, 16);
  assert.equal(authUser({ id: 'usr_1', freeMessagesLeft: 2.9 }).freeMessagesLeft, 2);
  assert.equal(authUser({ id: 'usr_1', freeMessagesLeft: -3 }).freeMessagesLeft, 0);
  assert.equal(authUser({ id: 'usr_1', rechargedAt: '2026-12-19T10:00:00.000Z' }).rechargedAt,
    '2026-12-19T10:00:00.000Z');
  // hasPassword stays tri-state: absent (mock/standby) must not read as
  // the Google-managed false that locks the email field.
  assert.equal('hasPassword' in authUser({ id: 'usr_1' }), false);
  assert.equal(authUser({ id: 'usr_1', hasPassword: false }).hasPassword, false);
});

test('junk fuzz never throws and never fabricates flags', () => {
  let seed = 42;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const junk = [null, undefined, 0, 1, true, 'true', 'false', {}, [], { x: 1 }, ['a'], NaN, Infinity, -1, ''];
  const pick = () => junk[Math.floor(rand() * junk.length)];
  for (let i = 0; i < 3000; i += 1) {
    const user = authUser({
      id: pick(), name: pick(), email: pick(), avatarUrl: pick(), isGuest: pick(),
      hasPassword: pick(), googleLinked: pick(), freeMessagesLeft: pick(), access: pick(),
      needsRecharge: pick(), blocked: pick(), language: pick(), isAdmin: pick(),
      platformMode: pick(), rechargedAt: pick(),
    });
    if (!user) continue;
    assert.equal(typeof user.name, 'string');
    assert.ok(user.email === null || typeof user.email === 'string');
    for (const flag of ['isGuest', 'hasPassword', 'googleLinked', 'needsRecharge', 'blocked', 'isAdmin']) {
      assert.ok(!(flag in user) || typeof user[flag] === 'boolean', flag);
    }
  }
});

test('AuthContext lands only coerced users', () => {
  const src = readFileSync(new URL('../src/context/AuthContext.jsx', import.meta.url), 'utf8');
  assert.match(src, /authUser\(/);
  assert.doesNotMatch(src, /= await api\.auth\./);
  assert.match(src, /user\?\.isGuest === true/);
  assert.match(src, /user\?\.needsRecharge === true/);
});
