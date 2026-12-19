/*
  Scheduled hunts over a junk payload: ScheduledHunts.jsx rendered API
  fields straight to React, so a null row threw, an object title or
  cadence crashed React, non-array items threw on .map in render and
  in pause/delete mutations, duplicate/missing ids reused another
  row's busy state, and a junk status was treated as active with a
  "next run" line. Row builders must coerce everything to renderable
  values with unique keys; unknown status reads as paused, never as
  a running schedule.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scheduleRow, scheduleRows, replaceSchedule, removeSchedule } from '../src/features/goals/scheduleRows.js';

const leavesOk = (v) => {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(leavesOk);
  if (v && typeof v === 'object') return Object.values(v).every(leavesOk);
  return false;
};

test('schedules: junk payload shapes render empty, never throw', () => {
  for (const junk of [null, undefined, 42, 'x', {}, { length: 2 }, [null, 7, 's', []]]) {
    const rows = scheduleRows(junk);
    assert.ok(Array.isArray(rows));
    assert.ok(leavesOk(rows), JSON.stringify(rows));
  }
  assert.deepEqual(scheduleRows(null), []);
  assert.equal(scheduleRows([null])[0].status, 'paused');
});

test('schedules: object fields coerced, cadence falls back to cron', () => {
  const row = scheduleRow({
    id: 'sch_1', title: { evil: 1 }, cadenceLabel: ['Daily'], cron: '0 9 * * 1',
    status: 'active',
  });
  assert.equal(row.title, '');
  assert.equal(row.cadence, '0 9 * * 1');
  assert.equal(scheduleRow({ cadenceLabel: 'Every Monday', cron: '0 9 * * 1' }).cadence, 'Every Monday');
  assert.equal(scheduleRow({ cadenceLabel: '', cron: '0 9 * * 1' }).cadence, '0 9 * * 1');
  assert.equal(scheduleRow({ cadenceLabel: { x: 1 }, cron: { y: 2 } }).cadence, '');
  assert.ok(leavesOk(row));
});

test('schedules: status whitelisted, junk never reads as active', () => {
  assert.equal(scheduleRow({ status: 'active' }).status, 'active');
  assert.equal(scheduleRow({ status: 'paused' }).status, 'paused');
  for (const junk of ['done', 'constructor', '__proto__', '', null, 1, {}]) {
    assert.equal(scheduleRow({ status: junk }).status, 'paused', String(junk));
  }
});

test('schedules: nextRunAt only counts as a real ISO timestamp', () => {
  assert.equal(scheduleRow({ nextRunAt: '2026-12-20T09:00:00.000Z' }).nextRunAt, '2026-12-20T09:00:00.000Z');
  for (const junk of ['tomorrow', '2026-13-40T99:99:99Z', 123, {}, true]) {
    assert.equal(scheduleRow({ nextRunAt: junk }).nextRunAt, null, String(junk));
  }
});

test('schedules: unique keys, capped list, usable id only', () => {
  const rows = scheduleRows([{ id: 'a' }, { id: 'a' }, {}, { id: { x: 1 } }]);
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
  assert.equal(rows[3].id, '');
  assert.equal(scheduleRows(Array.from({ length: 500 }, () => ({}))).length, 200);
});

test('schedules: mutations fold back without trusting cached payload', () => {
  assert.deepEqual(replaceSchedule(null, { id: 'a' }), []);
  assert.deepEqual(replaceSchedule('junk', { id: 'a' }), []);
  assert.deepEqual(replaceSchedule([{ id: 'a' }, null], { id: 'a', status: 'paused' }),
    [{ id: 'a', status: 'paused' }, null]);
  // A next row without a usable id changes nothing.
  assert.deepEqual(replaceSchedule([{ id: 'a' }], { status: 'paused' }), [{ id: 'a' }]);
  assert.deepEqual(replaceSchedule([{ id: 'a' }], null), [{ id: 'a' }]);
  assert.deepEqual(removeSchedule([{ id: 'a' }, null, { id: 'b' }], 'a'), [null, { id: 'b' }]);
  assert.deepEqual(removeSchedule(null, 'a'), []);
});
