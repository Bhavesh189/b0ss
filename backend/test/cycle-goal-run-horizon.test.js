/**
 * A goal run more than a year out must be refused BEFORE anything is
 * written. parseRunAt had no horizon check, so createGoal inserted the
 * goal first and only then did the scheduler refuse the run — the user
 * got a 400 but the goal stayed (retries piled up duplicates), and
 * updateGoal cancelled the existing schedule before the refusal, leaving
 * the goal pointing at a dead schedule. The horizon is the scheduler's
 * own 366-day cap, enforced in parseRunAt so no mutation precedes it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-goal-horizon-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const goals = await import('../src/services/goals.js');
const DAY = 24 * 3600 * 1000;

test('createGoal with runAt over a year out: refused, nothing stored', async () => {
  const runAt = new Date(Date.now() + 400 * DAY).toISOString();
  await assert.rejects(
    goals.createGoal('aaaaaaaaaaaaaaaaaaaaaaaa', { title: 'Far future hunt', runAt }),
    (err) => err.code === 'validation',
  );
  const { items } = await goals.listGoals('aaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal(items.length, 0, 'a refused goal must not be left behind');
});

test('createGoal with huge inMinutes: refused, nothing stored', async () => {
  await assert.rejects(
    goals.createGoal('bbbbbbbbbbbbbbbbbbbbbbbb', { title: 'Far future hunt', inMinutes: 10_000_000 }),
    (err) => err.code === 'validation',
  );
  const { items } = await goals.listGoals('bbbbbbbbbbbbbbbbbbbbbbbb');
  assert.equal(items.length, 0, 'a refused goal must not be left behind');
});

test('parseRunAt horizon: inside a year passes, beyond it is validation', () => {
  const now = new Date('2026-12-19T00:00:00Z');
  const ok = goals.parseRunAt({ runAt: new Date(now.getTime() + 365 * DAY).toISOString() }, now);
  assert.equal(ok.getTime(), now.getTime() + 365 * DAY);
  assert.throws(
    () => goals.parseRunAt({ runAt: new Date(now.getTime() + 367 * DAY).toISOString() }, now),
    (err) => err.code === 'validation',
  );
  assert.throws(
    () => goals.parseRunAt({ inMinutes: 367 * 24 * 60 }, now),
    (err) => err.code === 'validation',
  );
  // Junk stays junk, and a near run still parses.
  assert.throws(() => goals.parseRunAt({ inMinutes: 'abc' }, now), (err) => err.code === 'validation');
  assert.equal(goals.parseRunAt({ inMinutes: 30 }, now).getTime(), now.getTime() + 30 * 60_000);
  assert.equal(goals.parseRunAt({}, now), null);
});
