/**
 * Non-stop cycle — getExport must never hand back a raw stored
 * downloadUrl. job.result is Mixed: a torn/foreign/object URL reached
 * clients as-is, a pending/failed job could still carry a live signed
 * link, an unknown/cancelled status read as "pending" forever (the
 * frontend polled, then claimed still preparing), and a done job with
 * a junk or expired link read as ready with nothing to download.
 * Only the exact signed shape runExport mints for THIS user, with a
 * signature that still verifies, may leave; everything else is a
 * terminal failed. Valid exports exact. Zero confirmed bugs; no hunt.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { signup } = t;
const mongoose = (await import('mongoose')).default;
const integrations = await import('../src/services/integrations.js');
const { Job } = await import('../src/db/models/ops.js');
const { signedUrl } = await import('../src/lib/crypto.js');

test.after(() => t.teardown());

async function seedExport(userId, fields) {
  const _id = new mongoose.Types.ObjectId();
  await Job.collection.insertOne({
    _id, userId: new mongoose.Types.ObjectId(userId), kind: 'export',
    title: 'Data export', payload: {}, status: 'done', result: null,
    createdAt: new Date(), updatedAt: new Date(), ...fields,
  });
  return String(_id);
}

test('getExport: valid signed link exact; junk/foreign/expired is terminal failed', async () => {
  const u = await signup('Export Junk');
  const good = signedUrl(`/exports/${u.user.id}/export-1766000000000.json`, 3600);
  const okId = await seedExport(u.user.id, { result: { downloadUrl: good } });
  assert.deepEqual(await integrations.getExport(u.user.id, okId),
    { exportId: okId, status: 'ready', downloadUrl: good });

  const other = await signup('Export Other');
  const junkUrls = [
    'https://evil.example/exports/x/export-1.json?exp=9999999999&sig=abc',
    signedUrl(`/exports/${other.user.id}/export-1766000000000.json`, 3600), // someone else's
    signedUrl(`/exports/${u.user.id}/export-1766000000000.json`, -60), // expired
    good.replace(/sig=[^&]+/, 'sig=forged'), // bad signature
    `${good}&next=https://evil.example`, // extra param
    { href: good }, 42, null, '', 'x'.repeat(3000),
  ];
  for (const downloadUrl of junkUrls) {
    const exportId = await seedExport(u.user.id, { result: { downloadUrl } });
    assert.deepEqual(await integrations.getExport(u.user.id, exportId),
      { exportId, status: 'failed', downloadUrl: null }, String(downloadUrl).slice(0, 60));
  }
  // result itself torn: string / array / missing.
  for (const result of ['nope', [], 42]) {
    const exportId = await seedExport(u.user.id, { result });
    assert.deepEqual(await integrations.getExport(u.user.id, exportId),
      { exportId, status: 'failed', downloadUrl: null });
  }
});

test('getExport: non-done never carries a link; unknown status is terminal, not pending forever', async () => {
  const u = await signup('Export Status');
  const good = signedUrl(`/exports/${u.user.id}/export-1766000000000.json`, 3600);
  for (const status of ['queued', 'running', 'waiting', 'paused']) {
    const exportId = await seedExport(u.user.id, { status, result: { downloadUrl: good } });
    assert.deepEqual(await integrations.getExport(u.user.id, exportId),
      { exportId, status: 'pending', downloadUrl: null }, status);
  }
  for (const status of ['failed', 'cancelled', 'done-ish', '', null, 42, { x: 1 }]) {
    const exportId = await seedExport(u.user.id, { status, result: { downloadUrl: good } });
    assert.deepEqual(await integrations.getExport(u.user.id, exportId),
      { exportId, status: 'failed', downloadUrl: null }, String(status));
  }
});

test('getExport: junk id / another user is a clean 404, never a CastError 500', async () => {
  const u = await signup('Export Id');
  const v = await signup('Export Id Other');
  const exportId = await seedExport(u.user.id, { status: 'queued' });
  for (const bad of ['../../wallet', 'nope', '', null, undefined, { $gt: '' }, ['x']]) {
    await assert.rejects(integrations.getExport(u.user.id, bad),
      (err) => err?.status === 404, String(bad));
  }
  await assert.rejects(integrations.getExport(v.user.id, exportId),
    (err) => err?.status === 404, 'another user never sees the export');
});
