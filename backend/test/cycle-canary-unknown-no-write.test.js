/** OOB canary receiver is unauthenticated by necessity, so an unknown
 * token must cost a read, never a write. Before this fix every
 * well-formed unknown-token hit took the registry lock and rewrote
 * (tmp + fsync + rename) the whole canaries.json — anyone could make
 * the 1 GB VM churn disk and queue real blind-bug hits behind junk
 * writes, at the global rate limit, forever. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-canary-nowrite-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');
const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const { createCanary, recordCanaryHit, listCanaries, CANARY_LIMITS } = await import('../src/services/oobCanary.js');
const USER = '0123456789abcdef01234567';
const registryFile = path.join(tmpDir, 'data', 'system', 'canaries.json');
const inode = () => fs.statSync(registryFile).ino;

test('unknown token with no registry creates no file', async () => {
  assert.equal(await recordCanaryHit('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', {}), false);
  assert.equal(fs.existsSync(registryFile), false, 'junk hit must not create the registry');
});

test('unknown and expired token hits never rewrite the registry', async () => {
  const made = await createCanary(USER, 'chat-1', { label: 'ssrf-avatar' });
  const before = inode();
  for (let i = 0; i < 5; i++) {
    assert.equal(await recordCanaryHit(`unknown-token-${i}-AAAAAAAAAAAAAAAA`, { sourceIp: '203.0.113.9' }), false);
  }
  assert.equal(inode(), before, 'unknown hits are read-only');

  const old = await createCanary(USER, 'chat-old', { label: 'old', now: Date.now() - CANARY_LIMITS.ttlMs - 1000 });
  const oldToken = old.url.split('/canary/')[1];
  const afterCreate = inode();
  assert.equal(await recordCanaryHit(oldToken, {}), false, 'expired canary is dead');
  assert.equal(inode(), afterCreate, 'expired hit is read-only too');
  assert.equal((await listCanaries(USER, 'chat-old')).length, 0);

  // The real token still records exactly as before.
  const token = made.url.split('/canary/')[1];
  assert.equal(await recordCanaryHit(token, { method: 'GET', userAgent: 'curl/8' }), true);
  const mine = await listCanaries(USER, 'chat-1');
  assert.equal(mine[0].hitCount, 1);
  assert.equal(mine[0].hits[0].userAgent, 'curl/8');
});
