/**
 * Non-stop cycle — onboarding done-state verified at the source. The
 * checklist promises every step is derived from real account data, but
 * computeState trusted stored shapes raw: a guest row whose isGuest flag
 * was torn away read as a full account (!undefined), a string/boolean
 * credits value coerced past `> 0` and fabricated the wallet step, a
 * junk-id chat row listChats now drops still counted as a started hunt,
 * and a finding node with no label (addNode refuses to mint one) still
 * counted as a finding. Done must fail closed on junk and stay exact
 * for the shapes the writers really mint.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

process.env.TEST_SIGNUP_CREDITS = '0';
const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { request, auth, signup, teardown } = t;
const { User } = await import('../src/db/models/account.js');
const { getStore } = await import('../src/storage/userData.js');
const { default: mongoose } = await import('mongoose');

let guest;
let alice;
let stamp = Date.now();

async function seed(userId, name, items) {
  const file = getStore().userPath(String(userId), `${name}.json`);
  await getStore().ensureDir(path.dirname(file));
  await fsp.writeFile(file, JSON.stringify({ items }));
  // Beat the mtime+size read cache when a seed replaces an earlier one.
  stamp += 5000;
  const when = new Date(stamp);
  await fsp.utimes(file, when, when);
}

async function rawSet(userId, set, unset) {
  const update = {};
  if (set) update.$set = set;
  if (unset) update.$unset = unset;
  await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(userId) }, update);
}

async function state(token) {
  const res = await request.get('/v1/onboarding').set(auth(token));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return Object.fromEntries(res.body.steps.map((x) => [x.id, x.done]));
}

test('setup accounts', async () => {
  const deviceId = crypto.randomBytes(16).toString('hex');
  const g = await request.post('/v1/auth/guest').send({ deviceId });
  assert.equal(g.status, 200, JSON.stringify(g.body));
  guest = { token: g.body.token, user: g.body.user };
  alice = await signup('Alice Onboarding Source');
  assert.deepEqual(await state(alice.token), {
    account: true, platform: false, hunt: false, finding: false, wallet: false,
  });
});

test('account: torn isGuest never reads as a full account', async () => {
  await rawSet(guest.user.id, null, { isGuest: '' });
  assert.equal((await state(guest.token)).account, false, 'missing flag');
  await rawSet(guest.user.id, { isGuest: 'false' });
  assert.equal((await state(guest.token)).account, false, 'string flag');
  await rawSet(guest.user.id, { isGuest: 0 });
  assert.equal((await state(guest.token)).account, false, 'numeric flag');
  await rawSet(guest.user.id, { isGuest: true });
  assert.equal((await state(guest.token)).account, false, 'real guest');
});

test('wallet: only a real positive number counts', async () => {
  for (const credits of ['5000', true, [5000], { value: 5000 }, null]) {
    await rawSet(alice.user.id, { credits });
    assert.equal((await state(alice.token)).wallet, false, `credits=${JSON.stringify(credits)}`);
  }
  await rawSet(alice.user.id, { credits: 5000 });
  assert.equal((await state(alice.token)).wallet, true, 'real balance');
  await rawSet(alice.user.id, { credits: 0 });
  assert.equal((await state(alice.token)).wallet, false, 'zero balance');
});

test('hunt: junk-id chat rows do not count, a real hunt does', async () => {
  await seed(alice.user.id, 'chats', [
    { id: '../../etc', title: 'path', preview: '', createdAt: null, updatedAt: null },
    { id: 'x'.repeat(5000), title: 'huge', preview: '', createdAt: null, updatedAt: null },
  ]);
  assert.equal((await state(alice.token)).hunt, false);
  await seed(alice.user.id, 'chats', [
    { id: '../../etc', title: 'path', preview: '', createdAt: null, updatedAt: null },
    { id: 'chat_real1', title: 'first hunt', preview: '', createdAt: null, updatedAt: null },
  ]);
  assert.equal((await state(alice.token)).hunt, true);
});

test('finding: a label-less finding row does not count, a real one does', async () => {
  await seed(alice.user.id, 'warroom/nodes', [
    { id: 'node_a', type: 'finding', label: '' },
    { id: 'node_b', type: 'finding' },
    { id: 'node_c', type: 'finding', label: '   ' },
    { id: 'node_d', type: 'finding', label: { x: 1 } },
    { id: 'node_e', type: 'asset', label: 'example.com' },
  ]);
  assert.equal((await state(alice.token)).finding, false);
  await seed(alice.user.id, 'warroom/nodes', [
    { id: 'node_a', type: 'finding', label: 'Open redirect' },
  ]);
  assert.equal((await state(alice.token)).finding, true);
});

test('dismissed: junk flag never hides the checklist', async () => {
  await seed(alice.user.id, 'onboarding', [{ id: 'state', dismissed: 'yes' }]);
  const res = await request.get('/v1/onboarding').set(auth(alice.token));
  assert.equal(res.body.dismissed, false);
});

test.after(async () => { await teardown(); });
