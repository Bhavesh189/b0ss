/**
 * Non-stop cycle — signed-in user verified at the source. The frontend
 * now coerces every auth answer at its edge, but toUser itself handed
 * stored shapes raw to every client: an object/huge/control-char name,
 * email or language, a truthy-string isGuest hiding a real email, an
 * object passwordHash/googleSub fabricating hasPassword/googleLinked,
 * and a junk avatarKey signing a "[object Object]" URL over a valid
 * Google photo. Worse, the gate behind it coerced too: string credits
 * read as paid, string freeMessagesUsed read as a fresh free message,
 * junk freeMessagesUsed made freeMessagesLeft NaN (JSON null — the
 * frontend's unlimited/admin signal), and an array googleEmail
 * String()-matched an owner address in isAdminUser. Junk must fail
 * closed at the source; valid rows stay exact.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.ADMIN_EMAILS = 'owner@example.com';
process.env.PLATFORM_MODE_DEFAULT = 'production';
process.env.GUEST_MESSAGE_LIMIT = '1';

const { toUser } = await import('../src/services/accounts.js');
const { accessMode, freeMessagesLeft } = await import('../src/services/messageGate.js');
const { isAdminUser } = await import('../src/lib/controlToken.js');
const { isBlocked } = await import('../src/services/abuse.js');

const ID = '0123456789abcdef01234567';
const valid = {
  _id: ID,
  name: 'Bhavesh Sharma',
  email: 'bhavesh@example.com',
  isGuest: false,
  passwordHash: '$argon2id$hash',
  googleSub: 'google-sub-1',
  googleEmail: 'bhavesh@example.com',
  googlePictureUrl: 'https://lh3.googleusercontent.com/a/photo=s96-c',
  avatarKey: null,
  credits: 0,
  freeMessagesUsed: 0,
  blockedAt: null,
  language: 'hi',
};

test('valid user stays exact', () => {
  const u = toUser(valid);
  assert.equal(u.id, ID);
  assert.equal(u.name, 'Bhavesh Sharma');
  assert.equal(u.email, 'bhavesh@example.com');
  assert.equal(u.avatarUrl, valid.googlePictureUrl);
  assert.equal(u.isGuest, false);
  assert.equal(u.hasPassword, true);
  assert.equal(u.googleLinked, true);
  assert.equal(u.freeMessagesLeft, 1);
  assert.equal(u.access, 'free');
  assert.equal(u.needsRecharge, false);
  assert.equal(u.blocked, false);
  assert.equal(u.language, 'hi');
  assert.equal(u.isAdmin, false);
  assert.ok(['test', 'production'].includes(u.platformMode));
});

test('valid guest, paid, blocked and admin shapes stay exact', () => {
  const guest = toUser({ ...valid, name: 'Guest AB12', email: 'abc@guest.b0ss.invalid', isGuest: true, passwordHash: null, googleSub: undefined, googleEmail: undefined, googlePictureUrl: undefined });
  assert.equal(guest.email, null);
  assert.equal(guest.isGuest, true);
  assert.equal(guest.hasPassword, false);
  assert.equal(guest.googleLinked, false);
  assert.equal(guest.avatarUrl, null);

  const paid = toUser({ ...valid, credits: 500, freeMessagesUsed: 1 });
  assert.equal(paid.access, 'paid');
  assert.equal(paid.freeMessagesLeft, 0);
  assert.equal(paid.needsRecharge, false);

  const exhausted = toUser({ ...valid, freeMessagesUsed: 1 });
  assert.equal(exhausted.access, 'blocked');
  assert.equal(exhausted.needsRecharge, true);
  assert.equal(exhausted.blocked, false);

  const blocked = toUser({ ...valid, blockedAt: new Date() });
  assert.equal(blocked.access, 'blocked');
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.needsRecharge, false);

  const admin = toUser({ ...valid, googleEmail: 'owner@example.com', freeMessagesUsed: 99 });
  assert.equal(admin.isAdmin, true);
  assert.equal(admin.access, 'admin');
  assert.equal(admin.freeMessagesLeft, null);

  const avatar = toUser({ ...valid, avatarKey: 'avatar-1730000000000.png' });
  assert.match(avatar.avatarUrl, new RegExp(`/media/avatars/${ID}/avatar-1730000000000\\.png`));
});

test('junk text fields never leave the backend raw', () => {
  for (const junk of [{ x: 1 }, ['Name'], 42, true, null, undefined]) {
    const u = toUser({ ...valid, name: junk, email: junk, language: junk });
    assert.equal(u.name, '', JSON.stringify(junk));
    assert.equal(u.email, null, JSON.stringify(junk));
    assert.equal(u.language, null, JSON.stringify(junk));
  }
  const huge = toUser({
    ...valid,
    name: `  ${'N'.repeat(500)}  `,
    email: `${'e'.repeat(300)}@example.com`,
    language: 'x'.repeat(100),
  });
  assert.equal(huge.name.length, 60);
  assert.equal(huge.email.length, 254);
  assert.equal(huge.language.length, 16);
  const ctrl = toUser({ ...valid, name: 'A\u0000B\u001fC', language: 'h\u0007i' });
  assert.equal(ctrl.name, 'ABC');
  assert.equal(ctrl.language, 'hi');
  // A guest placeholder address is never shown, even if isGuest was torn away.
  assert.equal(toUser({ ...valid, email: 'abc@guest.b0ss.invalid', isGuest: undefined }).email, null);
});

test('junk flags never fabricate guest, password or Google link', () => {
  for (const junk of ['false', 'true', 1, {}, []]) {
    const u = toUser({ ...valid, isGuest: junk });
    assert.equal(u.isGuest, false, JSON.stringify(junk));
    assert.equal(u.email, 'bhavesh@example.com', JSON.stringify(junk));
  }
  // A string hash/sub is the minted shape; non-strings fabricate nothing.
  for (const junk of [1, true, {}, []]) {
    const u = toUser({ ...valid, passwordHash: junk, googleSub: junk });
    assert.equal(u.hasPassword, false, JSON.stringify(junk));
    assert.equal(u.googleLinked, false, JSON.stringify(junk));
  }
  assert.equal(toUser({ ...valid, passwordHash: '' }).hasPassword, false);
  assert.equal(toUser({ ...valid, googleSub: '' }).googleLinked, false);
});

test('junk avatarKey falls back to the Google photo, never signs junk', () => {
  for (const junk of [{}, [], 42, true, '../../etc/passwd', 'a/b.png', 'x'.repeat(600), ' avatar-1.png ']) {
    const u = toUser({ ...valid, avatarKey: junk });
    assert.equal(u.avatarUrl, valid.googlePictureUrl, JSON.stringify(junk));
  }
});

test('gate counters fail closed on junk, never NaN-as-unlimited', () => {
  for (const junk of ['5', true, {}, [], NaN, Infinity]) {
    assert.notEqual(accessMode({ ...valid, credits: junk, freeMessagesUsed: 1 }), 'paid', JSON.stringify(junk));
  }
  for (const junk of ['0', false, {}, [], NaN, null, undefined, -5]) {
    const left = freeMessagesLeft({ ...valid, freeMessagesUsed: junk });
    assert.ok(Number.isFinite(left) && left >= 0 && left <= 1, `${JSON.stringify(junk)} -> ${left}`);
  }
  // Junk used-count is exhausted, not a fresh free message.
  assert.equal(freeMessagesLeft({ ...valid, freeMessagesUsed: {} }), 0);
  assert.equal(accessMode({ ...valid, freeMessagesUsed: '0' }), 'blocked');
  assert.equal(toUser({ ...valid, freeMessagesUsed: {} }).freeMessagesLeft, 0);
});

test('admin check needs real Google strings, guest flag exact', () => {
  assert.equal(isAdminUser({ ...valid, googleEmail: 'owner@example.com' }), true);
  assert.equal(isAdminUser({ ...valid, googleEmail: ['owner@example.com'] }), false);
  assert.equal(isAdminUser({ ...valid, googleEmail: { toString: () => 'owner@example.com' } }), false);
  assert.equal(isAdminUser({ ...valid, googleSub: {}, googleEmail: 'owner@example.com' }), false);
  assert.equal(isAdminUser({ ...valid, googleSub: '', googleEmail: 'owner@example.com' }), false);
  assert.equal(isAdminUser({ ...valid, isGuest: true, googleEmail: 'owner@example.com' }), false);
  // A torn string flag must not strip a real owner of admin.
  assert.equal(isAdminUser({ ...valid, isGuest: 'false', googleEmail: 'owner@example.com' }), true);
});

test('blocked fails closed on torn rows, exact on valid ones', () => {
  assert.equal(isBlocked({ blockedAt: null }), false);
  assert.equal(isBlocked({ blockedAt: undefined }), false);
  assert.equal(isBlocked({}), false);
  assert.equal(isBlocked(null), false);
  assert.equal(isBlocked({ blockedAt: new Date() }), true);
  assert.equal(isBlocked({ blockedAt: '2026-12-19T00:00:00.000Z' }), true);
  // Torn truthy junk stays blocked: an admin block must not evaporate.
  assert.equal(isBlocked({ blockedAt: {} }), true);
  assert.equal(isBlocked({ blockedAt: 'yes' }), true);
  assert.equal(toUser({ ...valid, blockedAt: {} }).blocked, true);
  assert.equal(toUser({ ...valid, blockedAt: {} }).needsRecharge, false);
});
