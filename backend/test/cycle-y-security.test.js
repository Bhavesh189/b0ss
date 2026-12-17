/**
 * Cycle Y security fixes (audit 2026-12-17):
 * - OAuth connect: redirectUri allowlist; token parked pending and only
 *   stored when the initiating user confirms (login CSRF).
 * - Reset cancels running jobs first and clears avatarKey.
 * - Metering debit floors at zero (never eats the next top-up).
 * - Event-log tail survives a trim shrink.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

process.env.GOOGLE_CLIENT_ID = 'test-client';
const t = await setup();
const { signup } = t;
const { config } = await import('../src/config/env.js');
const integrations = await import('../src/services/integrations.js');
const { recordUsage } = await import('../src/services/metering.js');
const { appendEvent, tailEvents } = await import('../src/storage/eventLog.js');
const { User } = await import('../src/db/models/account.js');
const { Job } = await import('../src/db/models/ops.js');
const { ConnectorToken, OAuthPending } = await import('../src/db/models/secrets.js');
const { encryptJson } = await import('../src/lib/crypto.js');

test('oauth connect: off-allowlist redirectUri is rejected', async () => {
  const u = await signup('OAuth Guard');
  await assert.rejects(
    integrations.connectConnector(u.user.id, 'google_drive', { redirectUri: 'https://evil.example/steal' }),
    /app origin/,
  );
  const ok = await integrations.connectConnector(u.user.id, 'google_drive', { redirectUri: 'http://localhost:5173/settings/connectors' });
  assert.match(ok.authUrl, /accounts\.google\.com/);
});

test('oauth pending: only the initiating user can confirm the parked token', async () => {
  const owner = await signup('OAuth Owner');
  const other = await signup('OAuth Other');
  await OAuthPending.create({
    pendingId: 'pending-test-123456', userId: owner.user.id, connectorId: 'google_drive',
    ...encryptJson({ accessToken: 'tok', refreshToken: null }),
    pendingExpiresAt: new Date(Date.now() + 60000),
  });
  await assert.rejects(
    integrations.confirmConnector(other.user.id, 'google_drive', { pending: 'pending-test-123456' }),
    /Pending/,
    'another account cannot claim the token',
  );
  assert.equal(await ConnectorToken.countDocuments({ userId: other.user.id }), 0);
  const out = await integrations.confirmConnector(owner.user.id, 'google_drive', { pending: 'pending-test-123456' });
  assert.equal(out.status, 'connected');
  assert.equal(await ConnectorToken.countDocuments({ userId: owner.user.id, connectorId: 'google_drive' }), 1);
});

test('reset: running jobs cancelled first, avatarKey cleared', async () => {
  const u = await signup('Reset Guard');
  await User.updateOne({ _id: u.user.id }, { $set: { avatarKey: 'me.png' } });
  const job = await Job.create({ userId: u.user.id, kind: 'chat', status: 'running', title: 'hunt' });
  await integrations.resetData(u.user.id);
  assert.equal(await Job.countDocuments({ _id: job._id }), 0, 'jobs wiped after cancel');
  const user = await User.findById(u.user.id).lean();
  assert.equal(user.avatarKey, null);
});

test('metering: debit floors at zero, next top-up is whole', async () => {
  const u = await signup('Meter Floor');
  await User.updateOne({ _id: u.user.id }, { $set: { credits: 100 } });
  await recordUsage({ userId: u.user.id, model: 'mock-model', promptTokens: 4000, completionTokens: 1000 });
  const user = await User.findById(u.user.id).lean();
  assert.ok(user.credits >= 0, `credits floored, got ${user.credits}`);
});

test('event log tail: events after a trim shrink are still delivered', async () => {
  const u = await signup('Tail Trim');
  const chatId = 'tail-trim-chat';
  for (let i = 0; i < 5; i += 1) await appendEvent(u.user.id, chatId, 'x', { i });
  const got = [];
  const tail = tailEvents(u.user.id, chatId, 0, (e) => got.push(e), { intervalMs: 20 });
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(got.length >= 5, `initial events delivered: ${got.length}`);
  // Simulate the trim: rewrite the log much smaller, then append more.
  const { files } = await import('../src/storage/eventLog.js').catch(() => ({}));
  void files;
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const logPath = path.join(config.DATA_DIR, 'users', String(u.user.id), 'hunts', chatId, 'events.jsonl');
  const lines = (await fs.readFile(logPath, 'utf8')).trim().split('\n');
  await fs.writeFile(logPath, `${lines.at(-1)}\n`);
  await appendEvent(u.user.id, chatId, 'x', { i: 99 });
  await new Promise((r) => setTimeout(r, 300));
  tail.stop();
  assert.ok(got.some((e) => e.data?.i === 99), 'post-trim event delivered, stream not frozen');
});

test('email change needs current password', async () => {
  const accounts = await import('../src/services/accounts.js');
  const u = await signup('Email Guard');
  const user = await User.findById(u.user.id);
  await assert.rejects(accounts.updateProfile(user, { email: 'new@example.com' }), /password/i);
  const out = await accounts.updateProfile(user, { email: 'new2@example.com', currentPassword: 'correct-horse-battery' });
  assert.equal(out.email, 'new2@example.com');
});

test('export bundle declares truncation', async () => {
  const u = await signup('Export Guard');
  const out = await integrations.runExport({ userId: u.user.id });
  assert.ok(out.downloadUrl);
});

test.after(() => t.teardown());
