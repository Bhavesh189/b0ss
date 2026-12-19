/**
 * The two fire() paths that return instead of throwing must be bounded too:
 *  - busy (the hunt is already running): retrying every 60 s forever means
 *    a wedged hunt makes the schedule poll every minute for the life of the
 *    process, then fire arbitrarily late with no notice. It must back off
 *    (1, 2, 4, 8, 16, then 30 min) and pause + notify after ~a day of busy.
 *  - transient gate errors share the fire-failure accounting (covered via
 *    the same helper the dead-letter suite exercises).
 * A busy wait that ends in a successful fire resets the counter.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { request, auth, signup } = t;
const S = await import('../src/services/scheduler.js');
const { Schedule, Job } = await import('../src/db/models/ops.js');
const { User } = await import('../src/db/models/account.js');

let token;
let userId;

test('setup', async () => {
  const s = await signup('Busy Tester');
  token = s.token;
  userId = s.user.id;
  await User.updateOne({ _id: userId }, { $set: { credits: 100000 } });
});

async function busySchedule(title) {
  const chat = await request.post('/v1/chats').set(auth(token)).send({});
  const chatId = chat.body.id;
  const sch = await S.createCronSchedule(userId, { title, prompt: 'p', cron: '30 9 * * *', timezone: 'Asia/Kolkata' }, new Date('2026-12-07T03:00:00Z'));
  const due = new Date('2026-12-07T04:00:00Z');
  await Schedule.updateOne({ sid: sch.id }, { $set: { chatId, nextRunAt: due } });
  // A queued turn that never runs (worker off) keeps the hunt busy.
  const job = await Job.create({ userId, kind: 'turn', chatId, title: 'wedged', status: 'queued', payload: {} });
  return { sch, chatId, due, job };
}

test('busy hunt: backoff grows, then pauses + notifies instead of polling every minute forever', async () => {
  const { sch, due } = await busySchedule('Busy cron');
  const gapsMin = [];
  let now = due;
  let row;
  for (let i = 0; i < 60; i += 1) {
    const results = await S.schedulerTick({ now });
    const mine = results.filter((r) => r.id === sch.id);
    assert.equal(mine.length, 1, `attempt ${i + 1} claimed`);
    assert.equal(mine[0].fired, false);
    assert.equal(mine[0].skipped, 'busy');
    row = await Schedule.findOne({ sid: sch.id }).lean();
    if (row.status === 'paused') break;
    assert.equal(row.status, 'active');
    assert.ok(row.nextRunAt, 'retry scheduled');
    gapsMin.push((row.nextRunAt.getTime() - now.getTime()) / 60_000);
    now = row.nextRunAt;
  }
  assert.equal(row.status, 'paused', 'busy wait is bounded, not forever');
  assert.deepEqual(gapsMin.slice(0, 8), [1, 2, 4, 8, 16, 30, 30, 30], 'busy backoff 1→30 min cap');
  assert.ok(gapsMin.every((g) => g <= 30));
  const waitedMin = gapsMin.reduce((a, b) => a + b, 0);
  assert.ok(waitedMin >= 12 * 60 && waitedMin <= 36 * 60, `paused after ~a day of busy (waited ${waitedMin}m)`);
  assert.equal(row.nextRunAt, null);
  assert.equal(row.leaseOwner, null);
  assert.equal(row.lastError, 'busy_timeout');

  const n = await request.get('/v1/notifications').set(auth(token));
  assert.ok(n.body.items.some((x) => x.type === 'schedule_paused' && /Busy cron/.test(x.title) && /busy/i.test(x.title)), 'pause notification says why');

  // Resume resets the busy counter and re-arms the cron.
  const resumed = await S.updateSchedule(userId, sch.id, { status: 'active' }, new Date('2026-12-09T00:00:00Z'));
  assert.equal(resumed.status, 'active');
  row = await Schedule.findOne({ sid: sch.id }).lean();
  assert.equal(row.busyRetries, 0, 'resume resets busy count');
  assert.equal(row.lastError, null);
});

test('busy then free: fires on the retry and resets the busy counter', async () => {
  const { sch, due, job } = await busySchedule('Busy then free');
  const first = (await S.schedulerTick({ now: due })).find((r) => r.id === sch.id);
  assert.equal(first.skipped, 'busy');
  let row = await Schedule.findOne({ sid: sch.id }).lean();
  assert.equal(row.busyRetries, 1);
  assert.equal((row.nextRunAt.getTime() - due.getTime()) / 60_000, 1, 'first busy retry in 1 min');

  await Job.deleteOne({ _id: job._id }); // hunt frees up
  const second = (await S.schedulerTick({ now: row.nextRunAt })).find((r) => r.id === sch.id);
  assert.equal(second.fired, true, 'fires once the hunt is free');
  row = await Schedule.findOne({ sid: sch.id }).lean();
  assert.equal(row.busyRetries, 0, 'successful fire resets busy count');
  assert.equal(row.fireFailures, 0);
  assert.equal(row.lastError, null);
  assert.ok(row.nextRunAt > due, 'cron advanced');
});

test('teardown', async () => {
  await t.teardown();
});
