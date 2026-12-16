/**
 * GET /v1/chats/:chatId/scope — the hunt's live scope (resolveScope output):
 * ONLY the hunt's bound source (Cycle 13: a program hunt never lists owned
 * or other-program assets), plus the out-of-scope list. Another user's
 * hunt is a 404; a hunt with no scope returns empty lists, not an error.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { request, auth, signup } = t;

let alice;
let bob;
let carol;
let scopedChat;
let plainChat;
let emptyChat;

test('setup', async () => {
  alice = await signup('Scope Tester');
  bob = await signup('Scope Other');
  carol = await signup('Scope Empty');
  scopedChat = (await request.post('/v1/chats').set(auth(alice.token)).send({})).body.id;
  plainChat = (await request.post('/v1/chats').set(auth(alice.token)).send({})).body.id;
  emptyChat = (await request.post('/v1/chats').set(auth(carol.token)).send({})).body.id;

  // The hunt's verified public program (what saveHuntScope stores in prod).
  const { saveHuntScope } = await import('../src/services/publicPrograms.js');
  await saveHuntScope(alice.user.id, scopedChat, {
    platform: 'hackerone',
    handle: 'acme',
    name: 'Acme',
    url: 'https://hackerone.com/acme',
    inScope: [
      { identifier: 'acme.com', assetType: 'url', maxSeverity: 'critical', instruction: 'Web app only' },
      { identifier: '*.api.acme.com', assetType: 'wildcard', maxSeverity: 'high', instruction: '' },
    ],
    outOfScope: [{ identifier: 'admin.acme.com', assetType: 'url' }],
    rules: '',
  });
  // An asset the user verified they own.
  const { addOwnedAsset } = await import('../src/services/scope.js');
  await addOwnedAsset(alice.user.id, { identifier: 'https://owned.example.com', assetType: 'url', instruction: 'My site', verification: 'manual' });
});

test('owned chat returns resolveScope output', async () => {
  const res = await request.get(`/v1/chats/${scopedChat}/scope`).set(auth(alice.token));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.huntProgram, {
    name: 'Acme', url: 'https://hackerone.com/acme', platform: 'hackerone',
    handle: 'acme', offersBounties: null, bountyRange: null,
  });
  const huntAssets = res.body.assets.filter((a) => a.huntProgram);
  assert.deepEqual(huntAssets.map((a) => a.identifier), ['acme.com', '*.api.acme.com']);
  assert.equal(huntAssets[0].maxSeverity, 'critical');
  assert.equal(huntAssets[0].instruction, 'Web app only');
  assert.equal(huntAssets[1].assetType, 'wildcard');
  // Cycle 4 economics plumbing: unknown stays null, handle preserved.
  assert.equal(huntAssets[0].eligibleForBounty, null);
  assert.equal(huntAssets[0].offersBounties, null);
  assert.equal(huntAssets[0].bountyRange, null);
  assert.equal(huntAssets[0].programHandle, 'acme');
  assert.deepEqual(res.body.excluded.map((a) => a.identifier), ['admin.acme.com']);
  // Cycle 13: the owned asset is NOT in this program hunt's scope.
  assert.ok(!res.body.assets.some((a) => a.identifier.includes('owned.example.com')));
  assert.equal(res.body.binding.kind, 'program');
  assert.deepEqual(res.body.programs, []);
});

test("another user's chat is a 404 (no scope leak)", async () => {
  const res = await request.get(`/v1/chats/${scopedChat}/scope`).set(auth(bob.token));
  assert.equal(res.status, 404);
});

test('a chat with no scope returns empty lists, not an error', async () => {
  const res = await request.get(`/v1/chats/${plainChat}/scope`).set(auth(alice.token));
  assert.equal(res.status, 200);
  assert.equal(res.body.huntProgram, null);
  assert.deepEqual(res.body.excluded, []);
  // Legacy single-source default: owned-only account implicitly binds,
  // identifier preserved asset-exact as registered.
  assert.deepEqual(res.body.assets.map((a) => a.identifier), ['https://owned.example.com']);
  assert.equal(res.body.binding.kind, 'owned');
  assert.deepEqual(res.body.programs, []);
});

test('a user with nothing linked gets a fully empty scope', async () => {
  const res = await request.get(`/v1/chats/${emptyChat}/scope`).set(auth(carol.token));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.assets, []);
  assert.deepEqual(res.body.excluded, []);
  assert.equal(res.body.huntProgram, null);
  assert.deepEqual(res.body.programs, []);
  assert.equal(res.body.binding.kind, 'unbound');
});

test('teardown', async () => {
  await t.teardown();
});
