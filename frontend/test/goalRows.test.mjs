/*
  Goals page over a junk payload: GoalsPage.jsx rendered API fields
  straight to React, so a null row threw, an object title/target/
  outcome crashed React, a junk status became a made-up CSS class and
  i18n key, progress rendered "NaN%"/"250%" with an invalid
  aria-valuenow, a junk chatId built a broken route, and a truthy junk
  runAt shadowed the real due date with a blank "Runs". Row builders
  must coerce everything to renderable values with unique keys.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { goalRow, goalRows, replaceGoal, removeGoal, prependGoal } from '../src/features/goals/goalRows.js';

const leavesOk = (v) => {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(leavesOk);
  if (v && typeof v === 'object') return Object.values(v).every(leavesOk);
  return false;
};

test('goals: junk payload shapes render empty, never throw', () => {
  for (const junk of [null, undefined, 42, 'x', {}, { length: 2 }, [null, 7, 's', []]]) {
    const rows = goalRows(junk);
    assert.ok(Array.isArray(rows));
    assert.ok(leavesOk(rows), JSON.stringify(rows));
  }
  assert.deepEqual(goalRows(null), []);
  assert.equal(goalRows([null])[0].status, 'open');
});

test('goals: object fields coerced, status whitelisted, legacy mapped', () => {
  const row = goalRow({
    id: 'g1', title: { evil: 1 }, target: ['x'], reason: { r: 1 },
    nextStep: { n: 1 }, outcome: { o: 1 },
    status: 'done; } body{display:none',
    createdBy: { kind: 'subagent', label: { name: 'x' } },
  });
  assert.equal(row.title, '');
  assert.equal(row.target, '');
  assert.equal(row.reason, '');
  assert.equal(row.nextStep, '');
  assert.equal(row.outcome, '');
  assert.equal(row.status, 'open');
  assert.equal(row.creatorKind, 'subagent');
  assert.equal(row.creatorLabel, '');
  assert.equal(goalRow({ status: 'on-track' }).status, 'open');
  assert.equal(goalRow({ status: 'needs-attention' }).status, 'open');
  assert.equal(goalRow({ status: 'paused' }).status, 'paused');
  // Prototype names must not resolve through the legacy-status map.
  for (const junk of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.equal(goalRow({ status: junk }).status, 'open', junk);
  }
  assert.equal(goalRow({ createdBy: 'junk' }).creatorKind, 'user');
  assert.equal(goalRow({ createdBy: { kind: '__proto__' } }).creatorKind, 'user');
  assert.ok(leavesOk(row));
});

test('goals: progress clamped to a real 0-100 integer', () => {
  assert.equal(goalRow({ progress: 250 }).progress, 100);
  assert.equal(goalRow({ progress: -5 }).progress, 0);
  assert.equal(goalRow({ progress: '40' }).progress, 40);
  assert.equal(goalRow({ progress: 33.6 }).progress, 34);
  for (const junk of [NaN, Infinity, {}, [], 'x', null, true]) {
    assert.equal(goalRow({ progress: junk }).progress, 0, String(junk));
  }
});

test('goals: chatId must be a safe route segment, dates must be real', () => {
  assert.equal(goalRow({ chatId: 'chat_abc-123' }).chatId, 'chat_abc-123');
  for (const junk of ['../admin', 'a/b', 'a?x=1', 'a#frag', { id: 1 }, '', 'a b']) {
    assert.equal(goalRow({ chatId: junk }).chatId, '', String(junk));
  }
  const row = goalRow({ runAt: 'not-a-date', dueDate: '2026-12-25T00:00:00.000Z', lastRunAt: {} });
  assert.equal(row.runAt, null); // junk runAt must not shadow the due date
  assert.equal(row.dueDate, '2026-12-25T00:00:00.000Z');
  assert.equal(row.lastRunAt, null);
  assert.equal(goalRow({ runAt: '5' }).runAt, null);
});

test('goals: real row passes through, keys unique, list capped', () => {
  const rows = goalRows([
    { id: 'g1', title: 'Test staging auth', status: 'in_progress', progress: 40, createdBy: { kind: 'agent', label: 'B0SS' }, chatId: 'chat_1', nextStep: 'Probe login' },
    { id: 'g1', title: 'Dupe id' },
    { title: 'No id' },
  ]);
  assert.equal(rows[0].title, 'Test staging auth');
  assert.equal(rows[0].status, 'in_progress');
  assert.equal(rows[0].creatorKind, 'agent');
  const keys = rows.map((r) => r.key);
  assert.equal(new Set(keys).size, keys.length);
  const many = goalRows(Array.from({ length: 500 }, (_, i) => ({ id: String(i), title: 't' })));
  assert.ok(many.length <= 200);
});

test('goals: list mutations survive junk current/next', () => {
  assert.deepEqual(replaceGoal(null, null), []);
  assert.deepEqual(removeGoal('junk', 'g1'), []);
  assert.equal(prependGoal(null, { id: 'g9' }).length, 1);
  const current = [{ id: 'a', title: 'A' }, null, { id: 'b', title: 'B' }];
  const replaced = replaceGoal(current, { id: 'b', title: 'B2' });
  assert.equal(replaced[2].title, 'B2');
  assert.equal(removeGoal(current, 'a').length, 2);
  assert.equal(prependGoal(current, { id: 'c' })[0].id, 'c');
  // A junk next with no usable id changes nothing.
  assert.equal(replaceGoal(current, { title: 'no id' }).length, 3);
});
