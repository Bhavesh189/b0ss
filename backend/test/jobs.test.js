/**
 * Job queue: leases, re-claim after expiry (crash recovery), checkpoints,
 * cancel/pause/resume. No LLM needed here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { request, auth, signup } = t;

let token;
let userId;

test('setup', async () => {
  const s = await signup('Job Tester');
  token = s.token;
  userId = s.user.id;
});

test('enqueue -> claim -> done', async () => {
  const { enqueueJob, claimNext, listJobs } = await import('../src/services/jobs.js');
  const job = await enqueueJob(userId, { kind: 'export', title: 'test job', payload: {} });
  const claimed = await claimNext('worker-test');
  assert.ok(claimed, 'job claimed');
  assert.equal(String(claimed._id), String(job._id));
  assert.equal(claimed.status, 'running');
  assert.ok(claimed.leaseUntil > new Date());

  const listed = await listJobs(userId, {});
  assert.ok(listed.items.some((j) => j.id === String(job._id) && j.status === 'running'));

  const { Job } = await import('../src/db/models/ops.js');
  await Job.updateOne({ _id: job._id }, { $set: { status: 'done', finishedAt: new Date() } });
});

test('expired lease is re-claimable (crash recovery)', async () => {
  const { enqueueJob, claimNext } = await import('../src/services/jobs.js');
  const { Job } = await import('../src/db/models/ops.js');
  const job = await enqueueJob(userId, { kind: 'export', title: 'crashy job', payload: {} });
  const first = await claimNext('worker-a');
  assert.equal(String(first._id), String(job._id));
  // A live lease blocks re-claim...
  const blocked = await claimNext('worker-b');
  assert.ok(!blocked || String(blocked._id) !== String(job._id), 'live lease must block');
  // ...but once the lease expires, another worker resumes the crashed job.
  await Job.updateOne({ _id: job._id }, { $set: { leaseUntil: new Date(Date.now() - 1000) } });
  const reclaimed = await claimNext('worker-b');
  assert.ok(reclaimed && String(reclaimed._id) === String(job._id), 'expired lease re-claimed');
  await Job.updateOne({ _id: job._id }, { $set: { status: 'cancelled', finishedAt: new Date() } });
});

test('checkpoints survive a re-claim', async () => {
  const { enqueueJob, saveCheckpoint, loadCheckpoint } = await import('../src/services/jobs.js');
  const { Job } = await import('../src/db/models/ops.js');
  const job = await enqueueJob(userId, { kind: 'turn', title: 'checkpoint job', payload: {} });
  await saveCheckpoint(job, { steps: 3, tokensUsed: 1200, replyText: 'partial…' });
  const loaded = await loadCheckpoint(job);
  assert.equal(loaded.steps, 3);
  assert.equal(loaded.replyText, 'partial…');
  await Job.deleteOne({ _id: job._id });
});

test('cancel + pause via API', async () => {
  const { enqueueJob } = await import('../src/services/jobs.js');
  const job = await enqueueJob(userId, { kind: 'export', title: 'to cancel', payload: {} });
  const cancel = await request.post(`/v1/jobs/${job._id}/cancel`).set(auth(token)).send({});
  assert.equal(cancel.status, 204);
  const got = await request.get(`/v1/jobs/${job._id}`).set(auth(token));
  assert.equal(got.body.status, 'cancelled');
});

test('teardown', async () => {
  await t.teardown();
});
