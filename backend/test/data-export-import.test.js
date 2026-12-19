/**
 * Data controls hardening (non-stop cycle, 2026-12-19):
 * - POST /data/export must not enqueue a fresh full-bundle job per click:
 *   while one export is queued/running, repeat requests (even parallel
 *   ones) return that same job. A finished/failed export frees the slot,
 *   and a stuck queued job older than the stale window does not block
 *   exports forever.
 * - Memory import validates the file shape: JSON null / number / string
 *   is a 400, never a 500 or a silent "imported 0"; a non-string source
 *   is never stored raw; blank content is skipped; the embedding matches
 *   the stored (capped) content.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

// Worker off: export jobs stay queued so dedupe is deterministic.
const t = await setup({ startWorker: false });
const { signup } = t;
const integrations = await import('../src/services/integrations.js');
const { Job } = await import('../src/db/models/ops.js');
const { userData } = await import('../src/storage/userData.js');

test.after(async () => {
  await Job.deleteMany({ kind: 'export' }).catch(() => {});
  await t.teardown();
});

test('export: repeat requests while one is in flight return the same job', async () => {
  const u = await signup('Export Dedupe');
  const first = await integrations.requestExport(u.user.id);
  const second = await integrations.requestExport(u.user.id);
  assert.equal(second.exportId, first.exportId, 'sequential repeat reuses the in-flight export');
  assert.equal(second.status, 'pending');
  assert.equal(await Job.countDocuments({ userId: u.user.id, kind: 'export' }), 1);

  // Parallel burst on a fresh account: still exactly one job.
  const v = await signup('Export Burst');
  const burst = await Promise.all(Array.from({ length: 8 }, () => integrations.requestExport(v.user.id)));
  assert.equal(new Set(burst.map((b) => b.exportId)).size, 1, 'parallel repeats share one export');
  assert.equal(await Job.countDocuments({ userId: v.user.id, kind: 'export' }), 1);
});

test('export: a finished or failed export frees the slot for a new one', async () => {
  const u = await signup('Export Refree');
  const first = await integrations.requestExport(u.user.id);
  await Job.updateOne({ _id: first.exportId }, { $set: { status: 'done', finishedAt: new Date() } });
  const second = await integrations.requestExport(u.user.id);
  assert.notEqual(second.exportId, first.exportId);
  await Job.updateOne({ _id: second.exportId }, { $set: { status: 'failed', finishedAt: new Date() } });
  const third = await integrations.requestExport(u.user.id);
  assert.notEqual(third.exportId, second.exportId);
});

test('export: a stuck queued job past the stale window does not block forever', async () => {
  const u = await signup('Export Stale');
  const stuck = await Job.create({ userId: u.user.id, kind: 'export', title: 'Data export', status: 'queued' });
  await Job.collection.updateOne(
    { _id: stuck._id },
    { $set: { createdAt: new Date(Date.now() - 2 * 60 * 60_000) } },
  );
  const fresh = await integrations.requestExport(u.user.id);
  assert.notEqual(fresh.exportId, String(stuck._id), 'stale queued export is not reused');
});

test('import: junk top-level shapes are a validation error, never a crash or silent zero', async () => {
  const u = await signup('Import Shapes');
  for (const body of ['null', '42', '"hello"', 'true', '{"memories":{}}', '{"items":"nope"}']) {
    await assert.rejects(
      integrations.importMemory(u.user.id, Buffer.from(body)),
      (err) => err.status === 400 && err.code === 'validation',
      `shape ${body} must be a 400`,
    );
  }
});

test('import: non-string source is not stored raw, blanks skipped, content capped', async () => {
  const u = await signup('Import Items');
  const long = `alpha ${'beta '.repeat(2000)}`;
  const out = await integrations.importMemory(u.user.id, Buffer.from(JSON.stringify([
    { content: 'likes dark mode', source: { evil: true } },
    { content: '   ' },
    { content: long, source: 'x'.repeat(500) },
    'plain string memory',
    42,
    null,
  ])));
  assert.equal(out.imported, 3);
  const memories = await userData(u.user.id).memories.all();
  assert.equal(memories.length, 3);
  for (const m of memories) {
    assert.equal(typeof m.source, 'string', 'source always a plain string');
    assert.ok(m.source.length <= 40, 'source capped');
    assert.ok(m.content.length <= 2000, 'content capped');
    assert.ok(m.content.trim().length > 0, 'no blank memories');
  }
});
