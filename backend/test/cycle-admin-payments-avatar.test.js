/**
 * Admin payments list must show the same avatar every other screen shows:
 * uploaded avatar (signed /media/avatars URL) first, else the sanitised
 * Google picture. The User model has no `avatarUrl` field — reading it
 * meant the admin always saw a blank avatar, and any legacy/tampered
 * raw value in that field would have passed straight to the browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { User } = await import('../src/db/models/account.js');
const { Topup } = await import('../src/db/models/ops.js');
const { adminListPayments } = await import('../src/services/payments.js');

let seq = 0;
async function payerWithTopup(name, patch) {
  const account = await t.signup(name);
  await User.updateOne({ _id: account.user.id }, { $set: patch });
  seq += 1;
  await Topup.create({
    userId: account.user.id,
    packId: 'starter',
    amount: { amount: 199, currency: 'INR' },
    credits: 1000,
    provider: 'manual_upi',
    providerOrderId: `PAY-AVATAR${seq}`,
    status: 'pending_review',
    submittedAt: new Date(),
  });
  return account;
}

test('admin payments avatar: google picture, uploaded avatar, junk refused', async () => {
  const google = await payerWithTopup('Google Pic', {
    googlePictureUrl: 'https://lh3.googleusercontent.com/a/photo=s96-c',
  });
  const uploaded = await payerWithTopup('Uploaded Pic', {
    avatarKey: 'avatar-123.jpg',
    googlePictureUrl: 'https://lh3.googleusercontent.com/a/other=s96-c',
  });
  const junk = await payerWithTopup('Junk Pic', {
    googlePictureUrl: 'http://tracker.example/pixel.gif',
  });
  // Legacy/tampered raw field that is not in the schema must never leak out.
  const legacy = await payerWithTopup('Legacy Pic', {});
  await User.collection.updateOne(
    { _id: new (await import('mongoose')).default.Types.ObjectId(legacy.user.id) },
    { $set: { avatarUrl: 'http://tracker.example/legacy.gif' } },
  );

  const { items } = await adminListPayments({ status: 'pending' });
  const byUser = new Map(items.map((i) => [i.user?.id, i.user?.avatarUrl]));

  assert.equal(byUser.get(google.user.id), 'https://lh3.googleusercontent.com/a/photo=s96-c');
  assert.match(byUser.get(uploaded.user.id) ?? '', /\/media\/avatars\/[^?]+\?exp=\d+&sig=/);
  assert.ok(!String(byUser.get(uploaded.user.id)).includes('googleusercontent'));
  assert.equal(byUser.get(junk.user.id), null);
  assert.equal(byUser.get(legacy.user.id), null);
});

test('teardown', async () => {
  await t.teardown();
});
