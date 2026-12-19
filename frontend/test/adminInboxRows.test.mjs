import assert from 'node:assert/strict';
import test from 'node:test';
import { appendPage, applyStatus, inboxKey, inboxRow } from '../src/features/admin/inboxState.js';

const empty = { items: [], nextCursor: null, counts: null, loading: true, error: null };
const real = {
  id: '66f1a2b3c4d5e6f7a8b9c0d1',
  type: 'issue',
  status: 'open',
  createdAt: '2026-12-19T10:00:00.000Z',
  updatedAt: '2026-12-19T10:00:00.000Z',
  user: { id: '66f1a2b3c4d5e6f7a8b9c0d9', name: 'Riya', email: 'riya@example.org', avatarUrl: 'https://example.org/a.png' },
  title: 'Export button broken',
  message: 'Clicking export does nothing.',
  rating: null,
  diagnostics: { userAgent: 'Mozilla/5.0', url: '/settings', appVersion: '1.2.3' },
};

test('a real inbox page passes through with exact values', () => {
  const state = appendPage(empty, { items: [real], nextCursor: 'abc', counts: { open: 3, read: 1, resolved: 2 } });
  assert.equal(state.items.length, 1);
  const [row] = state.items;
  assert.equal(row.id, real.id);
  assert.equal(row.type, 'issue');
  assert.equal(row.status, 'open');
  assert.equal(row.title, real.title);
  assert.equal(row.message, real.message);
  assert.equal(row.user.name, 'Riya');
  assert.equal(row.user.email, 'riya@example.org');
  assert.deepEqual(row.diagnostics, [
    { key: 'userAgent', value: 'Mozilla/5.0' },
    { key: 'url', value: '/settings' },
    { key: 'appVersion', value: '1.2.3' },
  ]);
  assert.equal(row.canAct, true);
  assert.equal(inboxKey(row), `issue:${real.id}`);
  assert.equal(state.nextCursor, 'abc');
  assert.deepEqual(state.counts, { open: 3, read: 1, resolved: 2 });
});

test('junk rows never crash, fabricate a type, or reach the PATCH route', () => {
  const state = appendPage(empty, {
    items: [
      null,
      'junk',
      { ...real, id: '../../admin/users', title: { x: 1 }, message: ['hi'], status: 'closed', user: { name: {}, email: 42, avatarUrl: {} } },
      { ...real, id: '66f1a2b3c4d5e6f7a8b9c0d2', type: 'spam' },
      { ...real, id: '66f1a2b3c4d5e6f7a8b9c0d3', type: 'feedback', rating: 99, title: null, diagnostics: null },
      { ...real, id: '66f1a2b3c4d5e6f7a8b9c0d4', type: 'abuse', accountsOnDevice: 'many', reason: 'whatever' },
    ],
    nextCursor: { evil: true },
    counts: { open: {}, read: -5, resolved: '2' },
  });
  // Unknown type is dropped instead of mislabelled Feedback.
  assert.equal(state.items.length, 3);
  const [torn, feedback, abuse] = state.items;
  assert.equal(torn.id, '');
  assert.equal(torn.canAct, false);
  assert.equal(torn.title, null);
  assert.equal(torn.message, '');
  assert.equal(torn.status, 'open'); // legacy/junk status reads as open, never raw
  assert.equal(torn.user.name, '');
  assert.equal(torn.user.email, null);
  assert.equal(torn.user.avatarUrl, null);
  assert.equal(feedback.rating, null);
  assert.equal(abuse.accountsOnDevice, null);
  assert.equal(abuse.reason, null);
  assert.equal(state.nextCursor, null);
  assert.deepEqual(state.counts, { open: 0, read: 0, resolved: 0 });
  const keys = state.items.map(inboxKey);
  assert.equal(new Set(keys).size, keys.length);
});

test('diagnostics are bounded entries, never [object Object]', () => {
  const diagnostics = { nested: { a: 1 }, list: [1], ok: 'yes', n: 7, b: true, nil: null };
  for (let i = 0; i < 30; i += 1) diagnostics[`k${i}`] = 'x'.repeat(5000);
  const row = inboxRow({ ...real, diagnostics });
  assert.ok(row.diagnostics.length <= 10);
  for (const entry of row.diagnostics) {
    assert.equal(typeof entry.key, 'string');
    assert.equal(typeof entry.value, 'string');
    assert.ok(entry.value.length <= 2000);
    assert.notEqual(entry.value, '[object Object]');
  }
  assert.equal(inboxRow({ ...real, diagnostics: 'junk' }).diagnostics, null);
  assert.equal(inboxRow({ ...real, diagnostics: null }).diagnostics, null);
});

test('a junk page or saved row cannot wedge the list', () => {
  assert.deepEqual(appendPage(empty, null).items, []);
  assert.deepEqual(appendPage(empty, { items: 'nope' }).items, []);
  const state = appendPage(empty, { items: [real], nextCursor: null, counts: { open: 1, read: 0, resolved: 0 } });
  assert.equal(applyStatus(state, null), state);
  assert.equal(applyStatus(state, { type: 'issue', id: '../x', status: 'resolved' }), state);
  const saved = applyStatus(state, { ...real, status: 'resolved', message: { x: 1 } });
  assert.equal(saved.items[0].status, 'resolved');
  assert.equal(saved.items[0].message, '');
  assert.deepEqual(saved.counts, { open: 0, read: 0, resolved: 1 });
});

test('duplicate type+id is one row; same id in another collection is its own', () => {
  const state = appendPage(empty, {
    items: [real, { ...real, title: 'dupe' }, { ...real, type: 'feedback' }],
    nextCursor: null,
    counts: null,
  });
  assert.equal(state.items.length, 2);
  assert.equal(state.items[0].title, 'Export button broken');
  assert.equal(state.items[1].type, 'feedback');
});
