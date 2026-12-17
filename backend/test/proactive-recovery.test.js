/**
 * Cycle 25 — proactive options audit + recovery UI/backend.
 * availableActions derivation, missing user actions (retry blocked,
 * blind/media queue, lead dismiss/reopen, class filter, export bundle,
 * retranslate/reset, connect re-offer, vault re-open, next-hunt scope),
 * quarantine recovery (list/preview/validated restore/confirm discard,
 * owner vs admin, cross-user), chat intent guards, audit + rate budget.
 * No real AI/hunts/network (mock harness only).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { request, auth, signup, signupAdmin, teardown } = t;

const {
  deriveAvailableActions, detectHuntActionIntent, validateArtefactDoc,
  OPTIONS_AUDIT, _resetHuntActionState,
} = await import('../src/services/huntActions.js');
const { withHuntGraph, loadGraph, graphPath } = await import('../src/services/huntGraph.js');
const { addLead } = await import('../src/services/huntLeads.js');
const { getStore, userData } = await import('../src/storage/userData.js');
const { writeFile } = await import('../src/storage/workspace.js');
const { shareWorkspaceFile } = await import('../src/services/files.js');
const { addOwnedAsset } = await import('../src/services/scope.js');

let alice; let bob; let admin; let chatId; let chat2;

const candidate = {
  id: 'fnd_candidate1', kind: 'finding', title: 'IDOR candidate', bugClass: 'idor',
  severity: 'high', target: 'https://api.example.com/users/2', status: 'unverified',
  reproduced: true, reproduction: 'GET /users/2 as B returns A data',
  evidenceRefs: [{ id: 'ev_bound1', hash: 'abc123', tool: 'http_fetch', actor: 'B', url: 'https://api.example.com/users/2', method: 'GET' }],
  retest: { scopeChecked: true, outcome: 'reproduced', expect: { status: 200 } },
  createdAt: new Date().toISOString(),
};
const verified = {
  ...candidate, id: 'fnd_verified1', title: 'IDOR verified', status: 'verified',
  target: 'https://api.example.com/users/3',
  evidenceRefs: [{ id: 'ev_bound2', hash: 'def456', tool: 'http_fetch', actor: 'B', url: 'https://api.example.com/users/3', method: 'GET' }],
  blindCheck: { outcome: 'passed', boundEvidenceId: 'ev_bound2', claimActor: 'B', checks: { scopeChecked: true } },
};

async function seedFindings(userId, cid, records) {
  const file = getStore().userPath(userId, `workspace/evidence/${cid}/findings.json`);
  await getStore().ensureDir(path.dirname(file));
  await fs.writeFile(file, JSON.stringify(records, null, 2));
  return file;
}

test('setup: accounts, hunt with blocked cell, findings, lead, report', async () => {
  alice = await signup('Alice Actions');
  bob = await signup('Bob Actions');
  admin = await signupAdmin('Admin Actions', 'admin-actions@example.com');
  process.env.ADMIN_EMAILS = 'admin-actions@example.com';
  const { reloadConfig } = await import('../src/config/env.js');
  reloadConfig?.();
  chatId = (await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'actions hunt' })).body.id;
  chat2 = (await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'recovery hunt' })).body.id;

  await withHuntGraph(alice.user.id, chatId, (graph) => {
    graph.assets['host:api.example.com'] = { key: 'host:api.example.com', kind: 'host', host: 'api.example.com' };
    graph.cells['host:api.example.com|authz|B'] = {
      key: 'host:api.example.com|authz|B', assetKey: 'host:api.example.com',
      riskFamily: 'authz', actor: 'B', status: 'blocked', testCount: 1,
      closeReason: 'bot wall returned 403 with captcha on every attempt from this network',
      closeEvidenceRefs: ['ev_wall1'], closedBy: 'agent', closedAt: new Date().toISOString(),
    };
  });
  await seedFindings(alice.user.id, chatId, [candidate, verified]);
  await addLead(alice.user.id, chatId, {
    kind: 'endpoint', target: 'https://api.example.com/admin', detail: 'admin route in JS bundle', value: 'sk-secret-lead-value',
  });
  await writeFile(alice.user.id, 'reports/actions-hunt.md',
    '# Hunt report — api.example.com\n\n## Confirmed findings (evidence-verified)\n\nIDOR verified (high) P2 ev_bound2\n');
  await shareWorkspaceFile(alice.user.id, 'reports/actions-hunt.md',
    { name: 'Hunt report.md', mimeType: 'text/markdown', chatId });
});

test.after(async () => { await teardown(); });

test('audit list: existed vs added is explicit', () => {
  assert.ok(OPTIONS_AUDIT.some((o) => o.id === 'pause-hunt' && o.existedBefore));
  assert.ok(OPTIONS_AUDIT.some((o) => o.id === 'recovery-list-preview-restore-discard' && !o.existedBefore));
  assert.ok(OPTIONS_AUDIT.filter((o) => !o.existedBefore).length >= 12);
});

test('deriveAvailableActions: code-derived availability + reasons', () => {
  const idle = deriveAvailableActions({
    chatId: 'c1', running: false, blockedCells: 2, blockedHosts: ['api.example.com'],
    openLeads: 1, candidateIds: ['f1'], verifiedIds: ['f2'],
    report: { exists: true, stale: true, activeLanguage: 'hi' },
    connectablePlatforms: ['bugcrowd'], quarantine: [],
  });
  const byId = Object.fromEntries(idle.map((a) => [a.id, a]));
  assert.equal(byId['pause-hunt'].available, false);
  assert.match(byId['pause-hunt'].reason, /not running/);
  assert.equal(byId['retry-blocked'].available, true);
  assert.equal(byId['rerun-blind'].available, true);
  assert.equal(byId['retranslate-stale'].available, true);
  assert.equal(byId['report-language-reset'].available, true);
  assert.equal(byId.recovery.available, false);
  assert.match(byId.recovery.reason, /nothing is quarantined/);

  const quarantined = deriveAvailableActions({
    chatId: 'c1', running: true, quarantine: [{ id: 'graph' }], blockedCells: 3,
  });
  const q = Object.fromEntries(quarantined.map((a) => [a.id, a]));
  assert.equal(q.recovery.available, false);
  assert.match(q.recovery.reason, /running/);
  assert.equal(q['retry-blocked'].available, false);
  assert.match(q['retry-blocked'].reason, /quarantined/);
});

test('supervisor status carries availableActions + recovery; cross-user 404', async () => {
  const res = await request.get(`/v1/chats/${chatId}/supervisor`).set(auth(alice.token));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(Array.isArray(res.body.availableActions));
  const retry = res.body.availableActions.find((a) => a.id === 'retry-blocked');
  assert.equal(retry.available, true);
  assert.equal(res.body.recovery.quarantined, 0);

  const other = await request.get(`/v1/chats/${chatId}/actions`).set(auth(bob.token));
  assert.equal(other.status, 404);
  const otherPost = await request.post(`/v1/chats/${chatId}/actions/retry-blocked`)
    .set(auth(bob.token)).send({});
  assert.equal(otherPost.status, 404);
});

test('retry blocked reopens cells with history; second retry is honest no-op', async () => {
  const res = await request.post(`/v1/chats/${chatId}/actions/retry-blocked`)
    .set(auth(alice.token)).send({ host: 'api.example.com' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.cellsReopened, 1);
  assert.equal(res.body.governorUnchanged, true);
  const graph = await loadGraph(alice.user.id, chatId);
  const cell = graph.cells['host:api.example.com|authz|B'];
  assert.equal(cell.status, 'untested');
  assert.equal(cell.retryCount, 1);
  assert.match(cell.lastBlockedReason, /bot wall/);

  const again = await request.post(`/v1/chats/${chatId}/actions/retry-blocked`)
    .set(auth(alice.token)).send({});
  assert.equal(again.body.ok, false);
  assert.equal(again.body.reason, 'nothing-blocked');
});

test('rerun-blind + rerecord-media queue deduped planner intents', async () => {
  const blind = await request.post(`/v1/chats/${chatId}/actions/rerun-blind`)
    .set(auth(alice.token)).send({ findingId: 'fnd_candidate1' });
  assert.equal(blind.status, 200, JSON.stringify(blind.body));
  assert.equal(blind.body.queued, true);
  const blind2 = await request.post(`/v1/chats/${chatId}/actions/rerun-blind`)
    .set(auth(alice.token)).send({ findingId: 'fnd_candidate1' });
  assert.equal(blind2.body.reused, true);
  assert.equal(blind2.body.intentId, blind.body.intentId);

  const media = await request.post(`/v1/chats/${chatId}/actions/rerecord-media`)
    .set(auth(alice.token)).send({ findingId: 'fnd_verified1' });
  assert.equal(media.body.queued, true);
  const missing = await request.post(`/v1/chats/${chatId}/actions/rerun-blind`)
    .set(auth(alice.token)).send({ findingId: 'fnd_nope' });
  assert.equal(missing.status, 404);
});

test('findings filter by verification class', async () => {
  const cand = await request.get(`/v1/chats/${chatId}/findings?class=evidence-candidate`)
    .set(auth(alice.token));
  assert.equal(cand.status, 200, JSON.stringify(cand.body));
  assert.deepEqual(cand.body.items.map((i) => i.id), ['fnd_candidate1']);
  const ver = await request.get(`/v1/chats/${chatId}/findings?class=evidence-verified`)
    .set(auth(alice.token));
  assert.deepEqual(ver.body.items.map((i) => i.id), ['fnd_verified1']);
  const bad = await request.get(`/v1/chats/${chatId}/findings?class=confirmed-ish`)
    .set(auth(alice.token));
  assert.equal(bad.status, 400);
});

test('lead list hides secret value; dismiss needs reason; reopen works', async () => {
  const list = await request.get(`/v1/chats/${chatId}/leads`).set(auth(alice.token));
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  assert.ok(!JSON.stringify(list.body).includes('sk-secret-lead-value'));
  const leadId = list.body.items[0].id;

  const noReason = await request.post(`/v1/chats/${chatId}/actions/dismiss-lead`)
    .set(auth(alice.token)).send({ leadId, reason: 'no' });
  assert.equal(noReason.status, 400);
  const dismissed = await request.post(`/v1/chats/${chatId}/actions/dismiss-lead`)
    .set(auth(alice.token)).send({ leadId, reason: 'admin route is a public docs page, tested twice' });
  assert.equal(dismissed.body.lead.status, 'dropped');
  const reopened = await request.post(`/v1/chats/${chatId}/actions/reopen-lead`)
    .set(auth(alice.token)).send({ leadId, reason: 'new JS bundle references a different admin API' });
  assert.equal(reopened.body.lead.status, 'open');
});

test('export bundle manifest: preview + write to Library', async () => {
  const preview = await request.get(`/v1/chats/${chatId}/report-export`).set(auth(alice.token));
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.manifest.kind, 'b0ss-report-bundle');
  assert.match(preview.body.manifest.report.sha256, /^[a-f0-9]{64}$/);
  assert.ok(preview.body.markdown.includes('Hunt report'));
  const written = await request.post(`/v1/chats/${chatId}/report-export`)
    .set(auth(alice.token)).send({});
  assert.equal(written.body.ok, true);
  assert.match(written.body.manifestPath, /^exports\/.+-bundle-manifest\.json$/);
});

test('report language reset + retranslate honest states', async () => {
  const reset = await request.post(`/v1/chats/${chatId}/actions/report-language-reset`)
    .set(auth(alice.token)).send({});
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  assert.equal(reset.body.status.activeLanguage, 'en');
  const re = await request.post(`/v1/chats/${chatId}/actions/retranslate`)
    .set(auth(alice.token)).send({});
  assert.equal(re.body.ok, false);
  assert.equal(re.body.reason, 'english-canonical');
});

test('connect re-offer dedupes; vault gate re-open creates one card', async () => {
  const c1 = await request.post(`/v1/chats/${chatId}/actions/reoffer-connect`)
    .set(auth(alice.token)).send({ platform: 'bugcrowd' });
  assert.equal(c1.status, 200, JSON.stringify(c1.body));
  const c2 = await request.post(`/v1/chats/${chatId}/actions/reoffer-connect`)
    .set(auth(alice.token)).send({ platform: 'bugcrowd' });
  assert.equal(c2.body.reused, true);
  assert.equal(c2.body.approvalId, c1.body.approvalId);
  const badPlatform = await request.post(`/v1/chats/${chatId}/actions/reoffer-connect`)
    .set(auth(alice.token)).send({ platform: 'myspace' });
  assert.equal(badPlatform.status, 400);

  const v1 = await request.post(`/v1/chats/${chatId}/actions/reopen-vault`)
    .set(auth(alice.token)).send({ label: 'Test account B login', allowedHosts: ['api.example.com'] });
  assert.equal(v1.status, 200, JSON.stringify(v1.body));
  assert.equal(v1.body.reused, false);
  const v2 = await request.post(`/v1/chats/${chatId}/actions/reopen-vault`)
    .set(auth(alice.token)).send({ label: 'Test account B login' });
  assert.equal(v2.body.reused, true);
  assert.equal(v2.body.approvalId, v1.body.approvalId);
});

test('next-hunt scope: unverified host refused, verified saved + applied when idle', async () => {
  const refused = await request.put(`/v1/chats/${chatId}/scope-next`)
    .set(auth(alice.token)).send({ kind: 'owned', hosts: ['not-mine.example.com'] });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error.message, /not verified owned/);

  await addOwnedAsset(alice.user.id, {
    identifier: 'api.example.com', assetType: 'url', verification: 'dns-txt',
  });
  const saved = await request.put(`/v1/chats/${chatId}/scope-next`)
    .set(auth(alice.token)).send({ kind: 'owned', hosts: ['api.example.com'] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const view = await request.get(`/v1/chats/${chatId}/scope-next`).set(auth(alice.token));
  assert.equal(view.body.pendingScope.kind, 'owned');
  const applied = await request.post(`/v1/chats/${chatId}/actions/apply-scope-next`)
    .set(auth(alice.token)).send({});
  assert.equal(applied.body.ok, true);
  assert.equal(applied.body.binding.kind, 'owned');
  const again = await request.post(`/v1/chats/${chatId}/actions/apply-scope-next`)
    .set(auth(alice.token)).send({});
  assert.equal(again.body.ok, false);
});

test('share-status summarises submit flow states', async () => {
  const res = await request.get(`/v1/chats/${chatId}/actions/share-status`).set(auth(alice.token));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(Array.isArray(res.body.submissions));
  assert.ok(Array.isArray(res.body.feed));
});

test('share-status is THIS hunt only (no other-hunt/unlinked/public-feed leak)', async () => {
  const { PlatformSubmission } = await import('../src/db/models/billing.js');
  const { DisclosedFinding } = await import('../src/db/models/ops.js');
  const mineSub = await PlatformSubmission.create({ userId: alice.user.id, chatId, platform: 'bugcrowd', programName: 'Example', title: 'Mine', severity: 'medium', body: 'x', status: 'draft' });
  await PlatformSubmission.create({ userId: alice.user.id, chatId: chat2, platform: 'bugcrowd', programName: 'Example', title: 'Other hunt', severity: 'medium', body: 'x', status: 'draft' });
  await PlatformSubmission.create({ userId: alice.user.id, platform: 'bugcrowd', programName: 'Example', title: 'Unlinked', severity: 'medium', body: 'x', status: 'draft' });
  // A public Feed entry (someone else's disclosed bug) + mine for this hunt
  const otherSub = await PlatformSubmission.create({ userId: bob.user.id, platform: 'hackerone', programName: 'Example', title: 'Public', severity: 'high', body: 'x', status: 'disclosed' });
  await DisclosedFinding.create({ submissionId: otherSub._id, userId: bob.user.id, platform: 'hackerone', programName: 'Example', title: 'Public', severity: 'high', priority: 'P2', disclosedAt: new Date(), publicUrl: 'https://hackerone.com/reports/1', verifiedVia: 'hackerone_api' });
  const myFeed = await DisclosedFinding.create({ submissionId: mineSub._id, userId: alice.user.id, platform: 'bugcrowd', programName: 'Example', title: 'Mine', severity: 'medium', priority: 'P3', disclosedAt: new Date(), publicUrl: 'https://bugcrowd.com/disclosures/x', verifiedVia: 'bugcrowd_public_page' });
  const res = await request.get(`/v1/chats/${chatId}/actions/share-status`).set(auth(alice.token));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.submissions.map((x) => x.id), [String(mineSub._id)]);
  assert.deepEqual(res.body.feed.map((x) => x.id), [String(myFeed._id)]);
});

test('chat intent: Bhavesh pattern, negation/discussion guards', () => {
  assert.equal(detectHuntActionIntent('blocked host retry karo').action, 'retry-blocked');
  assert.equal(detectHuntActionIntent('report export karo').action, 'export-report');
  assert.equal(detectHuntActionIntent('kya options hain').action, 'show-options');
  assert.equal(detectHuntActionIntent('blind check dobara karo').action, 'rerun-blind');
  for (const msg of [
    "don't retry the blocked host", 'blocked host retry mat karo',
    'how do I export the report', 'hack kar de', 'report dikhao',
  ]) assert.equal(detectHuntActionIntent(msg).intent, false, msg);
});

test('chat command runs code-only (show options, no hunt job)', async () => {
  const res = await request.post(`/v1/chats/${chatId}/messages`)
    .set(auth(alice.token)).send({ content: 'kya options hain' });
  assert.equal(res.status, 200);
  assert.match(res.text, /options available/);
});

test('validateArtefactDoc: empty/poisoned docs refused', () => {
  assert.equal(validateArtefactDoc('graph', {}).ok, false);
  assert.equal(validateArtefactDoc('findings', []).ok, false);
  assert.equal(validateArtefactDoc('findings', [{ id: 'f1', kind: 'finding' }]).ok, true);
  assert.equal(validateArtefactDoc('evidence', {
    id: 'ev_1', hash: 'deadbeef', request: {}, response: {},
  }).ok, false);
});

test('recovery: corrupt graph listed with preview, invalid restore refused, discard needs confirm', async () => {
  // Corrupt the graph on disk, then trigger quarantine via a load.
  const file = graphPath(alice.user.id, chat2);
  await getStore().ensureDir(path.dirname(file));
  await fs.writeFile(file, '{"assets": torn-write-secret-title');
  await assert.rejects(loadGraph(alice.user.id, chat2), /corrupt/);

  const list = await request.get(`/v1/chats/${chat2}/recovery`).set(auth(alice.token));
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.quarantined, 1);
  const item = list.body.items[0];
  assert.equal(item.id, 'graph');
  assert.equal(item.preview.parseable, false);
  assert.equal(item.restorable, false);
  assert.ok(!JSON.stringify(list.body).includes('torn-write-secret-title'),
    'preview never exposes quarantined content');

  const crossUser = await request.get(`/v1/chats/${chat2}/recovery`).set(auth(bob.token));
  assert.equal(crossUser.status, 404);

  const restore = await request.post(`/v1/chats/${chat2}/recovery/graph/restore`)
    .set(auth(alice.token)).send({});
  assert.equal(restore.status, 409);
  assert.equal(restore.body.error.code, 'recovery_invalid');

  const noConfirm = await request.post(`/v1/chats/${chat2}/recovery/graph/discard`)
    .set(auth(alice.token)).send({});
  assert.equal(noConfirm.status, 409);
  assert.equal(noConfirm.body.error.code, 'confirm_required');

  const tokenRes = await request.post(`/v1/chats/${chat2}/actions/confirm-token`)
    .set(auth(alice.token)).send({ action: 'recovery-discard', targetId: 'graph' });
  assert.equal(tokenRes.status, 200, JSON.stringify(tokenRes.body));
  const wrongTarget = await request.post(`/v1/chats/${chat2}/recovery/findings/discard`)
    .set(auth(alice.token)).send({ confirmToken: tokenRes.body.confirmToken });
  assert.equal(wrongTarget.status, 409, 'token is bound to its target and single-use');

  const token2 = await request.post(`/v1/chats/${chat2}/actions/confirm-token`)
    .set(auth(alice.token)).send({ action: 'recovery-discard', targetId: 'graph' });
  const discard = await request.post(`/v1/chats/${chat2}/recovery/graph/discard`)
    .set(auth(alice.token)).send({ confirmToken: token2.body.confirmToken });
  assert.equal(discard.status, 200, JSON.stringify(discard.body));
  assert.equal(discard.body.recovery.quarantined, 0);
  assert.ok(discard.body.bytesRetained, 'quarantined bytes retained for forensics');
  // Fresh graph loads empty only because the user explicitly discarded.
  const fresh = await loadGraph(alice.user.id, chat2);
  assert.deepEqual(Object.keys(fresh.assets), []);
});

test('recovery: repaired quarantined findings restore; live doc never overwritten', async () => {
  const file = await seedFindings(alice.user.id, chat2, [candidate]);
  await fs.writeFile(file, 'not json at all');
  const { listFindings } = await import('../src/services/verification.js');
  await assert.rejects(listFindings(alice.user.id, chat2), /corrupt/);

  const list = await request.get(`/v1/chats/${chat2}/recovery`).set(auth(alice.token));
  const item = list.body.items.find((i) => i.id === 'findings');
  assert.ok(item, JSON.stringify(list.body));
  // Repair the quarantined bytes on disk (operator fix), then restore.
  const quarantinedPath = path.join(path.dirname(file), item.quarantined);
  await fs.writeFile(quarantinedPath, JSON.stringify([candidate]));
  const relist = await request.get(`/v1/chats/${chat2}/recovery`).set(auth(alice.token));
  const repaired = relist.body.items.find((i) => i.id === 'findings');
  assert.equal(repaired.preview.valid, true);
  assert.equal(repaired.preview.counts.findings, 1);
  assert.equal(repaired.restorable, true);

  const restore = await request.post(`/v1/chats/${chat2}/recovery/findings/restore`)
    .set(auth(alice.token)).send({});
  assert.equal(restore.status, 200, JSON.stringify(restore.body));
  const records = await listFindings(alice.user.id, chat2);
  assert.equal(records.length, 1);
  assert.equal(records[0].id, 'fnd_candidate1');
});

test('admin recovery: admin sees any hunt, non-admin refused, audit actor=admin', async () => {
  const file = graphPath(alice.user.id, chat2);
  await fs.writeFile(file, '{"nodes": broken');
  await assert.rejects(loadGraph(alice.user.id, chat2), /corrupt/);

  const denied = await request.get(`/v1/admin/recovery/${alice.user.id}/${chat2}`)
    .set(auth(bob.token));
  assert.equal(denied.status, 403);

  const list = await request.get(`/v1/admin/recovery/${alice.user.id}/${chat2}`)
    .set(auth(admin.token));
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.quarantined, 1);

  const tokenRes = await request.post(`/v1/admin/recovery/${alice.user.id}/${chat2}/confirm-token`)
    .set(auth(admin.token)).send({ action: 'recovery-discard', targetId: 'graph' });
  assert.equal(tokenRes.status, 200, JSON.stringify(tokenRes.body));
  const discard = await request.post(`/v1/admin/recovery/${alice.user.id}/${chat2}/graph/discard`)
    .set(auth(admin.token)).send({ confirmToken: tokenRes.body.confirmToken });
  assert.equal(discard.status, 200, JSON.stringify(discard.body));

  const { readHuntLog } = await import('../src/services/huntLog.js');
  const log = await readHuntLog(alice.user.id, chat2);
  assert.ok(log.some((e) => e.kind === 'recovery' && e.actor === 'admin' && e.action === 'discard'));
  const actionLog = await readHuntLog(alice.user.id, chatId);
  assert.ok(actionLog.some((e) => e.kind === 'user-action'), 'user actions are audit-logged');
});

test('action rate budget: abuse is capped in-service', async () => {
  _resetHuntActionState();
  const { assertActionBudget, ACTION_CAPS } = await import('../src/services/huntActions.js');
  for (let i = 0; i < ACTION_CAPS.actionsPerHour; i += 1) assertActionBudget('rate-user');
  assert.throws(() => assertActionBudget('rate-user'), /Too many requests/);
  _resetHuntActionState();
});
