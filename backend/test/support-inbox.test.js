/**
 * Admin support inbox (feedback + reported issues) and the privacy hook on
 * Reset B0SS (activity-log entries are deleted with the rest of the data).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const ADMIN_EMAIL = `inbox-admin-${Date.now()}@example.com`;
process.env.ADMIN_EMAILS = ADMIN_EMAIL;

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signup } = t;
const { ActivityEvent } = await import('../src/services/activity.js');
const { Feedback, Issue } = await import('../src/db/models/ops.js');

let admin;
let normal;
let feedbackId;
let issueId;

test('setup: a user sends feedback and an issue', async () => {
  admin = await t.signupAdmin('Inbox Admin', ADMIN_EMAIL);
  normal = await signup('Riya Reporter');
  const fb = await request.post('/v1/support/feedback').set(auth(normal.token)).send({ message: 'Love the avatar', rating: 4 });
  assert.equal(fb.status, 201);
  feedbackId = fb.body.id;
  await new Promise((r) => setTimeout(r, 15)); // distinct createdAt
  const issue = await request.post('/v1/support/issues').set(auth(normal.token)).send({
    title: 'Search crashes',
    description: 'Ctrl+K blanks the page',
    includeDiagnostics: true,
    diagnostics: { userAgent: 'Chrome', url: 'https://hackwithai.xyz/', appVersion: '1.0.0' },
  });
  assert.equal(issue.status, 201);
  issueId = issue.body.id;
});

test('guard: 401 without a token, 403 for non-admins', async () => {
  assert.equal((await request.get('/v1/admin/inbox')).status, 401);
  assert.equal((await request.get('/v1/admin/inbox').set(auth(normal.token))).status, 403);
  assert.equal((await request.patch(`/v1/admin/inbox/issue/${issueId}`).set(auth(normal.token)).send({ status: 'read' })).status, 403);
});

test('list: newest first, both kinds, user attached, counts', async () => {
  const res = await request.get('/v1/admin/inbox').set(auth(admin.token));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(res.body.items.map((i) => i.id), [issueId, feedbackId]);
  const [issue, fb] = res.body.items;
  assert.equal(issue.type, 'issue');
  assert.equal(issue.status, 'open');
  assert.equal(issue.title, 'Search crashes');
  assert.equal(issue.message, 'Ctrl+K blanks the page');
  assert.equal(issue.rating, null);
  assert.equal(issue.diagnostics.appVersion, '1.0.0');
  assert.deepEqual(issue.user, { id: normal.user.id, name: 'Riya Reporter', email: normal.user.email, avatarUrl: null });
  assert.equal(fb.type, 'feedback');
  assert.equal(fb.title, null);
  assert.equal(fb.message, 'Love the avatar');
  assert.equal(fb.rating, 4);
  assert.equal(fb.diagnostics, null);
  assert.ok(fb.createdAt);
  assert.deepEqual(res.body.counts, { open: 2, read: 0, resolved: 0 });
  assert.equal(res.body.nextCursor, null);
});

test('filter by type, and cursor pagination', async () => {
  const fb = await request.get('/v1/admin/inbox?type=feedback').set(auth(admin.token));
  assert.deepEqual(fb.body.items.map((i) => i.id), [feedbackId]);
  assert.deepEqual(fb.body.counts, { open: 1, read: 0, resolved: 0 });

  const p1 = await request.get('/v1/admin/inbox?limit=1').set(auth(admin.token));
  assert.deepEqual(p1.body.items.map((i) => i.id), [issueId]);
  assert.ok(p1.body.nextCursor);
  const p2 = await request.get(`/v1/admin/inbox?limit=1&cursor=${encodeURIComponent(p1.body.nextCursor)}`).set(auth(admin.token));
  assert.deepEqual(p2.body.items.map((i) => i.id), [feedbackId]);
  assert.equal(p2.body.nextCursor, null);

  assert.equal((await request.get('/v1/admin/inbox?type=email').set(auth(admin.token))).status, 400);
  assert.equal((await request.get('/v1/admin/inbox?cursor=notacursor').set(auth(admin.token))).status, 400);
});

test('status change, filter by status, counts, 404', async () => {
  const res = await request.patch(`/v1/admin/inbox/issue/${issueId}`).set(auth(admin.token)).send({ status: 'resolved' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.id, issueId);
  assert.equal(res.body.status, 'resolved');
  assert.equal(res.body.user.name, 'Riya Reporter');
  assert.ok(res.body.updatedAt >= res.body.createdAt);

  const read = await request.patch(`/v1/admin/inbox/feedback/${feedbackId}`).set(auth(admin.token)).send({ status: 'read' });
  assert.equal(read.body.status, 'read');

  const resolved = await request.get('/v1/admin/inbox?status=resolved').set(auth(admin.token));
  assert.deepEqual(resolved.body.items.map((i) => i.id), [issueId]);
  assert.deepEqual(resolved.body.counts, { open: 0, read: 1, resolved: 1 });
  const open = await request.get('/v1/admin/inbox?status=open').set(auth(admin.token));
  assert.deepEqual(open.body.items, []);

  // Wrong type for the id, unknown id, bad status.
  assert.equal((await request.patch(`/v1/admin/inbox/feedback/${issueId}`).set(auth(admin.token)).send({ status: 'read' })).status, 404);
  assert.equal((await request.patch('/v1/admin/inbox/issue/0123456789abcdef01234567').set(auth(admin.token)).send({ status: 'read' })).status, 404);
  assert.equal((await request.patch(`/v1/admin/inbox/issue/${issueId}`).set(auth(admin.token)).send({ status: 'closed' })).status, 400);
});

test('overview stats carry inboxOpen', async () => {
  await request.post('/v1/support/feedback').set(auth(normal.token)).send({ message: 'One more thing' });
  const stats = await request.get('/v1/admin/stats').set(auth(admin.token));
  assert.equal(stats.status, 200);
  assert.equal(stats.body.inboxOpen, 1);
  assert.ok(stats.body.totals); // the rest is unchanged
});

test('Reset B0SS deletes the user\'s activity log, vault secrets, submissions, learned profile (only theirs)', async () => {
  assert.ok((await ActivityEvent.countDocuments({ userId: normal.user.id })) > 0);
  const { VaultSecret } = await import('../src/db/models/secrets.js');
  const { PlatformSubmission } = await import('../src/db/models/billing.js');
  const { Settings } = await import('../src/db/models/account.js');
  await VaultSecret.create({ userId: normal.user.id, label: 'x', ciphertext: 'c', iv: 'i', tag: 't', keyVersion: 1 });
  await PlatformSubmission.create({ userId: normal.user.id, platform: 'hackerone', title: 'IDOR', body: 'steps' });
  await Settings.updateOne({ userId: normal.user.id }, { $set: { profile: { prefers: 'Hinglish' } } });
  const adminBefore = await ActivityEvent.countDocuments({ userId: admin.user.id });
  assert.ok(adminBefore > 0);
  const res = await request.post('/v1/data/reset').set(auth(normal.token)).send({ confirmation: 'RESET B0SS' });
  assert.equal(res.status, 204);
  assert.equal(await ActivityEvent.countDocuments({ userId: normal.user.id }), 0);
  assert.equal(await ActivityEvent.countDocuments({ userId: admin.user.id }), adminBefore);
  assert.equal(await VaultSecret.countDocuments({ userId: normal.user.id }), 0);
  assert.equal(await PlatformSubmission.countDocuments({ userId: normal.user.id }), 0);
  assert.deepEqual((await Settings.findOne({ userId: normal.user.id }).lean()).profile, {});
  // Support tickets belong to the account, which Reset keeps.
  assert.equal(await Feedback.countDocuments({ userId: normal.user.id }), 2);
  assert.equal(await Issue.countDocuments({ userId: normal.user.id }), 1);
});

test('overview matches the open filter for legacy, null, closed and restore tickets', async () => {
  const { AbuseRequest } = await import('../src/db/models/ops.js');
  const { inboxOpenCount, listInbox } = await import('../src/services/supportInbox.js');
  const userId = admin.user.id;
  const before = await inboxOpenCount();
  const legacy = await Feedback.create({ userId, message: 'Legacy feedback' });
  const issue = await Issue.create({ userId, title: 'Older issue', description: 'Missing status' });
  const closed = await Issue.create({ userId, title: 'Fixed', description: 'Done', status: 'resolved' });
  const restore = await AbuseRequest.create({ userId, reason: 'admin', deviceHash: 'private-device' });
  try {
    await Feedback.collection.updateOne({ _id: legacy._id }, { $unset: { status: 1 } });
    await Issue.collection.updateOne({ _id: issue._id }, { $set: { status: null } });
    const page = await listInbox({ status: 'open' });
    assert.equal(await inboxOpenCount(), before + 3);
    assert.equal(page.counts.open, before + 3);
    assert.equal(page.items.length, before + 3);
    assert.ok(page.items.every((row) => row.status === 'open'));
    assert.ok(page.items.some((row) => row.id === String(restore._id)));
    assert.ok(!JSON.stringify(page.items).includes('private-device'));
    assert.equal((await listInbox({ type: 'abuse' })).counts.open, 1);
  } finally {
    await Promise.all([legacy.deleteOne(), issue.deleteOne(), closed.deleteOne(), restore.deleteOne()]);
  }
});

test('teardown', async () => {
  await t.teardown();
});
