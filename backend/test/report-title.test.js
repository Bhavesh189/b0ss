/**
 * Step 3 (infinity round): the end-of-hunt auto-report is about the hunt's
 * actual program, not the account's first asset.
 *
 * Hunt 1 hunted Shopify (verified public program) but the report was titled
 * "Hunt report — api.hackwithai.xyz" and targeted that owned asset, because
 * resolveScope() orders assets as Armory programs, then owned assets, then
 * the hunt's program — and the auto-report took assets[0]. Mock LLM only;
 * no real hunt runs here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signup } = t;
const { reportTargetFor, reportTitleFor, writeHuntReport } = await import('../src/services/verification.js');
const { resolveScope, addOwnedAsset } = await import('../src/services/scope.js');
const { saveHuntScope } = await import('../src/services/publicPrograms.js');
const { readFile } = await import('../src/storage/workspace.js');

// Hunt 1's shape, as resolveScope() returns it: the owned asset first,
// the verified Shopify program's assets last.
const hunt1Scope = {
  assets: [
    { identifier: 'api.hackwithai.xyz', assetType: 'url', programId: null, platform: null, programName: 'Your assets' },
    { identifier: '*.shopify.com', assetType: 'wildcard', programName: 'Shopify (public program)', huntProgram: true },
    { identifier: 'shop.app', assetType: 'url', programName: 'Shopify (public program)', huntProgram: true },
  ],
  excluded: [],
  huntProgram: { name: 'Shopify', url: 'https://hackerone.com/shopify', platform: 'hackerone' },
  programs: [],
};

test('report title/target come from the hunt program, not the owned asset', () => {
  const out = reportTargetFor(hunt1Scope);
  assert.equal(out.title, 'Hunt report — Shopify');
  assert.equal(out.target, 'Shopify');
  assert.deepEqual(out.scope, ['*.shopify.com', 'shop.app']);
  assert.equal(reportTitleFor(hunt1Scope), 'Hunt report — Shopify');
});

test('without a verified hunt program the first asset still wins (fallback)', () => {
  const out = reportTargetFor({ assets: hunt1Scope.assets.slice(0, 1), huntProgram: null });
  assert.equal(out.title, 'Hunt report — api.hackwithai.xyz');
  assert.equal(out.target, 'api.hackwithai.xyz');
  assert.deepEqual(out.scope, ['api.hackwithai.xyz']);
});

test('empty scope falls back to a plain title', () => {
  assert.deepEqual(reportTargetFor({ assets: [], huntProgram: null }), { title: 'Hunt report', target: null, scope: [] });
  assert.deepEqual(reportTargetFor(null), { title: 'Hunt report', target: null, scope: [] });
  // A bare asset array (the old call shape) still works.
  assert.equal(reportTitleFor([{ identifier: 'example.com' }]), 'Hunt report — example.com');
});

let user;
let chatId;

test('setup: user with an owned asset + a verified Shopify hunt scope', async () => {
  user = await signup('Report Title');
  const chat = await request.post('/v1/chats').set(auth(user.token)).send({ title: 'Shopify hunt' });
  chatId = chat.body.id;
  await addOwnedAsset(user.user.id, { identifier: 'api.hackwithai.xyz' });
  await saveHuntScope(user.user.id, chatId, {
    platform: 'hackerone', handle: 'shopify', name: 'Shopify', url: 'https://hackerone.com/shopify',
    inScope: [{ identifier: '*.shopify.com', assetType: 'wildcard' }, { identifier: 'shop.app', assetType: 'url' }],
    outOfScope: [],
    rules: [],
  });
});

test('end to end: resolveScope + reportTargetFor titles the real hunt report Shopify', async () => {
  const scope = await resolveScope(user.user.id, { chatId });
  // Cycle 13: resolveScope returns only the bound hunt program's assets;
  // the owned asset is not in this hunt's scope at all.
  assert.ok(!scope.assets.some((a) => a.identifier === 'api.hackwithai.xyz'));
  assert.equal(scope.binding.kind, 'program');
  assert.equal(scope.huntProgram.name, 'Shopify');
  const out = reportTargetFor(scope);
  assert.equal(out.title, 'Hunt report — Shopify');
  assert.equal(out.target, 'Shopify');
  assert.ok(!out.scope.includes('api.hackwithai.xyz'));

  // And the file the auto-report would write carries that title/target.
  const report = await writeHuntReport(user.user.id, chatId, {
    title: out.title, target: out.target, scope: out.scope, toolsUsed: ['http_probe'], spend: '1 tokens', phase: 0,
  });
  assert.equal(report.ok, true);
  const md = (await readFile(user.user.id, report.markdownPath)).content;
  assert.match(md, /^# Hunt report — Shopify/m);
  assert.match(md, /^\*\*Target:\*\* Shopify$/m);
  assert.doesNotMatch(md, /api\.hackwithai\.xyz/);
});

test('two hunts with the same title get different report files (no overwrite)', async () => {
  // Hunt 1 and hunt 2 in the infinity round were both titled "Hunt report —
  // api.hackwithai.xyz", so hunt 2's report overwrote hunt 1's files and the
  // Library kept attributing them to hunt 1's chat.
  const title = 'Hunt report — api.hackwithai.xyz';
  const chat2 = await request.post('/v1/chats').set(auth(user.token)).send({ title: 'Second hunt' });
  const r1 = await writeHuntReport(user.user.id, chatId, { title, target: 'api.hackwithai.xyz', scope: ['api.hackwithai.xyz'], toolsUsed: ['http_probe'], spend: '1 tokens', phase: 0 });
  const r2 = await writeHuntReport(user.user.id, chat2.body.id, { title, target: 'api.hackwithai.xyz', scope: ['api.hackwithai.xyz', 'hackwithai.xyz'], toolsUsed: ['http_probe'], spend: '2 tokens', phase: 0 });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.notEqual(r1.markdownPath, r2.markdownPath, 'same title, different hunts -> different files');
  assert.notEqual(r1.file?.id, r2.file?.id, 'separate Library records');
  assert.equal(r2.file?.chatId, chat2.body.id, 'the second report belongs to the second hunt');
  assert.match(r1.markdownPath, /-[a-z0-9]{8}\.md$/, 'slug carries a per-hunt suffix');
});

test('teardown', async () => {
  await t.teardown();
});
