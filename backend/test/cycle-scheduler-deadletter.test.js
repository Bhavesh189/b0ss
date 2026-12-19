/**
 * A schedule whose fire() keeps throwing must not retry every 5 minutes
 * forever. It backs off (5, 10, 20, 40, 60, 60, 60 minutes), then pauses
 * itself on the 8th consecutive failure and tells the user. Resuming it
 * (after the cause is fixed) resets the failure count.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { request, auth, signup } = t;
const S = await import('../src/services/scheduler.js');
const { Schedule } = await import('../src/db/models/ops.js');

let token;
let userId;

test('setup', async () => {
  const s = await signup('Dead Letter Tester');
  token = s.token;
  userId = s.user.id;
});

test('persistent fire failure backs off, then pauses + notifies instead of retrying forever', async () => {
  const t0 = new Date('2026-12-07T03:00:00Z');
  const sch = await S.createCronSchedule(userId, { title: 'Broken cron', prompt: 'p', cron: '30 9 * * *', timezone: 'Asia/Kolkata' }, t0);
  // Corrupt the stored cron (stands in for any persistent fire() error):
  // nextCronRun throws on every attempt.
  const due = new Date('2026-12-07T04:00:00Z');
  await Schedule.updateOne({ sid: sch.id }, { $set: { cron: 'not a cron', nextRunAt: due } });

  const gapsMin = [];
  let now = due;
  let row;
  for (let i = 0; i < 12; i += 1) {
    const results = await S.schedulerTick({ now });
    const mine = results.filter((r) => r.id === sch.id);
    assert.equal(mine.length, 1, `attempt ${i + 1} claimed`);
    assert.equal(mine[0].fired, false);
    row = await Schedule.findOne({ sid: sch.id }).lean();
    if (row.status === 'paused') break;
    assert.equal(row.status, 'active');
    assert.ok(row.nextRunAt, 'retry scheduled');
    gapsMin.push((row.nextRunAt.getTime() - now.getTime()) / 60_000);
    now = row.nextRunAt;
  }
  assert.equal(row.status, 'paused', 'dead-lettered to paused, not retrying forever');
  assert.deepEqual(gapsMin, [5, 10, 20, 40, 60, 60, 60], 'exponential backoff capped at 60m');
  assert.equal(row.fireFailures, 8);
  assert.match(String(row.lastError), /^fire_failed:/);
  assert.equal(row.nextRunAt, null, 'no retry pending while paused');
  assert.equal(row.leaseOwner, null);

  // A later tick does not claim it again.
  const later = await S.schedulerTick({ now: new Date(now.getTime() + 24 * 3600_000) });
  assert.deepEqual(later.filter((r) => r.id === sch.id), []);

  // The user was told why it stopped.
  const n = await request.get('/v1/notifications').set(auth(token));
  assert.ok(n.body.items.some((x) => x.type === 'schedule_paused' && /Broken cron/.test(x.title)), 'pause notification sent');

  // Fix the cause and resume: failure count resets, next run is in future.
  await Schedule.updateOne({ sid: sch.id }, { $set: { cron: '30 9 * * *' } });
  const resumed = await S.updateSchedule(userId, sch.id, { status: 'active' }, new Date('2026-12-08T00:00:00Z'));
  assert.equal(resumed.status, 'active');
  assert.ok(new Date(resumed.nextRunAt) > new Date('2026-12-08T00:00:00Z'));
  row = await Schedule.findOne({ sid: sch.id }).lean();
  assert.equal(row.fireFailures, 0, 'resume resets the failure count');
});

test('updateSchedule caps title/prompt like create does', async () => {
  const sch = await S.createCronSchedule(userId, { title: 'Caps', prompt: 'p', cron: '0 9 * * *' }, new Date('2026-12-07T03:00:00Z'));
  const updated = await S.updateSchedule(userId, sch.id, { title: 'x'.repeat(500), prompt: 'y'.repeat(9000) });
  assert.equal(updated.title.length, 200);
  assert.equal(updated.prompt.length, 4000);
  const row = await Schedule.findOne({ sid: sch.id }).lean();
  assert.equal(row.title.length, 200);
  assert.equal(row.prompt.length, 4000);
});

test('resuming a dead-lettered one-time run re-arms it instead of active-but-never-due', async () => {
  const sch = await S.createCronSchedule(userId, { title: 'One time', prompt: 'p', cron: '0 9 * * *' }, new Date('2026-12-07T03:00:00Z'));
  await Schedule.updateOne({ sid: sch.id }, { $set: { kind: 'reminder', cron: null, status: 'paused', nextRunAt: null, fireFailures: 8, lastError: 'fire_failed: boom' } });
  const now = new Date('2026-12-09T00:00:00Z');
  const resumed = await S.updateSchedule(userId, sch.id, { status: 'active' }, now);
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.nextRunAt, now.toISOString());
  const row = await Schedule.findOne({ sid: sch.id }).lean();
  assert.equal(row.fireFailures, 0);
  assert.equal(row.lastError, null);
});

test('teardown', async () => {
  await t.teardown();
});
