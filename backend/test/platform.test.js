/**
 * Platform autopilot against the HackerOne + Bugcrowd mocks:
 * find programs, draft (scope-checked), approval card, submit on Approve only,
 * triage activity -> notification, reply drafts, deny path, no IDOR.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup();
const { request, auth, signup } = t;
const platform = await import('../src/services/platform.js');
const { PlatformSubmission } = await import('../src/db/models/billing.js');

let alice;
let chatId;
let example;

test('link HackerOne + Bugcrowd', async () => {
  alice = await signup('Alice');
  const h1 = await request.post('/v1/armory/platforms/hackerone/connect').set(auth(alice.token)).send({ credentials: { username: 'alice-h1', token: 'valid-token' } });
  assert.equal(h1.status, 200, JSON.stringify(h1.body));
  const bc = await request.post('/v1/armory/platforms/bugcrowd/connect').set(auth(alice.token)).send({ credentials: { token: 'valid-user:valid-secret' } });
  assert.equal(bc.status, 200);
  // Sync runs in the background; wait for programs.
  for (let i = 0; i < 50; i += 1) {
    const found = await platform.findPrograms(alice.user.id, { query: '' });
    if (found.some((p) => p.platform === 'bugcrowd') && found.some((p) => p.handle === 'example')) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'autopilot' });
  chatId = chat.body.id;
});

test('find programs like X', async () => {
  const found = await platform.findPrograms(alice.user.id, { query: 'acme' });
  assert.equal(found[0].handle, 'acme');
  const bounty = await platform.findPrograms(alice.user.id, { query: 'example', bountyOnly: true });
  example = bounty.find((p) => p.handle === 'example');
  assert.ok(example);
  assert.ok(example.inScopeAssets.some((a) => a.identifier === '*.example.com'));
  assert.ok(!example.inScopeAssets.some((a) => a.identifier === 'https://internal.example.com'));
});

test('drafts refuse out-of-scope assets', async () => {
  await assert.rejects(
    platform.draftReport(alice.user.id, chatId, { programId: example.programId, title: 'x', severity: 'high', asset: 'internal.example.com', body: 'steps', impact: 'bad' }),
    /not in scope/,
  );
  await assert.rejects(
    platform.draftReport(alice.user.id, chatId, { programId: example.programId, title: 'x', severity: 'high', asset: 'evil.com', body: 'steps', impact: 'bad' }),
    /not in scope/,
  );
});

test('HackerOne: nothing is sent until Approve; then filed; triage reply notifies', async () => {
  const draft = await platform.draftReport(alice.user.id, chatId, { programId: example.programId, title: 'IDOR on /api/invoices', severity: 'high', asset: 'api.example.com', body: '## Steps\n1. GET /api/invoices/2 as user 1', impact: 'Read any invoice' });
  assert.equal(draft.status, 'draft');
  const { approval } = await platform.requestSubmission(alice.user.id, draft.id, { chatId });
  let doc = await PlatformSubmission.findById(draft.id).lean();
  assert.equal(doc.status, 'awaiting_approval');
  assert.equal(doc.platformReportId, null, 'not sent before approval');

  // Bob cannot approve or read Alice's report.
  const bob = await signup('Bob');
  const steal = await request.post(`/v1/approvals/${approval.id}/approve`).set(auth(bob.token)).send({});
  assert.equal(steal.status, 404);
  const peek = await request.get(`/v1/platform/reports/${draft.id}`).set(auth(bob.token));
  assert.equal(peek.status, 404);

  const ok = await request.post(`/v1/approvals/${approval.id}/approve`).set(auth(alice.token)).send({});
  assert.equal(ok.status, 200);
  doc = await PlatformSubmission.findById(draft.id).lean();
  assert.equal(doc.status, 'submitted', doc.error ?? '');
  assert.match(doc.platformReportId, /^9\d{3}$/);
  assert.equal(doc.platformUrl, `https://hackerone.com/reports/${doc.platformReportId}`);

  // A second approve can't file twice.
  const again = await request.post(`/v1/approvals/${approval.id}/approve`).set(auth(alice.token)).send({});
  assert.equal(again.status, 409);

  // First status read: no comments. Second: triager asks a question -> notification.
  await platform.refreshSubmission(alice.user.id, doc);
  const { newActivities } = await platform.refreshSubmission(alice.user.id, await PlatformSubmission.findById(draft.id).lean());
  assert.equal(newActivities.length, 1);
  assert.equal(newActivities[0].fromProgram, true);
  const notes = await request.get('/v1/notifications').set(auth(alice.token));
  assert.ok(notes.body.items.some((n) => n.type === 'triage_reply'));
  const list = await request.get('/v1/platform/reports').set(auth(alice.token));
  assert.equal(list.body.items[0].platformState, 'needs-more-info');

  // Reply drafts are stored, never "sent" (no hacker API for comments).
  const reply = await platform.saveReplyDraft(alice.user.id, draft.id, { text: 'Here is the exact request…' });
  assert.equal(reply.sendable, false);
  assert.match(reply.note, /no endpoint/);

  // Status lookup by title words (used by chat + voice).
  const found = await platform.findSubmission(alice.user.id, 'invoices idor');
  assert.equal(String(found._id), draft.id);
});

test('edited after approval request -> not sent', async () => {
  const draft = await platform.draftReport(alice.user.id, chatId, { programId: example.programId, title: 'Open redirect', severity: 'low', asset: 'example.com', body: 'steps here', impact: 'phishing' });
  const { approval } = await platform.requestSubmission(alice.user.id, draft.id, { chatId });
  await PlatformSubmission.updateOne({ _id: draft.id }, { $set: { body: 'something else entirely' } });
  await request.post(`/v1/approvals/${approval.id}/approve`).set(auth(alice.token)).send({});
  const doc = await PlatformSubmission.findById(draft.id).lean();
  assert.equal(doc.status, 'failed');
  assert.equal(doc.platformReportId, null);
});

test('deny -> nothing sent', async () => {
  const draft = await platform.draftReport(alice.user.id, chatId, { programId: example.programId, title: 'CSRF on settings', severity: 'medium', asset: 'example.com', body: 'steps here', impact: 'change email' });
  const { approval } = await platform.requestSubmission(alice.user.id, draft.id, { chatId });
  await request.post(`/v1/approvals/${approval.id}/deny`).set(auth(alice.token)).send({ reason: 'not yet' });
  const doc = await PlatformSubmission.findById(draft.id).lean();
  assert.equal(doc.status, 'denied');
  assert.equal(doc.platformReportId, null);
});

test('Bugcrowd: creates a draft on the platform only', async () => {
  const bc = (await platform.findPrograms(alice.user.id, { query: '', platform: 'bugcrowd' }))[0];
  assert.ok(bc);
  const draft = await platform.draftReport(alice.user.id, chatId, { programId: bc.programId, title: 'SSRF in webhook tester', severity: 'high', asset: 'app.bugcrowd.test', body: 'steps here', impact: 'internal access' });
  const { approval } = await platform.requestSubmission(alice.user.id, draft.id, { chatId });
  await request.post(`/v1/approvals/${approval.id}/approve`).set(auth(alice.token)).send({});
  const doc = await PlatformSubmission.findById(draft.id).lean();
  assert.equal(doc.status, 'draft_on_platform', doc.error ?? '');
  assert.match(doc.platformReportId, /^bc-/);
});

test('teardown', async () => {
  await t.teardown();
});
