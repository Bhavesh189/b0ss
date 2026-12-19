import assert from 'node:assert/strict';
import test from 'node:test';
import { accountErrors, changeErrors, MIN_PASSWORD } from '../src/components/auth/accountFields.js';

const existing = { name: '', email: 'person@example.org', password: 'short' };
const newPassword = 'x'.repeat(MIN_PASSWORD);

test('login allows existing passwords while signup applies the name and length rules', () => {
  assert.deepEqual(accountErrors(existing, { signup: false }), {});
  assert.deepEqual(accountErrors({ ...existing, name: '   ' }, { signup: true }), {
    name: 'settings.nameRequired', password: 'auth.passwordRule',
  });
  assert.deepEqual(accountErrors({ ...existing, name: 'A', password: newPassword }, { signup: true }), {});
});

test('account forms distinguish missing input from a malformed email', () => {
  assert.deepEqual(accountErrors({ email: '   ', password: '' }, { signup: false }), {
    email: 'settings.emailInvalid', password: 'auth.enterPassword',
  });
  assert.deepEqual(accountErrors(existing, { signup: false, emailMismatch: true }), { email: 'settings.emailInvalid' });
});

test('saving a guest profile does not require a name', () => {
  const options = { signup: true, requireName: false };
  assert.deepEqual(accountErrors({ ...existing, password: newPassword }, options), {});
  assert.deepEqual(accountErrors(existing, options), { password: 'auth.passwordRule' });
});

test('changing an existing password requires confirmation and the current password', () => {
  const form = { currentPassword: '', newPassword, confirm: newPassword };
  assert.deepEqual(changeErrors(form, false), {});
  assert.deepEqual(changeErrors(form, true), { currentPassword: 'auth.enterPassword' });
  assert.deepEqual(changeErrors({ ...form, newPassword: 'short' }, false), {
    newPassword: 'auth.passwordRule', confirm: 'settings.passwordMismatch',
  });
  assert.deepEqual(changeErrors({ ...form, currentPassword: 'example' }, true), {});
});
