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
  assert.equal(row.creatorLabel, 'Sub-agent'); // backend fallback, never a dangling "by "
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

test('goals: id must be a safe route segment before pause/delete can act', () => {
  for (const junk of ['../admin', 'a/b', 'a?x=1', 'a#frag', 'a b', '', { id: 1 }, 'x'.repeat(81)]) {
    const row = goalRow({ id: junk, title: 'T' });
    assert.equal(row.id, '', String(junk));
    assert.equal(row.canAct, false, String(junk));
  }
  const ok = goalRow({ id: 'goal_abc-123', title: 'T' });
  assert.equal(ok.id, 'goal_abc-123');
  assert.equal(ok.canAct, true);
});

test('goals: duplicate id is one goal, one card', () => {
  const rows = goalRows([
    { id: 'g1', title: 'First' },
    { id: 'g1', title: 'Dupe' },
    { id: 'g2', title: 'Other' },
    { title: 'No id A' },
    { title: 'No id B' },
  ]);
  assert.deepEqual(rows.map((r) => r.title), ['First', 'Other', 'No id A', 'No id B']);
});

test('goals: mutations need a safe id, never duplicate or resurrect junk', () => {
  const current = [{ id: 'a', title: 'A' }, { id: 'a', title: 'A dupe' }, { id: 'b', title: 'B' }];
  // Path-like next id changes nothing.
  assert.deepEqual(replaceGoal(current, { id: '../admin', title: 'X' }), current);
  // Replace folds dupes of that id into the one updated row.
  const replaced = replaceGoal(current, { id: 'a', title: 'A2' });
  assert.deepEqual(replaced.map((g) => g.title), ['A2', 'B']);
  // Remove needs a safe id too.
  assert.deepEqual(removeGoal(current, '../admin'), current);
  assert.deepEqual(removeGoal(current, 'a').map((g) => g.title), ['B']);
  // Prepend: junk goal changes nothing; existing id does not duplicate.
  assert.deepEqual(prependGoal(current, { title: 'no id' }), current);
  assert.deepEqual(prependGoal(current, null), current);
  const prepended = prependGoal(current, { id: 'b', title: 'B2' });
  assert.deepEqual(prepended.map((g) => g.title), ['B2', 'A', 'A dupe']);
  assert.equal(prependGoal(current, { id: 'c', title: 'C' })[0].title, 'C');
  // List stays capped.
  const many = Array.from({ length: 250 }, (_, i) => ({ id: `g${i}` }));
  assert.ok(prependGoal(many, { id: 'new' }).length <= 200);
});

test('goals: valid backend-length text is not truncated, subagent label falls back', () => {
  const row = goalRow({
    id: 'g1',
    title: 't'.repeat(200),
    reason: 'r'.repeat(1000),
    outcome: 'o'.repeat(2000),
    createdBy: { kind: 'subagent', label: '' },
  });
  assert.equal(row.title.length, 200);
  assert.equal(row.reason.length, 1000);
  assert.equal(row.outcome.length, 2000);
  assert.equal(row.creatorLabel, 'Sub-agent');
  assert.equal(goalRow({ createdBy: { kind: 'subagent', label: { x: 1 } } }).creatorLabel, 'Sub-agent');
});
