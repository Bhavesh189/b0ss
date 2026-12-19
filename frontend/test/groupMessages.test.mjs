// Message grouping (2026-12-19 frontend cycle): belongTogether only
// checked gap < 5 min, so a message timestamped hours BEFORE its
// predecessor (client/server clock skew, merged optimistic + server
// rows) grouped with it — negative gap passed. Day-divider keys were
// `day-<createdAt>`, duplicated when the same timestamp's divider
// appeared twice in an out-of-order list, and messages without
// clientKey/id got undefined keys (React reuses the wrong bubble).
// Extensionless imports also made the module unimportable from node.
import test from 'node:test';
import assert from 'node:assert/strict';
import { groupMessages } from '../src/features/chat/groupMessages.js';

const m = (id, role, createdAt) => ({ id, role, createdAt });
const msgs = (rows) => rows.filter((r) => r.type === 'message');

test('close same-sender messages group; far apart do not', () => {
  const rows = groupMessages([
    m('1', 'user', '2026-12-19T10:00:00'),
    m('2', 'user', '2026-12-19T10:03:00'),
    m('3', 'user', '2026-12-19T11:00:00'),
  ]);
  assert.deepEqual(msgs(rows).map((r) => [r.isFirstInGroup, r.isLastInGroup]), [
    [true, false],
    [false, true],
    [true, true],
  ]);
});

test('a message timestamped hours before its predecessor never groups with it', () => {
  const rows = groupMessages([
    m('1', 'user', '2026-12-19T12:00:00'),
    m('2', 'user', '2026-12-19T09:00:00'),
  ]);
  assert.deepEqual(msgs(rows).map((r) => [r.isFirstInGroup, r.isLastInGroup]), [
    [true, true],
    [true, true],
  ]);
});

test('different sender or different day never groups', () => {
  const rows = groupMessages([
    m('1', 'user', '2026-12-19T23:59:00'),
    m('2', 'assistant', '2026-12-19T23:59:30'),
    m('3', 'assistant', '2026-12-20T00:01:00'),
  ]);
  assert.ok(msgs(rows).every((r) => r.isFirstInGroup && r.isLastInGroup));
  assert.equal(rows.filter((r) => r.type === 'day').length, 2);
});

test('every row key is defined and unique, even with duplicate/missing ids and repeated dividers', () => {
  const rows = groupMessages([
    m('1', 'user', '2026-12-19T10:00:00'),
    m('1', 'user', '2026-12-18T10:00:00'),
    m(undefined, 'user', '2026-12-19T10:00:00'),
    m(undefined, 'user', '2026-12-19T10:01:00'),
  ]);
  const keys = rows.map((r) => r.key);
  assert.ok(keys.every((k) => k !== undefined && k !== null && k !== ''));
  assert.equal(new Set(keys).size, keys.length);
});

test('normal ids keep stable keys (no index suffix)', () => {
  const rows = groupMessages([m('a', 'user', '2026-12-19T10:00:00'), m('b', 'user', '2026-12-19T10:01:00')]);
  assert.deepEqual(msgs(rows).map((r) => r.key), ['a', 'b']);
});

test('junk input renders nothing instead of crashing the list', () => {
  assert.deepEqual(groupMessages(null), []);
  assert.deepEqual(groupMessages(undefined), []);
  assert.deepEqual(groupMessages('nope'), []);
  const rows = groupMessages([null, m('1', 'user', '2026-12-19T10:00:00'), 42]);
  assert.equal(msgs(rows).length, 1);
});

test('junk timestamps do not group and still get a divider row', () => {
  const rows = groupMessages([m('1', 'user', 'junk'), m('2', 'user', 'junk')]);
  assert.ok(msgs(rows).every((r) => r.isFirstInGroup && r.isLastInGroup));
});
