/**
 * Non-stop cycle — backend approval rows must read junk-safe at source.
 * The frontend secure-card view coerces before render, but toApproval
 * passed the stored row raw into the event stream, approvals list and
 * decide response: object title/description/reason reached clients as
 * stored, a path-like id/chatId/vaultId went into routes as-is, junk
 * status hid a pending card as already answered, string fields /
 * allowedHosts broke the vault card shape, and unbounded agent-written
 * title/description bloated every replay. Mapper now applies the same
 * caps/tokens the card view enforces; valid rows keep exact shapes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-approval-junk-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore, getStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));
const { toApproval, listApprovals } = await import('../src/services/agentCore.js');

const USER = '0123456789abcdef01234567';
const OLD = '2026-12-17T00:00:00.000Z';

const validApproval = {
  id: 'apr_ok', chatId: 'chat_1', title: 'Submit report?', description: 'Send it',
  action: 'platform.submit', status: 'pending', createdAt: OLD, decidedAt: null, reason: null,
};
const validConnect = {
  ...validApproval, id: 'apr_c', action: 'armory.connect',
  platform: 'bugcrowd', platformName: 'Bugcrowd', needsGoogle: true,
};
const validVault = {
  ...validApproval, id: 'apr_v', action: 'vault.provide', vaultId: 'vlt_1',
  fields: ['username', 'password'], allowedHosts: ['app.example.com', '*.example.com'],
};

test('toApproval: valid rows exact, junk fields coerce like the card view', () => {
  assert.deepEqual(toApproval(validApproval), { ...validApproval, kind: 'approval' });
  assert.deepEqual(toApproval(validConnect), { ...validConnect, kind: 'connect' });
  assert.deepEqual(toApproval(validVault), { ...validVault, kind: 'vault' });

  const junk = toApproval({
    id: '../etc', chatId: { c: 1 }, title: { evil: true }, description: ['x'],
    action: 'Bad Action!', status: 'whatever', createdAt: 'junk', decidedAt: { d: 1 },
    reason: { r: 1 },
  });
  assert.deepEqual(junk, {
    id: '', chatId: null, title: '', description: '', action: null, kind: 'approval',
    status: 'pending', createdAt: null, decidedAt: null, reason: null,
  });

  const long = toApproval({
    ...validApproval, title: 't'.repeat(5000), description: 'd'.repeat(5000),
    reason: 'r'.repeat(5000), status: 'approved',
  });
  assert.equal(long.title.length, 300);
  assert.equal(long.description.length, 400);
  assert.equal(long.reason.length, 500);
  assert.equal(long.status, 'approved');
  assert.equal(toApproval(null).status, 'pending');
  assert.equal(toApproval('junk').kind, 'approval');
});

test('toApproval: connect/vault extras coerce, junk never widens scope', () => {
  const connect = toApproval({
    ...validConnect, platform: 'Bad Platform!', platformName: { n: 1 }, needsGoogle: 'yes',
  });
  assert.equal(connect.kind, 'connect');
  assert.equal(connect.platform, '');
  assert.equal(connect.platformName, '');
  assert.equal(connect.needsGoogle, true);

  const vault = toApproval({
    ...validVault, vaultId: 'a/b', fields: 'username',
    allowedHosts: 'app.example.com',
  });
  assert.equal(vault.kind, 'vault');
  assert.equal(vault.vaultId, null);
  assert.deepEqual(vault.fields, ['username', 'password']);
  assert.deepEqual(vault.allowedHosts, []);

  const messy = toApproval({
    ...validVault,
    fields: ['username', 'username', '__proto__', 'constructor', '', { f: 1 }, 'apiKey'],
    allowedHosts: ['APP.example.com', 'app.example.com', 'https://evil.example/x', '*', 'ok.example.org'],
  });
  assert.deepEqual(messy.fields, ['username', 'apiKey']);
  assert.deepEqual(messy.allowedHosts, ['app.example.com', 'ok.example.org']);
});

test('listApprovals: torn rows never blank the list', async () => {
  const file = getStore().userPath(USER, 'approvals.json');
  await getStore().ensureDir(path.dirname(file));
  await fsp.writeFile(file, JSON.stringify({ items: [validApproval, null, 'junk', { ...validVault, title: { x: 1 } }] }));
  const page = await listApprovals(USER, { limit: '10' });
  assert.equal(page.items.length, 2);
  for (const item of page.items) {
    assert.equal(typeof item.title, 'string');
    assert.match(item.id, /^[A-Za-z0-9_-]{1,80}$/);
  }
});

test('toApproval: junk fuzz never throws, output always card-shaped', () => {
  const junk = [null, undefined, 0, 'x', [], {}, { x: 1 }, true, NaN, () => {}];
  let seed = 42;
  const pick = () => junk[(seed = (seed * 1103515245 + 12345) % 2147483648) % junk.length];
  for (let i = 0; i < 3000; i += 1) {
    const out = toApproval({
      id: pick(), chatId: pick(), title: pick(), description: pick(), action: pick(),
      status: pick(), createdAt: pick(), decidedAt: pick(), reason: pick(),
      platform: pick(), platformName: pick(), needsGoogle: pick(),
      vaultId: pick(), fields: pick(), allowedHosts: pick(),
    });
    assert.equal(typeof out.title, 'string');
    assert.ok(out.title.length <= 300 && out.description.length <= 400);
    assert.ok(['pending', 'approved', 'denied', 'superseded'].includes(out.status));
    assert.ok(['approval', 'connect', 'vault'].includes(out.kind));
    if (out.kind === 'vault') {
      assert.ok(Array.isArray(out.fields) && out.fields.length <= 10);
      assert.ok(Array.isArray(out.allowedHosts) && out.allowedHosts.length <= 20);
    }
  }
});
