/** Differential batch sweep: template dedupe, ordering, brake stop,
 * scope-refusal handling, hint ranking, real differential integration. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-sweep-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');
const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const { planBatchSweep, runBatchSweep, rankSweepResult } = await import('../src/services/differentialBatch.js');

test('plan: dedupe by template, object routes first, caps + refusals', () => {
  const plan = planBatchSweep([
    'https://app.example.com/api/health',
    'https://app.example.com/api/users/1',
    'https://app.example.com/api/users/2',
    { url: 'https://app.example.com/api/orders/9', ownerActor: 'A', sensitivity: 'private' },
    { url: 'https://app.example.com/api/users/1', method: 'DELETE' },
    'not a url',
    'ftp://app.example.com/x',
  ]);
  assert.deepEqual(plan.entries.map((e) => e.template),
    ['/api/orders/{orderId}', '/api/users/{userId}', '/api/health']);
  assert.equal(plan.entries[0].ownerActor, 'A');
  const reasons = plan.skipped.map((s) => s.reason);
  assert.ok(reasons.some((r) => r.startsWith('duplicate-template')));
  assert.ok(reasons.some((r) => r.startsWith('state-changing-method')));
  assert.ok(reasons.includes('invalid-url'));
  assert.ok(reasons.includes('non-http'));

  const many = Array.from({ length: 30 }, (_, i) => `https://app.example.com/api/things/${i}/sub${i}`);
  const capped = planBatchSweep(many, { maxTargets: 99 });
  assert.equal(capped.entries.length, 20, 'hard cap 20 even when asked for more');
  assert.ok(capped.skipped.some((s) => s.reason.startsWith('over-target-cap')));
});

test('rank: unauth hint and leak cell outrank the rest', () => {
  assert.equal(rankSweepResult({ hints: [{ kind: 'unauthenticated-access' }] }), 0);
  assert.equal(rankSweepResult({ hints: [], authz: { cells: [{ state: 'leak' }] } }), 0);
  assert.equal(rankSweepResult({ hints: [{ kind: 'possible-broken-access-control' }] }), 1);
  assert.equal(rankSweepResult({ hints: [] }), 9);
});

const fakeOut = (over = {}) => ({
  cached: false, requestsMade: 3, hints: [], evidenceRefs: [],
  results: [{ label: 'A', status: 200 }, { label: 'unauth', status: 401 }, { label: 'B', status: 403 }],
  authz: { cells: [] }, warnings: [], ...over,
});

test('sweep: brake signal stops the list, remaining untested', async () => {
  let calls = 0;
  const out = await runBatchSweep('u', 'c', {
    targets: ['https://a.example.com/api/users/1', 'https://a.example.com/api/orders/2', 'https://a.example.com/api/wallets/3'],
    runOne: async () => {
      calls += 1;
      return calls === 2
        ? fakeOut({ results: [{ label: 'A', status: 429, errorKind: 'rate-limited' }] })
        : fakeOut();
    },
  });
  assert.equal(calls, 2, 'third target never attempted after 429');
  assert.match(out.stoppedReason, /noise-brake/);
  assert.equal(out.untested, 1);
});

test('sweep: scope refusal recorded, sweep continues; ranking applied', async () => {
  const out = await runBatchSweep('u', 'c', {
    targets: [
      'https://a.example.com/api/health',
      'https://outside.example.net/api/users/1',
      'https://a.example.com/api/users/7',
    ],
    runOne: async (entry) => {
      if (entry.host === 'outside.example.net') {
        const err = new Error('out of scope'); err.code = 'forbidden'; throw err;
      }
      if (entry.template.includes('users')) {
        return fakeOut({ hints: [{ kind: 'possible-broken-access-control', detail: 'x' }] });
      }
      return fakeOut();
    },
  });
  assert.equal(out.tested, 2);
  assert.equal(out.refused, 1);
  assert.equal(out.results[0].template, '/api/users/{userId}', 'hint ranked first');
  assert.equal(out.hintCount, 1);
  assert.match(out.note, /NOT findings/);
});

test('sweep integration: real differential, jars/evidence/matrix path', async () => {
  const calls = [];
  const transport = async (url, opts) => {
    calls.push(url);
    const cookie = opts.headers.Cookie ?? opts.headers.cookie ?? '';
    if (cookie.includes('sessA') || cookie.includes('sessB')) {
      return { status: 200, headers: {}, body: JSON.stringify({ id: 7, email: 'a@example.com', balance: 10 }) };
    }
    return { status: 401, headers: {}, body: '{"error":"login"}' };
  };
  const out = await runBatchSweep('0123456789abcdef01234567', 'sweep-chat-1', {
    targets: [
      { url: 'https://app.example.com/api/users/7', ownerActor: 'A', sensitivity: 'private' },
      'https://app.example.com/api/users/8',
    ],
    actors: [
      { label: 'unauth' },
      { label: 'A', headers: { Cookie: 'session=sessA' } },
      { label: 'B', headers: { Cookie: 'session=sessB' } },
    ],
    assertScope: async (url) => {
      if (new URL(url).hostname !== 'app.example.com') {
        const err = new Error('out of scope'); err.code = 'forbidden'; throw err;
      }
    },
    transport,
  });
  assert.equal(out.planned, 1, 'users/8 deduped into users/{userId}');
  assert.equal(out.tested, 1);
  assert.ok(out.results[0].hints.some((h) => h.kind === 'possible-broken-access-control'));
  assert.ok(out.results[0].evidenceRefs.length >= 2, 'evidence captured per actor');
  assert.ok(calls.every((u) => new URL(u).hostname === 'app.example.com'));
});

test('tool wiring: differential_sweep registered + browse-gated', async () => {
  const { buildTools, TARGET_FACING_TOOLS, WORKER_TOOL_ALLOWLISTS } = await import('../src/services/tools.js');
  const tools = buildTools({ userId: 'u1', chatId: 'c1' });
  assert.ok(tools.some((t) => t.name === 'differential_sweep'));
  assert.ok(TARGET_FACING_TOOLS.has('differential_sweep'));
  assert.ok(WORKER_TOOL_ALLOWLISTS.auth.includes('differential_sweep'));
  assert.ok(WORKER_TOOL_ALLOWLISTS.api.includes('differential_sweep'));
  const { browseGateBlocksTool } = await import('../src/services/huntBrowse.js');
  assert.equal(browseGateBlocksTool('differential_sweep', {}), true);
  const { isCacheableCall } = await import('../src/services/brakes.js');
  assert.equal(isCacheableCall('differential_sweep', {}), false, 'evidence-producing sweep never cached');
});
