/**
 * Item J (Bhavesh, 2026-12-03): optional Bugcrowd username + password.
 *  - write-only: saved encrypted, never returned (only a masked username);
 *  - the agent tool refuses unless the user explicitly asked to sign in, and the
 *    sign-in itself is "Coming soon" (no headless browser on the server);
 *  - removing it and Reset B0SS delete it; guests can't save one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { request, auth, signup } = t;
const { PlatformLogin } = await import('../src/db/models/secrets.js');
const { buildTools, runTool } = await import('../src/services/tools.js');

const PASSWORD = 'Sup3r-Secret-Bugcrowd-pw!';
let alice;
test.before(async () => {
  alice = await signup('Alice', 'alice.login@example.com');
});
test.after(() => t.teardown());

test('saving the login is write-only: masked username back, password never', async () => {
  const save = await request.put('/v1/armory/platforms/bugcrowd/login').set(auth(alice.token)).send({ username: 'alice.login@example.com', password: PASSWORD });
  assert.equal(save.status, 200, JSON.stringify(save.body));
  assert.ok(!JSON.stringify(save.body).includes(PASSWORD));
  const list = await request.get('/v1/armory/platforms').set(auth(alice.token));
  const bc = list.body.items.find((p) => p.id === 'bugcrowd');
  assert.equal(bc.login.saved, true);
  assert.equal(bc.login.agentLogin, 'coming_soon');
  assert.match(bc.login.username, /^al•+@example\.com$/);
  assert.ok(!JSON.stringify(list.body).includes(PASSWORD));
  assert.ok(!JSON.stringify(list.body).includes('alice.login@'));
  // Encrypted at rest
  const doc = await PlatformLogin.findOne({ userId: alice.user.id, platform: 'bugcrowd' }).lean();
  assert.ok(doc);
  assert.ok(!JSON.stringify(doc).includes(PASSWORD));
  // HackerOne has no such option
  const h1 = await request.put('/v1/armory/platforms/hackerone/login').set(auth(alice.token)).send({ username: 'a', password: 'b' });
  assert.equal(h1.status, 400);
});

function toolFor(userText) {
  const ctx = { userId: alice.user.id, chatId: null, lastUserText: userText };
  return { ctx, tools: buildTools(ctx) };
}

test('agent: only on an explicit ask, and signing in is "Coming soon"', async () => {
  const notAsked = toolFor('find bugs on tesla');
  const a = await runTool(notAsked.ctx, notAsked.tools, { id: 'x1', name: 'platform_login', arguments: JSON.stringify({ platform: 'bugcrowd' }) });
  assert.equal(a.code, 'not_requested');
  const asked = toolFor('log in to bugcrowd with my saved password');
  const b = await runTool(asked.ctx, asked.tools, { id: 'x2', name: 'platform_login', arguments: JSON.stringify({ platform: 'bugcrowd' }) });
  assert.equal(b.code, 'coming_soon');
  assert.ok(!JSON.stringify(b).includes(PASSWORD));
});

test('remove + Reset B0SS delete it; guests cannot save one', async () => {
  const del = await request.delete('/v1/armory/platforms/bugcrowd/login').set(auth(alice.token));
  assert.equal(del.status, 204);
  assert.equal(await PlatformLogin.countDocuments({ userId: alice.user.id }), 0);
  await request.put('/v1/armory/platforms/bugcrowd/login').set(auth(alice.token)).send({ username: 'alice', password: PASSWORD });
  assert.equal(await PlatformLogin.countDocuments({ userId: alice.user.id }), 1);
  const reset = await request.post('/v1/data/reset').set(auth(alice.token)).send({ confirmation: 'RESET B0SS' });
  assert.ok(reset.status < 300, JSON.stringify(reset.body));
  assert.equal(await PlatformLogin.countDocuments({ userId: alice.user.id }), 0);
  const guest = await request.post('/v1/auth/guest').send({ deviceId: 'dev-login-test-0001' });
  if (guest.status === 201 || guest.status === 200) {
    const g = await request.put('/v1/armory/platforms/bugcrowd/login').set(auth(guest.body.accessToken ?? guest.body.token)).send({ username: 'x', password: 'y' });
    assert.equal(g.status, 403);
  }
});
