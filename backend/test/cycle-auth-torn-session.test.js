/**
 * Non-stop cycle — a torn session row must never 500 auth, and must
 * never live forever. authenticateToken did session.lastActiveAt
 * .getTime() raw (null/string/object lastActiveAt threw on every
 * request, locking the user out with a 500) and compared expiresAt
 * raw (null/string/object expiresAt never compared as past, so a
 * torn row authenticated forever); junk sid/sub claims hit findById
 * and threw CastError instead of a clean 401. refresh() had the same
 * raw expiry compare plus previousRefreshHashes.includes() raw (a
 * stored string matched by substring, an object threw). Session
 * validity now fails closed on junk expiry/revocation, a torn
 * lastActiveAt just gets touched/repaired, and junk claims are 401.
 * Valid sessions keep exact behaviour. Zero confirmed bugs; no hunt.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { signup } = t;
const mongoose = (await import('mongoose')).default;
const { Session } = await import('../src/db/models/account.js');
const { authenticateToken, signAccessToken } = await import('../src/middleware/auth.js');
const { refresh } = await import('../src/services/accounts.js');
const crypto = await import('node:crypto');

test.after(() => t.teardown());

const oid = () => new mongoose.Types.ObjectId();
const future = () => new Date(Date.now() + 86400_000);
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function seedSession(userId, fields) {
  const _id = oid();
  await Session.collection.insertOne({
    _id, userId: new mongoose.Types.ObjectId(userId),
    device: 'Chrome', location: null, refreshHash: null,
    previousRefreshHashes: [], lastActiveAt: new Date(),
    revokedAt: null, expiresAt: future(), ...fields,
  });
  return _id;
}

async function assert401(promise, label) {
  await assert.rejects(promise, (err) => err?.status === 401, label);
}

test('authenticateToken: valid session exact, torn lastActiveAt still signs in', async () => {
  const { user, token } = await signup('Torn Active');
  const ok = await authenticateToken(token);
  assert.equal(String(ok.user._id), user.id);
  assert.ok(ok.session?._id);

  for (const lastActiveAt of [null, 'not-a-date', { evil: true }, ['x'], 42, new Date('junk')]) {
    const sid = await seedSession(user.id, { lastActiveAt });
    const res = await authenticateToken(signAccessToken(user.id, sid));
    assert.equal(String(res.user._id), user.id, `lastActiveAt=${String(lastActiveAt)}`);
    assert.equal(String(res.session._id), String(sid));
  }
  // A recently-active valid session is not rewritten (touch throttle).
  const recent = new Date(Date.now() - 1000);
  const sid = await seedSession(user.id, { lastActiveAt: recent });
  await authenticateToken(signAccessToken(user.id, sid));
  const row = await Session.collection.findOne({ _id: sid });
  assert.equal(row.lastActiveAt.getTime(), recent.getTime());
});

test('authenticateToken: junk/past expiry and junk claims fail closed with 401, never 500', async () => {
  const { user } = await signup('Torn Expiry');
  for (const expiresAt of [null, 'not-a-date', { evil: true }, ['x'], new Date(Date.now() - 1000), 0, '2999-01-01']) {
    const sid = await seedSession(user.id, { expiresAt });
    await assert401(authenticateToken(signAccessToken(user.id, sid)), `expiresAt=${String(expiresAt)}`);
  }
  // Revoked stays revoked whatever shape the stamp is.
  for (const revokedAt of [new Date(), 'yes', { at: 1 }]) {
    const sid = await seedSession(user.id, { revokedAt });
    await assert401(authenticateToken(signAccessToken(user.id, sid)), `revokedAt=${String(revokedAt)}`);
  }
  // Another user's session, and junk claims, are a clean 401.
  const other = await signup('Torn Other');
  const sid = await seedSession(other.user.id, {});
  await assert401(authenticateToken(signAccessToken(user.id, sid)), 'cross-user session');
  await assert401(authenticateToken(signAccessToken('not-an-id', sid)), 'junk sub');
  await assert401(authenticateToken(signAccessToken(user.id, 'not-an-id')), 'junk sid');
  await assert401(authenticateToken(signAccessToken(user.id, oid())), 'missing session');
  await assert401(authenticateToken(''), 'empty token');
  await assert401(authenticateToken(null), 'null token');
});

test('refresh: valid rotation exact, torn expiry/hash fields fail closed', async () => {
  const { user } = await signup('Torn Refresh');
  const secret = 'refresh-secret-1';
  const sid = await seedSession(user.id, { refreshHash: sha256(secret) });
  const rotated = await refresh(`${sid}.${secret}`);
  assert.ok(rotated.token && rotated.refreshToken.startsWith(`${sid}.`));
  assert.equal(rotated.user.id, user.id);
  // Replaying the rotated-out secret revokes (theft signal) — unchanged.
  await assert401(refresh(`${sid}.${secret}`), 'replayed refresh');

  for (const fields of [
    { expiresAt: null }, { expiresAt: 'not-a-date' }, { expiresAt: { evil: true } },
    { expiresAt: new Date(Date.now() - 1000) }, { revokedAt: 'yes' },
    // Stored string must not substring-match the presented hash.
    { previousRefreshHashes: sha256(secret) },
    { previousRefreshHashes: { includes: true } },
    { refreshHash: { evil: true } }, { refreshHash: 42 },
  ]) {
    const id = await seedSession(user.id, { refreshHash: sha256(secret), ...fields });
    await assert401(refresh(`${id}.${secret}`), JSON.stringify(Object.keys(fields)));
  }
  // Torn lastActiveAt/device on an otherwise valid refresh still works.
  const id2 = await seedSession(user.id, {
    refreshHash: sha256(secret), lastActiveAt: 'not-a-date', device: { evil: true },
  });
  const ok = await refresh(`${id2}.${secret}`);
  assert.equal(ok.user.id, user.id);

  // Two concurrent refreshes of one secret: exactly one rotation wins,
  // the loser is a clean 401 and does not revoke the winner's session.
  const id3 = await seedSession(user.id, { refreshHash: sha256(secret) });
  const settled = await Promise.allSettled([refresh(`${id3}.${secret}`), refresh(`${id3}.${secret}`)]);
  const won = settled.filter((s) => s.status === 'fulfilled');
  const lost = settled.filter((s) => s.status === 'rejected');
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  assert.equal(lost[0].reason?.status, 401);
  const again = await refresh(won[0].value.refreshToken);
  assert.equal(again.user.id, user.id);
});
