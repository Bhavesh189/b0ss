/**
 * Scheduled messages: the user writes a message, picks a time, and at that
 * time it is posted into a hunt as their own message and B0SS replies.
 * The scheduler is driven with a fake clock; the agent turn runs on the real
 * worker against the mock LLM.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup();
const { request, auth, signup } = t;
const S = await import('../src/services/scheduler.js');
const { Schedule, Job } = await import('../src/db/models/ops.js');
const { User } = await import('../src/db/models/account.js');

async function waitFor(fn, { timeoutMs = 20000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

let paid;
test('setup: a recharged user', async () => {
  paid = await signup('Scheduled Sender');
  await User.updateOne({ _id: paid.user.id }, { $set: { credits: 100000 } });
});

test('validation: empty message, past time, someone else\'s hunt', async () => {
  const soon = new Date(Date.now() + 10 * 60_000).toISOString();
  const empty = await request.post('/v1/scheduled-messages').set(auth(paid.token)).send({ content: '   ', at: soon });
  assert.equal(empty.status, 400);
  const past = await request.post('/v1/scheduled-messages').set(auth(paid.token)).send({ content: 'hi', at: new Date(Date.now() - 60_000).toISOString() });
  assert.equal(past.status, 400);
  const other = await signup('Other');
  const chat = await request.post('/v1/chats').set(auth(other.token)).send({});
  const foreign = await request.post('/v1/scheduled-messages').set(auth(paid.token)).send({ content: 'hi', at: soon, chatId: chat.body.id });
  assert.equal(foreign.status, 404);
});

test('a user without balance cannot schedule (free message is for live messages only)', async () => {
  const fresh = await signup('No Balance');
  await User.updateOne({ _id: fresh.user.id }, { $set: { credits: 0 } });
  const r = await request.post('/v1/scheduled-messages').set(auth(fresh.token)).send({ content: 'hello', at: new Date(Date.now() + 10 * 60_000).toISOString() });
  assert.equal(r.status, 402, JSON.stringify(r.body));
});

test('fires once at its time: posted as the user message word for word, B0SS replies, then done', async () => {
  const at = new Date(Date.now() + 5 * 60_000);
  const created = await request.post('/v1/scheduled-messages').set(auth(paid.token)).send({ content: 'Recon example.com for me please', at: at.toISOString(), timezone: 'Asia/Kolkata' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.kind, 'message');
  assert.equal(created.body.nextRunAt, at.toISOString());

  const list = await request.get('/v1/scheduled-messages').set(auth(paid.token));
  assert.equal(list.body.items.length, 1);
  // Kept out of the recurring schedules list
  const sch = await request.get('/v1/schedules').set(auth(paid.token));
  assert.equal(sch.body.items.filter((s) => s.kind === 'message').length, 0);

  // Not yet
  assert.deepEqual((await S.schedulerTick({ now: new Date(at.getTime() - 1000) })).filter((r) => r.id === created.body.id), []);
  const fired = (await S.schedulerTick({ now: new Date(at.getTime() + 1000) })).find((r) => r.id === created.body.id);
  assert.equal(fired?.fired, true);

  const row = await Schedule.findOne({ sid: created.body.id }).lean();
  assert.equal(row.status, 'done');
  assert.ok(row.chatId, 'a hunt was created');
  const msgs = await waitFor(async () => {
    const res = await request.get(`/v1/chats/${row.chatId}/messages`).set(auth(paid.token));
    return res.body.items.some((m) => m.role === 'assistant') ? res.body.items : null;
  }, { label: 'reply' });
  const user = msgs.find((m) => m.role === 'user');
  assert.equal(user.content, 'Recon example.com for me please');
  await waitFor(async () => !(await Job.exists({ chatId: row.chatId, status: { $in: ['queued', 'running', 'waiting'] } })), { label: 'turn finished' });

  // Never fires again
  const again = await S.schedulerTick({ now: new Date(at.getTime() + 10 * 60_000) });
  assert.equal(again.filter((r) => r.id === created.body.id).length, 0);
});

test('goes into the chosen hunt; cancel removes it before it fires', async () => {
  const chat = await request.post('/v1/chats').set(auth(paid.token)).send({});
  const at = new Date(Date.now() + 15 * 60_000).toISOString();
  const a = await request.post('/v1/scheduled-messages').set(auth(paid.token)).send({ content: 'first', at, chatId: chat.body.id });
  assert.equal(a.body.chatId, chat.body.id);
  const del = await request.delete(`/v1/scheduled-messages/${a.body.id}`).set(auth(paid.token));
  assert.equal(del.status, 204);
  const list = await request.get('/v1/scheduled-messages').set(auth(paid.token));
  assert.equal(list.body.items.some((s) => s.id === a.body.id), false);
  const res = await S.schedulerTick({ now: new Date(Date.now() + 20 * 60_000) });
  assert.equal(res.filter((r) => r.id === a.body.id).length, 0);
});

test('teardown', async () => {
  await t.teardown?.();
});
