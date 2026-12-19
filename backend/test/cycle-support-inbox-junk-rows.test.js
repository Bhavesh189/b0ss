/**
 * Non-stop cycle — backend Admin Inbox rows must read junk-safe at source.
 * The frontend coerces before render, but toItem passed stored rows raw:
 * object/unbounded title/message/name/email reached clients, junk status
 * posed as a real label, an unknown abuse reason fabricated "blocked by
 * an admin", object accountsOnDevice printed into the message, rating
 * and diagnostics were unbounded (extra diagnostics keys leaked), a
 * string isGuest hid a real email, an object avatarKey signed a junk
 * URL, junk dates broke merge sort/cursor, and junk-status tickets were
 * invisible to the open filter/counts while listing as open.
 * Valid rows keep exact shapes. Zero confirmed bugs; no hunt run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { User } = await import('../src/db/models/account.js');
const { Feedback, Issue, AbuseRequest } = await import('../src/db/models/ops.js');
const { listInbox, inboxOpenCount } = await import('../src/services/supportInbox.js');

const oid = () => new mongoose.Types.ObjectId();
const now = new Date('2026-12-19T10:00:00.000Z');
let userId;

test('valid rows keep exact shapes', async () => {
  const u = await t.signup('Inbox Valid');
  userId = u.user.id;
  const fb = oid(); const iss = oid(); const ab = oid();
  await Feedback.collection.insertOne({ _id: fb, userId: new mongoose.Types.ObjectId(userId), message: 'Love it', rating: 4, status: 'read', createdAt: now, updatedAt: now });
  await Issue.collection.insertOne({ _id: iss, userId: new mongoose.Types.ObjectId(userId), title: 'Crash', description: 'Blank page', diagnostics: { userAgent: 'Chrome', url: 'https://hackwithai.xyz/', appVersion: '1.0.0' }, status: 'open', createdAt: new Date(now.getTime() + 1000), updatedAt: now });
  await AbuseRequest.collection.insertOne({ _id: ab, userId: new mongoose.Types.ObjectId(userId), reason: 'device_abuse', accountsOnDevice: 3, status: 'open', createdAt: new Date(now.getTime() + 2000), updatedAt: now });
  const page = await listInbox({});
  const byId = Object.fromEntries(page.items.map((i) => [i.id, i]));
  assert.equal(byId[String(fb)].message, 'Love it');
  assert.equal(byId[String(fb)].rating, 4);
  assert.equal(byId[String(fb)].status, 'read');
  assert.equal(byId[String(iss)].title, 'Crash');
  assert.deepEqual(byId[String(iss)].diagnostics, { userAgent: 'Chrome', url: 'https://hackwithai.xyz/', appVersion: '1.0.0' });
  assert.match(byId[String(ab)].message, /3 accounts were created/);
  assert.equal(byId[String(ab)].reason, 'device_abuse');
  assert.equal(byId[String(ab)].accountsOnDevice, 3);
  assert.equal(byId[String(fb)].user.name, 'Inbox Valid');
  assert.ok(byId[String(fb)].user.email);
});

test('torn rows never fabricate status, actor, rating or text', async () => {
  const fb = oid(); const iss = oid(); const ab = oid(); const ab2 = oid();
  await Feedback.collection.insertOne({ _id: fb, userId: { evil: 1 }, message: { x: 1 }, rating: 99, status: 'closed', createdAt: 'junk-date', updatedAt: { y: 2 } });
  await Issue.collection.insertOne({ _id: iss, userId: new mongoose.Types.ObjectId(userId), title: 'T'.repeat(5000), description: 'D'.repeat(50000), diagnostics: { userAgent: 'U'.repeat(5000), url: { href: 'x' }, appVersion: 7, secretToken: 'must-not-leak', extra: 'drop' }, status: { s: 1 }, createdAt: new Date(now.getTime() + 3000), updatedAt: now });
  await AbuseRequest.collection.insertOne({ _id: ab, userId: new mongoose.Types.ObjectId(userId), reason: 'whatever', accountsOnDevice: { n: 1 }, status: 'open', createdAt: new Date(now.getTime() + 4000), updatedAt: now });
  await AbuseRequest.collection.insertOne({ _id: ab2, userId: new mongoose.Types.ObjectId(userId), reason: 'device_abuse', accountsOnDevice: 1e15, status: 'open', createdAt: new Date(now.getTime() + 5000), updatedAt: now });
  const page = await listInbox({ limit: '2' }); // cursor path must not throw on junk dates
  const all = await listInbox({});
  const byId = Object.fromEntries(all.items.map((i) => [i.id, i]));
  assert.equal(byId[String(fb)].status, 'open');
  assert.equal(byId[String(fb)].message, '');
  assert.equal(byId[String(fb)].rating, null);
  assert.equal(byId[String(fb)].createdAt, null);
  assert.equal(byId[String(fb)].updatedAt, null);
  assert.equal(byId[String(fb)].user, null);
  assert.equal(byId[String(iss)].title.length, 200);
  assert.equal(byId[String(iss)].message.length, 10000);
  assert.equal(byId[String(iss)].status, 'open');
  assert.equal(byId[String(iss)].diagnostics.userAgent.length, 500);
  assert.equal(byId[String(iss)].diagnostics.url, undefined);
  assert.equal(byId[String(iss)].diagnostics.appVersion, undefined);
  assert.ok(!JSON.stringify(all).includes('must-not-leak'));
  assert.equal(byId[String(ab)].reason, null);
  assert.equal(byId[String(ab)].accountsOnDevice, null);
  assert.ok(!/admin/i.test(byId[String(ab)].message), byId[String(ab)].message);
  assert.ok(!byId[String(ab)].message.includes('[object'));
  assert.equal(byId[String(ab2)].accountsOnDevice, 1_000_000);
  assert.ok(!byId[String(ab2)].message.includes('1000000000000000'));
  assert.ok(page.nextCursor === null || typeof page.nextCursor === 'string');
  // Junk-status tickets count as open everywhere, not just in the list.
  const open = await listInbox({ status: 'open' });
  assert.ok(open.items.some((i) => i.id === String(fb)));
  assert.ok(open.items.some((i) => i.id === String(iss)));
  assert.equal(open.counts.open, open.items.length);
  assert.equal(await inboxOpenCount(), open.items.length);
});

test('torn user row: string isGuest never hides email, junk avatar never signs', async () => {
  await User.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(userId) },
    { $set: { name: { n: 1 }, isGuest: 'false', avatarKey: { k: 1 }, googlePictureUrl: 'javascript:alert(1)' } },
  );
  const page = await listInbox({ type: 'feedback' });
  const row = page.items.find((i) => i.user);
  assert.equal(row.user.name, '');
  assert.ok(row.user.email, 'real email must survive string isGuest');
  assert.equal(row.user.avatarUrl, null);
});

test('teardown', async () => { await t.teardown(); });
