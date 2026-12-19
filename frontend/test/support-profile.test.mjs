import test from 'node:test';
import assert from 'node:assert/strict';
import { applyStatus, appendPage } from '../src/features/admin/inboxState.js';
import { profileChanges, profileFields } from '../src/features/settings/profileForm.js';

const user = { name: 'Test User', email: 'u@example.org', hasPassword: true };
const form = profileFields(user);

test('profile saves ignore whitespace, email case and unused passwords', () => {
  assert.deepEqual(profileChanges(user, { ...form, name: ' Test User ', email: 'U@example.org', currentPassword: 'unused' }), {});
  assert.deepEqual(profileChanges(user, { ...form, name: '  Riya  ' }), { name: 'Riya' });
});

test('email edits request confirmation and managed emails are excluded', () => {
  const changes = { ...form, email: ' New@example.org ', currentPassword: 'example' };
  assert.deepEqual(profileChanges(user, changes), { email: 'new@example.org', currentPassword: 'example' });
  assert.deepEqual(profileChanges({ ...user, hasPassword: false }, changes), {});
});

const a = { type: 'feedback', id: '1', status: 'open' };
const b = { type: 'issue', id: '1', status: 'open' };
const first = { items: [a, b], nextCursor: 'next', counts: { open: 2, read: 0, resolved: 0 } };

test('acknowledged status changes preserve the cursor and other collections', () => {
  const read = { ...b, status: 'read' };
  const result = applyStatus(first, read);
  assert.deepEqual(result.items, [a, read]);
  assert.deepEqual(result.counts, { open: 1, read: 1, resolved: 0 });
  assert.equal(result.nextCursor, 'next');
  assert.equal(first.counts.open, 2);
  assert.deepEqual(applyStatus(result, read), result);
  assert.deepEqual(applyStatus(result, b), first);
});

test('load more does not duplicate rows or discard locally updated tickets', () => {
  const result = applyStatus(first, { ...b, status: 'resolved' });
  const extra = { type: 'feedback', id: '3', status: 'read' };
  const appended = appendPage(result, { items: [a, extra], nextCursor: null });
  assert.equal(appended.items.length, 3);
  assert.equal(appended.items[1].status, 'resolved');
  assert.equal(appended.counts.resolved, 1);
  assert.equal(appended.nextCursor, null);
  assert.equal(appended.loading, false);
  assert.equal(applyStatus(first, extra), first);
});
