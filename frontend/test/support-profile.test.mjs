import test from 'node:test';
import assert from 'node:assert/strict';
import { accessDenied, applyStatus, appendPage } from '../src/features/admin/inboxState.js';
import { PHOTO_LIMIT, photoErrorKey, profileChanges, profileFields } from '../src/features/settings/profileForm.js';

const user = { name: 'Test User', email: 'u@example.org', hasPassword: true };
const form = profileFields(user);

test('photo picker flags empty, non-image and oversize files before uploading', () => {
  assert.equal(photoErrorKey({ size: 0, type: 'image/jpeg' }), 'settings.invalidPhoto');
  assert.equal(photoErrorKey({ size: 123, type: 'text/plain' }), 'settings.invalidPhoto');
  assert.equal(photoErrorKey({ size: PHOTO_LIMIT + 1, type: 'image/jpeg' }), 'settings.photoTooLarge');
  assert.equal(photoErrorKey({ size: PHOTO_LIMIT, type: 'image/webp' }), '');
  assert.equal(photoErrorKey({ size: 400, type: '' }), '');
});

test('profile saves ignore whitespace, email case and unused passwords', () => {
  assert.deepEqual(profileChanges(user, { ...form, name: ' Test User ', email: 'U@example.org', currentPassword: 'unused' }), {});
  assert.deepEqual(profileChanges(user, { ...form, name: '  Riya  ' }), { name: 'Riya' });
});

test('email edits request confirmation and managed emails are excluded', () => {
  const changes = { ...form, email: ' New@example.org ', currentPassword: 'example' };
  assert.deepEqual(profileChanges(user, changes), { email: 'new@example.org', currentPassword: 'example' });
  assert.deepEqual(profileChanges({ ...user, hasPassword: false }, changes), {});
});

// Real backend ids are ObjectId hex; rows reach state coerced.
const a = { type: 'feedback', id: '66f1a2b3c4d5e6f7a8b9c0d1', status: 'open', message: 'hi' };
const b = { type: 'issue', id: '66f1a2b3c4d5e6f7a8b9c0d1', status: 'open', title: 'broken' };
const first = appendPage(
  { items: [], nextCursor: null, counts: null, loading: true, error: null },
  { items: [a, b], nextCursor: 'next', counts: { open: 2, read: 0, resolved: 0 } },
);

test('inbox distinguishes lost access from transient list or status errors', () => {
  for (const error of [{ status: 401 }, { status: 403 }, { code: 'unauthorized' }, { code: 'forbidden' }]) {
    assert.equal(accessDenied(error), true);
  }
  assert.equal(accessDenied({ status: 502 }), false);
  assert.equal(accessDenied({ code: 'network' }), false);
});

test('acknowledged status changes preserve the cursor and other collections', () => {
  const read = { ...b, status: 'read' };
  const result = applyStatus(first, read);
  assert.deepEqual(result.items.map((item) => [item.type, item.status]), [['feedback', 'open'], ['issue', 'read']]);
  assert.deepEqual(result.counts, { open: 1, read: 1, resolved: 0 });
  assert.equal(result.nextCursor, 'next');
  assert.equal(first.counts.open, 2);
  assert.deepEqual(applyStatus(result, read), result);
  assert.deepEqual(applyStatus(result, b).counts, first.counts);
  assert.deepEqual(applyStatus(result, b).items.map((item) => item.status), ['open', 'open']);
});

test('load more does not duplicate rows or discard locally updated tickets', () => {
  const result = applyStatus(first, { ...b, status: 'resolved' });
  const extra = { type: 'feedback', id: '66f1a2b3c4d5e6f7a8b9c0d3', status: 'read', message: 'more' };
  const appended = appendPage(result, { items: [a, extra], nextCursor: null });
  assert.equal(appended.items.length, 3);
  assert.equal(appended.items[1].status, 'resolved');
  assert.equal(appended.counts.resolved, 1);
  assert.equal(appended.nextCursor, null);
  assert.equal(appended.loading, false);
  assert.equal(applyStatus(first, extra), first);
});
