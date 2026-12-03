/**
 * Global hunt queue: MAX_CONCURRENT_HUNTS (default 1) hunts run at once on
 * the whole server; the rest wait first come, first served and start by
 * themselves. Sub-agents of the running hunt are never blocked.
 * No LLM: jobs are created directly and run by stub handlers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { signup } = t;

const { claimNext, refreshQueuePositions, runWorkerLoop, cancelJobsForChat } = await import('../src/services/jobs.js');
const { Job } = await import('../src/db/models/ops.js');
const { createChat } = await import('../src/services/chats.js');
const { readEvents } = await import('../src/storage/eventLog.js');
const { stepsFromEvents } = await import('../src/services/huntSteps.js');
const { config } = await import('../src/config/env.js');

const users = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A top-level hunt turn in its own hunt, created `ageMs` ago. */
async function hunt(user, label, ageMs = 0) {
  const chat = await createChat(user.id, { title: label });
  const at = new Date(Date.now() - ageMs);
  return Job.create({ userId: user.id, kind: 'turn', chatId: chat.id, title: label, payload: {}, runAfter: at, queuedAt: at });
}

const done = (job) => Job.updateOne({ _id: job._id }, { $set: { status: 'done', finishedAt: new Date(), leaseOwner: null, leaseUntil: null } });

test.beforeEach(async () => {
  await Job.deleteMany({});
});

test('setup', async () => {
  assert.equal(config.MAX_CONCURRENT_HUNTS, 1, 'default is one hunt at a time');
  for (const name of ['Queue A', 'Queue B', 'Queue C']) users.push((await signup(name)).user);
});

test('one hunt at a time, oldest first, next one starts after the first finishes', async () => {
  const [a, b, c] = users;
  const jb = await hunt(b, 'second', 2000);
  const ja = await hunt(a, 'first', 3000);
  const jc = await hunt(c, 'third', 1000);

  const first = await claimNext('w1');
  assert.equal(String(first._id), String(ja._id), 'the oldest hunt starts first');
  assert.equal(await claimNext('w1'), null, 'no second hunt while one runs');
  assert.equal(await claimNext('w2'), null, 'not from another worker either');

  await done(first);
  const second = await claimNext('w1');
  assert.equal(String(second._id), String(jb._id));
  await done(second);
  const third = await claimNext('w1');
  assert.equal(String(third._id), String(jc._id));
});

test('sub-agents and other jobs of the running hunt are never blocked', async () => {
  const [a, b] = users;
  const parent = await hunt(a, 'parent', 2000);
  await hunt(b, 'waiting hunt', 1000);
  const running = await claimNext('w1');
  assert.equal(String(running._id), String(parent._id));

  const sub = await Job.create({ userId: a.id, kind: 'subagent', chatId: parent.chatId, title: 'recon sub-agent', depth: 1, parentJobId: parent._id, payload: {} });
  const claimed = await claimNext('w1');
  assert.equal(String(claimed._id), String(sub._id), 'sub-agent runs while the hunt queue is full');

  // The parent waits for its sub-agent: it keeps its slot (no deadlock, no jump).
  await Job.updateOne({ _id: parent._id }, { $set: { status: 'waiting', waitingFor: { subagents: [sub._id] }, leaseOwner: null, leaseUntil: null } });
  assert.equal(await claimNext('w1'), null, 'the waiting hunt still holds the slot');

  const exp = await Job.create({ userId: b.id, kind: 'export', title: 'export', payload: {} });
  assert.equal(String((await claimNext('w1'))._id), String(exp._id), 'exports are not queued behind hunts');
});

test('a hunt waiting for the user (approval card) gives its slot back, then returns to the front', async () => {
  const [a, b, c] = users;
  const ja = await hunt(a, 'needs approval', 3000);
  const jb = await hunt(b, 'next', 2000);
  await hunt(c, 'last', 1000);
  await claimNext('w1');
  await Job.updateOne({ _id: ja._id }, { $set: { status: 'waiting', waitingFor: { approvalId: 'apr_1' }, leaseOwner: null, leaseUntil: null } });

  const next = await claimNext('w1');
  assert.equal(String(next._id), String(jb._id), 'an unanswered card never blocks everybody');
  await done(next);

  // The user approves: the hunt is re-queued and keeps its original place.
  await Job.updateOne({ _id: ja._id }, { $set: { status: 'queued', waitingFor: null, runAfter: new Date() } });
  assert.equal(String((await claimNext('w1'))._id), String(ja._id), 'resumed hunt goes before newer ones');
});

test('positions are shown as one step card that counts down; leaving the line removes the hunt', async () => {
  const [a, b, c] = users;
  const ja = await hunt(a, 'running', 3000);
  const jb = await hunt(b, 'two', 2000);
  const jc = await hunt(c, 'three', 1000);
  await claimNext('w1');

  await refreshQueuePositions();
  let events = await readEvents(c.id, jc.chatId, 0);
  let status = events.filter((e) => e.type === 'status');
  assert.equal(status.at(-1).data.label, 'Queued — position 2');
  assert.equal(status.at(-1).data.action, 'queue');
  assert.deepEqual(status.at(-1).data.queue, { position: 2, ahead: 1 });
  const bStatus = (await readEvents(b.id, jb.chatId, 0)).filter((e) => e.type === 'status');
  assert.equal(bStatus.at(-1).data.label, 'Queued — position 1');

  // Nothing changed: no duplicate events.
  assert.equal(await refreshQueuePositions(), 0);

  // B leaves the line: C moves up to position 1.
  await cancelJobsForChat(b.id, jb.chatId);
  await refreshQueuePositions();
  events = await readEvents(c.id, jc.chatId, 0);
  status = events.filter((e) => e.type === 'status');
  assert.equal(status.at(-1).data.label, 'Queued — position 1');
  const steps = stepsFromEvents(events).items;
  assert.equal(steps.length, 1, 'one queue card, not one per position');
  assert.equal(steps[0].text, 'Queued — position 1');
  assert.equal(steps[0].status, 'active');
  assert.deepEqual(steps[0].queue, { position: 1, ahead: 0 });

  // The running hunt finishes: C starts (B was cancelled and never runs).
  await done(ja);
  assert.equal(String((await claimNext('w1'))._id), String(jc._id));
  assert.equal((await Job.findById(jb._id)).status, 'cancelled');
  assert.equal((await Job.findById(jc._id)).queuePosition, null);
});

test('the queue lives in Mongo: a crashed worker\'s hunt is resumed and still holds the line', async () => {
  const [a, b] = users;
  const ja = await hunt(a, 'crashed', 2000);
  const jb = await hunt(b, 'behind', 1000);
  await claimNext('dead-worker');
  // The worker died: its lease expires.
  await Job.updateOne({ _id: ja._id }, { $set: { leaseUntil: new Date(Date.now() - 1000) } });
  const resumed = await claimNext('new-worker');
  assert.equal(String(resumed._id), String(ja._id), 'the crashed hunt resumes first');
  assert.equal(await claimNext('new-worker'), null, 'and the next hunt still waits');
  await done(resumed);
  assert.equal(String((await claimNext('new-worker'))._id), String(jb._id));
});

test('the worker starts the next hunt by itself when the running one finishes', async () => {
  const [a, b] = users;
  const order = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const handlers = {
    turn: async (job) => {
      order.push(`start ${job.title}`);
      if (job.title === 'first') await gate;
      order.push(`end ${job.title}`);
      return { ok: true };
    },
  };
  await hunt(a, 'first', 2000);
  await hunt(b, 'second', 1000);
  const worker = runWorkerLoop(handlers, { pollMs: 50, concurrency: 4 });
  try {
    await sleep(300);
    assert.deepEqual(order, ['start first'], 'second waits while first runs');
    release();
    for (let i = 0; i < 40 && order.length < 4; i += 1) await sleep(50);
    assert.deepEqual(order, ['start first', 'end first', 'start second', 'end second']);
  } finally {
    worker.stop();
  }
});

test('teardown', async () => {
  await t.teardown?.();
});
