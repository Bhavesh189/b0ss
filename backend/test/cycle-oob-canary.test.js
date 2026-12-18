/** OOB canary: mint/check, hash-only storage, receiver route with no
 * token oracle, expiry/caps, owner isolation. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-canary-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');
const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const { createCanary, recordCanaryHit, listCanaries, CANARY_LIMITS } = await import('../src/services/oobCanary.js');
const USER = '0123456789abcdef01234567';
const OTHER = 'aaaaaaaaaaaaaaaaaaaaaaaa';

test('create -> hit -> check, token never stored raw', async () => {
  const made = await createCanary(USER, 'chat-1', { label: 'ssrf-avatar' });
  assert.match(made.url, /\/canary\/[A-Za-z0-9_-]{32}$/);
  const token = made.url.split('/canary/')[1];
  const registry = fs.readFileSync(path.join(tmpDir, 'data', 'system', 'canaries.json'), 'utf8');
  assert.ok(!registry.includes(token), 'raw token not at rest');

  assert.equal(await recordCanaryHit(token, {
    method: 'GET', suffix: '/x', queryKeys: ['a'], userAgent: 'curl/8', sourceIp: '203.0.113.9',
  }), true);
  const mine = await listCanaries(USER, 'chat-1');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].hitCount, 1);
  assert.equal(mine[0].hits[0].userAgent, 'curl/8');
  assert.ok(mine[0].hits[0].sourceTag, 'source tagged');
  assert.ok(!JSON.stringify(mine).includes('203.0.113.9'), 'raw IP never stored');
  // Owner isolation: other user / other chat see nothing.
  assert.equal((await listCanaries(OTHER, 'chat-1')).length, 0);
  assert.equal((await listCanaries(USER, 'chat-2')).length, 0);
  assert.equal((await listCanaries(USER, 'chat-1', { label: 'nope' })).length, 0);
});

test('unknown/expired tokens record nothing; caps hold', async () => {
  assert.equal(await recordCanaryHit('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', {}), false);
  assert.equal(await recordCanaryHit('../../etc/passwd', {}), false);
  const old = await createCanary(USER, 'chat-old', { label: 'old', now: Date.now() - CANARY_LIMITS.ttlMs - 1000 });
  const token = old.url.split('/canary/')[1];
  assert.equal(await recordCanaryHit(token, {}), false, 'expired canary is dead');
  assert.equal((await listCanaries(USER, 'chat-old')).length, 0);
});

test('receiver route: same answer known vs unknown, hit recorded', async () => {
  const { createApp } = await import('../src/app.js');
  const app = createApp();
  const made = await createCanary(USER, 'chat-route', { label: 'xxe-doc' });
  const token = made.url.split('/canary/')[1];
  const hit = await request(app).get(`/v1/canary/${token}/extra?probe=1`)
    .set('User-Agent', 'Java/17');
  assert.equal(hit.status, 200);
  assert.deepEqual(hit.body, { ok: true });
  const unknown = await request(app).get('/v1/canary/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  assert.equal(unknown.status, 200);
  assert.deepEqual(unknown.body, hit.body, 'no token oracle');
  const mine = await listCanaries(USER, 'chat-route');
  assert.equal(mine[0].hitCount, 1);
  assert.equal(mine[0].hits[0].suffix, '/extra');
  assert.deepEqual(mine[0].hits[0].queryKeys, ['probe'], 'keys only, values dropped');
});

test('tool wiring: oob_canary registered for injection/api workers', async () => {
  const { buildTools, WORKER_TOOL_ALLOWLISTS, TARGET_FACING_TOOLS } = await import('../src/services/tools.js');
  const tools = buildTools({ userId: USER, chatId: 'chat-1' });
  const tool = tools.find((t) => t.name === 'oob_canary');
  assert.ok(tool);
  assert.ok(WORKER_TOOL_ALLOWLISTS.injection.includes('oob_canary'));
  assert.ok(WORKER_TOOL_ALLOWLISTS.api.includes('oob_canary'));
  assert.equal(TARGET_FACING_TOOLS.has('oob_canary'), false, 'minting/checking touches no target');
  const created = await tool.handler({ action: 'create', label: 'blind-xss-comment' });
  assert.match(created.url, /\/canary\//);
  const checked = await tool.handler({ action: 'check', label: 'blind-xss-comment' });
  assert.equal(checked.canaries.length, 1);
  assert.equal(checked.hitCount, 0);
});
