/**
 * Scheduler + reminders + sub-agent follow-through.
 * The scheduler is driven with a fake clock (schedulerTick({ now })); agent
 * turns run on the real worker against the mock LLM.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup();
const { request, auth, signup, readStream } = t;

async function waitFor(fn, { timeoutMs = 20000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}: ${last?.message ?? last}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

const S = await import('../src/services/scheduler.js');
const { Schedule, Job } = await import('../src/db/models/ops.js');

let token;
let userId;

async function messages(chatId) {
  const res = await request.get(`/v1/chats/${chatId}/messages`).set(auth(token));
  return res.body.items;
}

test('setup', async () => {
  const s = await signup('Scheduler Tester');
  token = s.token;
  userId = s.user.id;
});

test('cron: next run is computed in the schedule timezone', () => {
  // Monday 09:00 IST = 03:30 UTC. From Wed 2026-12-02 12:00 UTC -> Mon 2026-12-07.
  const next = S.nextCronRun('0 9 * * 1', 'Asia/Kolkata', new Date('2026-12-02T12:00:00Z'));
  assert.equal(next.toISOString(), '2026-12-07T03:30:00.000Z');
});

test('POST /schedules sets nextRunAt; validation + min interval', async () => {
  const ok = await request.post('/v1/schedules').set(auth(token)).send({ title: 'Weekly recon', prompt: 'Check new subdomains', cron: '0 9 * * 1' });
  assert.equal(ok.status, 201);
  assert.ok(ok.body.nextRunAt, 'nextRunAt set');
  assert.equal(ok.body.status, 'active');
  const tooOften = await request.post('/v1/schedules').set(auth(token)).send({ title: 'x', prompt: 'x', cron: '* * * * *' });
  assert.equal(tooOften.status, 400);
  const badTz = await request.post('/v1/schedules').set(auth(token)).send({ title: 'x', prompt: 'x', cron: '0 9 * * *', timezone: 'Mars/Base' });
  assert.equal(badTz.status, 400);
  const list = await request.get('/v1/schedules').set(auth(token));
  assert.equal(list.body.items.length, 1);
  // Pause / resume / delete
  const paused = await request.patch(`/v1/schedules/${ok.body.id}`).set(auth(token)).send({ status: 'paused' });
  assert.equal(paused.body.status, 'paused');
  const del = await request.delete(`/v1/schedules/${ok.body.id}`).set(auth(token));
  assert.equal(del.status, 204);
});

test('cap: max active schedules per user', async () => {
  const { config } = await import('../src/config/env.js');
  const saved = config.SCHEDULE_MAX_ACTIVE_PER_USER;
  config.SCHEDULE_MAX_ACTIVE_PER_USER = 2;
  try {
    const u = await signup('Cap Tester');
    for (let i = 0; i < 2; i += 1) {
      const r = await request.post('/v1/schedules').set(auth(u.token)).send({ title: `s${i}`, prompt: 'p', cron: '0 9 * * *' });
      assert.equal(r.status, 201);
    }
    const third = await request.post('/v1/schedules').set(auth(u.token)).send({ title: 's3', prompt: 'p', cron: '0 9 * * *' });
    assert.equal(third.status, 400);
  } finally {
    config.SCHEDULE_MAX_ACTIVE_PER_USER = saved;
  }
});

test('scheduler fires a due cron schedule once, advances nextRunAt, notifies', async () => {
  const t0 = new Date('2026-12-07T03:00:00Z');
  const sch = await S.createCronSchedule(userId, { title: 'Morning check', prompt: 'Look for new assets', cron: '30 9 * * *', timezone: 'Asia/Kolkata' }, t0);
  assert.equal(sch.nextRunAt, '2026-12-07T04:00:00.000Z');

  // Not due yet.
  assert.deepEqual((await S.schedulerTick({ now: new Date('2026-12-07T03:59:00Z') })).filter((r) => r.id === sch.id), []);

  // Due: two workers tick at the same moment -> exactly one fire.
  const now = new Date('2026-12-07T04:00:05Z');
  const [a, b] = await Promise.all([S.schedulerTick({ now, ownerId: 'w1' }), S.schedulerTick({ now, ownerId: 'w2' })]);
  const fired = [...a, ...b].filter((r) => r.id === sch.id && r.fired);
  assert.equal(fired.length, 1, 'fired exactly once');

  const row = await Schedule.findOne({ sid: sch.id }).lean();
  assert.equal(row.nextRunAt.toISOString(), '2026-12-08T04:00:00.000Z');
  assert.equal(row.runCount, 1);
  assert.ok(row.lastRunAt);
  assert.ok(row.chatId, 'hunt created for the schedule');

  // The agent turn ran in that hunt.
  const reply = await waitFor(async () => (await messages(row.chatId)).find((m) => m.role === 'assistant'), { label: 'scheduled reply' });
  assert.match(reply.content, /Scheduled check done/);

  const n = await request.get('/v1/notifications').set(auth(token));
  assert.ok(n.body.items.some((x) => /Scheduled hunt started: Morning check/.test(x.title)));

  // Next day it reuses the same hunt.
  await waitFor(async () => !(await Job.exists({ chatId: row.chatId, status: { $in: ['queued', 'running', 'waiting'] } })), { label: 'turn finished' });
  await S.schedulerTick({ now: new Date('2026-12-08T04:00:01Z') });
  const row2 = await Schedule.findOne({ sid: sch.id }).lean();
  assert.equal(row2.chatId, row.chatId);
  assert.equal(row2.runCount, 2);
  // Let the second run's agent turn finish so it can't touch Mongo after teardown.
  await waitFor(async () => !(await Job.exists({ chatId: row.chatId, status: { $in: ['queued', 'running', 'waiting'] } })), { label: 'second turn finished' });
});

test('no double fire: a re-fire of the same run (crash mid-fire) is a no-op', async () => {
  const t0 = new Date('2026-12-10T00:00:00Z');
  const sch = await S.createCronSchedule(userId, { title: 'Crashy', prompt: 'p', cron: '0 6 * * *', timezone: 'UTC' }, t0);
  const runAt = new Date('2026-12-10T06:00:00Z');
  // Simulate: a worker enqueued this run, then died before advancing nextRunAt.
  const chat = await request.post('/v1/chats').set(auth(token)).send({});
  await Job.create({ userId, kind: 'export', chatId: null, title: 'already fired', dedupeKey: `${sch.id}@${runAt.toISOString()}`, status: 'done' });
  await Schedule.updateOne({ sid: sch.id }, { $set: { chatId: chat.body.id } });
  const res = await S.schedulerTick({ now: new Date('2026-12-10T06:00:10Z') });
  const r = res.find((x) => x.id === sch.id);
  assert.equal(r.fired, false);
  assert.equal(r.skipped, 'duplicate');
  const row = await Schedule.findOne({ sid: sch.id }).lean();
  assert.equal(row.nextRunAt.toISOString(), '2026-12-11T06:00:00.000Z');
});

test('set_reminder tool -> fires once into the hunt -> agent checks task_list + list_past_jobs', async () => {
  const chat = await request.post('/v1/chats').set(auth(token)).send({});
  const chatId = chat.body.id;
  const events = await readStream(`/v1/chats/${chatId}/messages`, token, { body: { content: 'Set a reminder to check the scan results' } });
  const done = events.find((e) => e.type === 'done');
  assert.ok(done, `expected done, got ${events.map((e) => e.type)}`);
  const rem = await Schedule.findOne({ userId, kind: 'reminder', chatId }).lean();
  assert.ok(rem, 'reminder stored');
  assert.equal(rem.status, 'active');
  const dueIn = rem.nextRunAt.getTime() - Date.now();
  assert.ok(dueIn > 9 * 60_000 && dueIn <= 10 * 60_000 + 1000, 'due in ~10 minutes');

  // Fake clock: 11 minutes later.
  // The finished turn's job can take a moment to release the hunt ("busy"):
  // a busy reminder is retried by the scheduler, so tick again like it would.
  let hit;
  for (let i = 0; i < 20 && !hit?.fired; i += 1) {
    if (i) await new Promise((r) => setTimeout(r, 150));
    const res = await S.schedulerTick({ now: new Date(Date.now() + 11 * 60_000 + i * 61_000) });
    hit = res.find((x) => x.id === rem.sid) ?? hit;
  }
  assert.ok(hit?.fired, JSON.stringify(hit));
  const after = await Schedule.findOne({ sid: rem.sid }).lean();
  assert.equal(after.status, 'done');

  const reply = await waitFor(async () => (await messages(chatId)).find((m) => m.role === 'assistant' && /Reminder handled/.test(m.content)), { label: 'reminder reply' });
  assert.ok(reply);
  const wake = (await messages(chatId)).find((m) => m.role === 'user' && /^Reminder you set: Check the scan results/.test(m.content));
  assert.ok(wake, 'wake-up message posted');
  // Fires only once.
  const again = await S.schedulerTick({ now: new Date(Date.now() + 20 * 60_000) });
  assert.equal(again.filter((x) => x.id === rem.sid).length, 0);
});

test('reminder caps + validation', async () => {
  const { config } = await import('../src/config/env.js');
  const chat = await request.post('/v1/chats').set(auth(token)).send({});
  await assert.rejects(S.createReminder(userId, { note: 'x', inMinutes: 0, chatId: chat.body.id }), /at least 1/);
  await assert.rejects(S.createReminder(userId, { note: 'x', at: '2001-01-01T00:00:00Z', chatId: chat.body.id }), /future/);
  await assert.rejects(S.createReminder(userId, { note: 'x', chatId: chat.body.id }), /at \(ISO time\) or inMinutes/);
  const saved = config.REMINDER_MAX_PENDING_PER_USER;
  config.REMINDER_MAX_PENDING_PER_USER = 1;
  try {
    const u = await signup('Reminder Cap');
    const c = await request.post('/v1/chats').set(auth(u.token)).send({});
    await S.createReminder(u.user.id, { note: 'one', inMinutes: 5, chatId: c.body.id });
    await assert.rejects(S.createReminder(u.user.id, { note: 'two', inMinutes: 5, chatId: c.body.id }), /pending/);
    // list + cancel
    const list = await S.listSchedules(u.user.id, { kind: 'reminder' });
    assert.equal(list.length, 1);
    assert.equal(await S.cancelSchedule(u.user.id, list[0].id), true);
    assert.equal((await S.listSchedules(u.user.id, { kind: 'reminder' })).length, 0);
  } finally {
    config.REMINDER_MAX_PENDING_PER_USER = saved;
  }
});

test('nested sub-agents: parent -> child -> grandchild, results bubble up', async () => {
  const chat = await request.post('/v1/chats').set(auth(token)).send({});
  const events = await readStream(`/v1/chats/${chat.body.id}/messages`, token, { body: { content: 'Run a nested delegation recon' } });
  const done = events.find((e) => e.type === 'done');
  assert.ok(done, `expected done, got ${events.map((e) => e.type)}`);
  assert.match(done.data.message.content, /^Final: Child summary\. Grandchild said: Grandchild summary: ports 80 and 443 open\./);
  const jobs = await Job.find({ userId, chatId: chat.body.id, kind: 'subagent' }).lean();
  assert.deepEqual(jobs.map((j) => j.depth).sort(), [1, 2]);
  assert.ok(jobs.every((j) => j.status === 'done'));
});

test('late sub-agent result after the parent finished wakes the agent in the hunt', async () => {
  const chat = await request.post('/v1/chats').set(auth(token)).send({});
  const chatId = chat.body.id;
  // A finished parent turn and a child that completes afterwards.
  const parent = await Job.create({ userId, kind: 'turn', chatId, title: 'done parent', status: 'done', payload: {} });
  const child = await Job.create({ userId, kind: 'subagent', chatId, title: 'Late scan', parentJobId: parent._id, depth: 1, payload: { brief: 'Late scan of the API', chatId } });
  await waitFor(async () => (await Job.findById(child._id).lean()).status === 'done', { label: 'child done' });
  const wake = await waitFor(async () => (await messages(chatId)).find((m) => m.role === 'user' && /Sub-agent "Late scan" finished after your last reply/.test(m.content)), { label: 'follow-up turn' });
  assert.ok(wake);
  await waitFor(async () => (await messages(chatId)).some((m) => m.role === 'assistant'), { label: 'follow-up reply' });
});

test('depth limit still enforced', async () => {
  const { spawnSubagent } = await import('../src/services/agent.js');
  await assert.rejects(spawnSubagent(userId, { chatId: null, parentJobId: null, title: 'too deep', brief: 'x', depth: 3 }), /depth limit/);
});

test('teardown', async () => {
  await t.teardown();
});
