/**
 * Cycle 17 Fix E — storage / 1 GB hardening:
 *  - owner-token lock with heartbeat: a slow writer is never broken,
 *    release never deletes another owner's lock, dead locks break;
 *  - corrupt graph/findings/collections quarantine + fail closed,
 *    bytes preserved, explicit recovery only, never empty-overwrite;
 *  - findings/graph/log read-modify-write serialised under parallel
 *    workers (no lost records, no rotation races);
 *  - evidence dedup + bounded retention + head/tail excerpt, quota
 *    without a tree walk;
 *  - path-secret canonicalisation + bounded/redacted provenance.
 * Filesystem + pure only; no Mongo, no live AI, no hunts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-cycle17-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore, getStore, userData } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const {
  canonicalizeTarget, templateSegment, sanitizeProvenance,
  withHuntGraph, loadGraph, graphPath, graphStorageStatus, recoverGraph,
  addNodeIn, ingestToolRound,
} = await import('../src/services/huntGraph.js');
const {
  recordFinding, recordObservation, listFindings, findingsPath,
  findingsStorageStatus, recoverFindings,
} = await import('../src/services/verification.js');
const {
  captureHttpEvidence, readEvidence, redactUrl, markEvidenceBound,
  evidenceStorageStatus, EVIDENCE_CAPS,
} = await import('../src/services/evidence.js');
const { appendHuntLog, appendHuntLogs, readHuntLog, huntLogFile, sanitizeHuntLogEntry } =
  await import('../src/services/huntLog.js');
const { assertQuota, usedBytes, invalidateQuotaCache } = await import('../src/storage/workspace.js');
const { isSecretPathSegment, redactUrlPathSecrets } = await import('../src/lib/redact.js');

const USER = '0123456789abcdef01234567';
let seq = 0;
const chat = () => `c17-chat-${++seq}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- lock

test('lock: slow writer heartbeats — never broken, contender queues then succeeds', async () => {
  const store = getStore();
  const file = store.userPath(USER, 'slow/graph.json');
  let contenderRanAt = null;
  const started = Date.now();
  const slow = store.withLock(file, async () => {
    // Lock file carries an owner token, not an empty marker.
    const info = JSON.parse(await fsp.readFile(`${file}.lock`, 'utf8'));
    assert.ok(info.token && info.pid === process.pid);
    await sleep(700); // >> staleMs below: old code broke this lock at 15s-scale
    return 'slow-done';
  }, { staleMs: 200, timeoutMs: 5000 });
  await sleep(50);
  const contender = store.withLock(file, async () => {
    contenderRanAt = Date.now() - started;
    return 'contender-done';
  }, { staleMs: 200, timeoutMs: 5000 });
  assert.equal(await slow, 'slow-done');
  assert.equal(await contender, 'contender-done');
  assert.ok(contenderRanAt >= 650, `contender waited for the slow writer (${contenderRanAt}ms)`);
});

test('lock: contention past timeout is retryable storage_busy, holder untouched', async () => {
  const store = getStore();
  const file = store.userPath(USER, 'busy/graph.json');
  const holder = store.withLock(file, () => sleep(600), { staleMs: 200, timeoutMs: 5000 });
  await sleep(50);
  await assert.rejects(
    store.withLock(file, async () => 'never', { staleMs: 200, timeoutMs: 250 }),
    (err) => err.code === 'storage_busy' && err.details?.retryable === true,
  );
  await holder;
  assert.equal(await store.withLock(file, async () => 'after'), 'after');
});

test('lock: release never deletes another owner lock; loss is reported', async () => {
  const store = getStore();
  const file = store.userPath(USER, 'lost/graph.json');
  await assert.rejects(
    store.withLock(file, async () => {
      // Simulate: we froze, our lock was broken, another owner took it.
      await fsp.writeFile(`${file}.lock`, JSON.stringify({ token: 'other-owner', pid: 999 }));
      return 'done';
    }, { staleMs: 5000, timeoutMs: 5000 }),
    (err) => err.code === 'storage_lock_lost',
  );
  const info = JSON.parse(await fsp.readFile(`${file}.lock`, 'utf8'));
  assert.equal(info.token, 'other-owner', "other owner's lock survived our release");
  await fsp.rm(`${file}.lock`, { force: true });
});

test('lock: dead owner lock (silent heartbeat) is broken; nested lock fails fast', async () => {
  const store = getStore();
  const file = store.userPath(USER, 'dead/graph.json');
  await store.ensureDir(path.dirname(file));
  await fsp.writeFile(`${file}.lock`, JSON.stringify({ token: 'dead', pid: 999999 }));
  const old = new Date(Date.now() - 60_000);
  await fsp.utimes(`${file}.lock`, old, old);
  assert.equal(
    await store.withLock(file, async () => 'recovered', { staleMs: 1000, timeoutMs: 3000 }),
    'recovered',
  );
  await assert.rejects(
    store.withLock(file, () => store.withLock(file, async () => 'nested')),
    (err) => err.code === 'storage_lock_nested',
  );
});

test('lock: stale tmp files from crashed writers are swept, fresh ones kept', async () => {
  const store = getStore();
  const file = store.userPath(USER, 'sweep/graph.json');
  await store.ensureDir(path.dirname(file));
  const staleTmp = `${file}.111.aaa.tmp`;
  const freshTmp = `${file}.222.bbb.tmp`;
  await fsp.writeFile(staleTmp, 'partial');
  await fsp.writeFile(freshTmp, 'partial');
  const old = new Date(Date.now() - 2 * 3_600_000);
  await fsp.utimes(staleTmp, old, old);
  await store.withLock(file, async () => {});
  for (let i = 0; i < 50 && fs.existsSync(staleTmp); i += 1) await sleep(20);
  assert.equal(fs.existsSync(staleTmp), false, 'stale tmp swept');
  assert.equal(fs.existsSync(freshTmp), true, 'fresh tmp (live writer) kept');
});

// ------------------------------------------------------------- corrupt

test('corrupt graph: quarantine preserves bytes, fails closed, explicit recovery', async () => {
  const chatId = chat();
  await withHuntGraph(USER, chatId, (g) => addNodeIn(g, {
    kind: 'fact', text: 'important hunt state', anchors: ['api.example.com'],
  }));
  const file = graphPath(USER, chatId);
  const corruptBytes = '{"assets": {"x": tru'; // torn write
  await fsp.writeFile(file, corruptBytes);

  await assert.rejects(loadGraph(USER, chatId), (err) => err.code === 'storage_corrupt');
  const status = await graphStorageStatus(USER, chatId);
  assert.equal(status.corrupt, true);
  assert.ok(status.quarantined.includes('.corrupt-'));
  const preserved = await fsp.readFile(path.join(path.dirname(file), status.quarantined), 'utf8');
  assert.equal(preserved, corruptBytes, 'original bytes preserved in quarantine');

  // Writes fail closed too — no empty graph overwrites the remains.
  await assert.rejects(
    withHuntGraph(USER, chatId, (g) => addNodeIn(g, { kind: 'fact', text: 'new', anchors: [] })),
    (err) => err.code === 'storage_corrupt',
  );
  assert.equal(fs.existsSync(file), false, 'no fresh graph.json silently created');

  // Explicit discard: fresh start allowed, quarantined bytes retained.
  await recoverGraph(USER, chatId, { action: 'discard' });
  const fresh = await loadGraph(USER, chatId);
  assert.deepEqual(Object.keys(fresh.nodes), []);
  assert.equal(fs.existsSync(path.join(path.dirname(file), status.quarantined)), true);
});

test('corrupt graph: restore puts quarantined bytes back (and re-quarantines on read)', async () => {
  const chatId = chat();
  const file = graphPath(USER, chatId);
  await getStore().ensureDir(path.dirname(file));
  await fsp.writeFile(file, 'not json at all');
  await assert.rejects(loadGraph(USER, chatId), (err) => err.code === 'storage_corrupt');
  await recoverGraph(USER, chatId, { action: 'restore' });
  assert.equal(await fsp.readFile(file, 'utf8'), 'not json at all');
  await assert.rejects(loadGraph(USER, chatId), (err) => err.code === 'storage_corrupt');
  await recoverGraph(USER, chatId, { action: 'discard' });
});

test('corrupt findings: never empty-overwritten; status visible; recovery explicit', async () => {
  const chatId = chat();
  await recordFinding(USER, chatId, {
    title: 'IDOR on orders', bugClass: 'idor', severity: 'high',
    target: 'https://api.example.com/orders/2', reproduction: 'steps', reproduced: true,
  });
  const file = getStore().userPath(USER, `workspace/${findingsPath(chatId)}`);
  await fsp.writeFile(file, '[{"id":"fnd_1",'); // torn
  await assert.rejects(listFindings(USER, chatId), (err) => err.code === 'storage_corrupt');
  await assert.rejects(
    recordFinding(USER, chatId, { title: 'second', reproduction: 's', reproduced: true }),
    (err) => err.code === 'storage_corrupt',
  );
  assert.equal(fs.existsSync(file), false, 'findings.json not recreated empty');
  const status = await findingsStorageStatus(USER, chatId);
  assert.equal(status.kind, 'findings');
  const preserved = await fsp.readFile(path.join(path.dirname(file), status.quarantined), 'utf8');
  assert.equal(preserved, '[{"id":"fnd_1",');
  await recoverFindings(USER, chatId, { action: 'discard' });
  await recordFinding(USER, chatId, { title: 'after recovery', reproduction: 's', reproduced: true });
  assert.equal((await listFindings(USER, chatId)).length, 1);
});

test('corrupt collection: quarantine + fail closed, clear() is explicit recovery', async () => {
  const goals = userData(USER).goals;
  await goals.insert({ id: 'g1', title: 'keep me' });
  const file = getStore().userPath(USER, 'goals.json');
  await fsp.writeFile(file, '{"items": [');
  await assert.rejects(goals.all(), (err) => err.code === 'storage_corrupt');
  await assert.rejects(goals.insert({ id: 'g2' }), (err) => err.code === 'storage_corrupt');
  assert.equal(fs.existsSync(file), false);
  await goals.clear();
  assert.deepEqual(await goals.all(), []);
  await goals.insert({ id: 'g3', title: 'fresh' });
  assert.equal((await goals.all()).length, 1);
});

test('shape-invalid documents quarantine too (array graph, object findings)', async () => {
  const chatId = chat();
  const gFile = graphPath(USER, chatId);
  await getStore().ensureDir(path.dirname(gFile));
  await fsp.writeFile(gFile, '[]');
  await assert.rejects(loadGraph(USER, chatId), (err) => err.code === 'storage_corrupt');
  await recoverGraph(USER, chatId, { action: 'discard' });

  const fFile = getStore().userPath(USER, `workspace/${findingsPath(chatId)}`);
  await getStore().ensureDir(path.dirname(fFile));
  await fsp.writeFile(fFile, '{"not":"an array"}');
  await assert.rejects(listFindings(USER, chatId), (err) => err.code === 'storage_corrupt');
  await recoverFindings(USER, chatId, { action: 'discard' });
});

// ------------------------------------------------------------ parallel

test('parallel findings: 20 findings + 10 observations, none lost', async () => {
  const chatId = chat();
  await Promise.all([
    ...Array.from({ length: 20 }, (_, i) => recordFinding(USER, chatId, {
      title: `finding ${i}`, bugClass: 'xss', severity: 'low',
      target: `https://api.example.com/p${i}`, reproduction: 'steps', reproduced: true,
    })),
    ...Array.from({ length: 10 }, (_, i) => recordObservation(USER, chatId, {
      text: `observation ${i}`, target: 'https://api.example.com/x',
    })),
  ]);
  const records = await listFindings(USER, chatId);
  assert.equal(records.filter((r) => r.kind === 'finding').length, 20);
  assert.equal(records.filter((r) => r.kind === 'observation').length, 10);
  assert.equal(new Set(records.map((r) => r.title)).size, 30);
});

test('parallel graph updates: counter increments serialise, no lost writes', async () => {
  const chatId = chat();
  await Promise.all(Array.from({ length: 20 }, () => withHuntGraph(USER, chatId, (g) => {
    g.counters.toolCalls += 1;
  })));
  const graph = await loadGraph(USER, chatId);
  assert.equal(graph.counters.toolCalls, 20);
});

test('unchanged graph is not rewritten (idempotent ingest, no-op mutator)', async () => {
  const chatId = chat();
  await ingestToolRound(USER, chatId, {
    roundId: 'r1', phase: 0,
    calls: [{ name: 'http_fetch', args: { url: 'https://api.example.com/users/2' }, ok: true }],
  });
  const file = graphPath(USER, chatId);
  const before = await fsp.stat(file);
  await sleep(30);
  const again = await ingestToolRound(USER, chatId, {
    roundId: 'r1', phase: 0,
    calls: [{ name: 'http_fetch', args: { url: 'https://api.example.com/users/2' }, ok: true }],
  });
  assert.equal(again.skippedDuplicateRound, true);
  await withHuntGraph(USER, chatId, () => 'read-only');
  const after = await fsp.stat(file);
  assert.equal(after.mtimeMs, before.mtimeMs, 'no whole-graph rewrite when nothing changed');
});

test('log concurrent: parallel appends + batches lose nothing, every line parses', async () => {
  const chatId = chat();
  await Promise.all([
    ...Array.from({ length: 50 }, (_, i) => appendHuntLog(USER, chatId, { kind: 'step', seq: i })),
    appendHuntLogs(USER, chatId, Array.from({ length: 20 }, (_, i) => ({ kind: 'batch', seq: 100 + i }))),
  ]);
  const lines = await readHuntLog(USER, chatId, { limit: 9999 });
  assert.equal(lines.length, 70);
  assert.equal(new Set(lines.map((l) => l.seq)).size, 70);
});

test('log rotation race: parallel appends at the rotation boundary lose nothing', async () => {
  const chatId = chat();
  const file = huntLogFile(USER, chatId);
  await getStore().ensureDir(path.dirname(file));
  // One valid line just under the 2 MB rotation bound.
  const pad = 'x'.repeat(1_999_500);
  await fsp.writeFile(file, `${JSON.stringify({ ts: 't', kind: 'prefill', pad })}\n`);
  await Promise.all(Array.from({ length: 20 }, (_, i) =>
    appendHuntLog(USER, chatId, { kind: 'step', seq: i })));
  const live = await getStore().readLines(file);
  const rotated = await getStore().readLines(`${file}.1`);
  const seqs = [...rotated, ...live].filter((l) => l.kind === 'step').map((l) => l.seq);
  assert.equal(new Set(seqs).size, 20, 'every append survived rotation exactly once');
  assert.ok(rotated.some((l) => l.kind === 'prefill'), 'prefill rotated, not overwritten');
});

// ---------------------------------------------------------- path secret

test('path secrets: canonicalisation templates credentials, keeps route words + ids', () => {
  const cases = [
    ['https://api.example.com/reset/abc123secret', '/reset/{secret}'],
    ['https://api.example.com/verify/123456', '/verify/{secret}'],
    ['https://api.example.com/password-reset/Xy9kQ2mZ8pL4', '/password-reset/{secret}'],
    ['https://api.example.com/magic/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart', '/magic/{secret}'],
    ['https://api.example.com/users/user@example.com/profile', '/users/{secret}/profile'],
    ['https://api.example.com/download/report.pdf', '/download/{secret}'],
    ['https://api.example.com/users/42/posts', '/users/{id}/posts'],
    ['https://api.example.com/oauth2callback', '/oauth2callback'],
    ['https://api.example.com/auth/login', '/auth/login'],
    ['https://api.example.com/settings/profile', '/settings/profile'],
  ];
  for (const [url, expected] of cases) {
    assert.equal(canonicalizeTarget(url).pathTemplate, expected, url);
    assert.ok(!canonicalizeTarget(url).key.includes('abc123secret'));
  }
  assert.equal(templateSegment('aB3dE5gH7jK9mN2p'), '{secret}', 'opaque mixed-case blob');
  assert.equal(isSecretPathSegment('abc123', 'reset'), true);
  assert.equal(isSecretPathSegment('login', 'auth'), false);
  // Query param names bounded + secret-shaped names templated.
  const many = canonicalizeTarget(
    `https://api.example.com/x?${Array.from({ length: 60 }, (_, i) => `p${i}=1`).join('&')}`,
  );
  assert.ok(many.params.length <= 32);
  const secretName = canonicalizeTarget('https://api.example.com/x?aB3dE5gH7jK9mN2pQ4rS=1&ok=2');
  assert.ok(secretName.params.includes('{param}') && !secretName.key.includes('aB3dE5gH'));
  // Segment count capped.
  const deep = canonicalizeTarget(`https://api.example.com/${'a/'.repeat(40)}end`);
  assert.ok(deep.pathTemplate.split('/').length <= 26);
});

test('path secrets: evidence/findings/log URLs mask path credentials, keep object ids', async () => {
  assert.equal(
    redactUrl('https://api.example.com/reset/abc123secret?token=zzz&ok=1'),
    'https://api.example.com/reset/{secret}?token=[redacted]&ok=1',
  );
  assert.equal(redactUrl('https://api.example.com/users/2'), 'https://api.example.com/users/2');
  assert.ok(!redactUrlPathSecrets('https://api.example.com/verify/998877').includes('998877'));

  const chatId = chat();
  const rec = await recordFinding(USER, chatId, {
    title: 'reset token leak', bugClass: 'auth', severity: 'high',
    target: 'https://api.example.com/reset/abc123secret', reproduction: 'steps', reproduced: true,
  });
  assert.ok(!rec.target.includes('abc123secret'), 'stored target has no path secret');

  const entry = sanitizeHuntLogEntry({
    kind: 'step', detail: 'fetched https://api.example.com/reset/abc123secret ok',
  });
  assert.ok(!JSON.stringify(entry).includes('abc123secret'), 'log line has no path secret');
});

test('provenance: allowlisted, capped, redacted — unbounded objects cannot persist', async () => {
  const prov = sanitizeProvenance({
    tool: 'http_fetch', roundId: 'r1', phase: 2, ok: true, argsHash: 'abcdef0123456789',
    password: 'hunter2secret', nested: { deep: 'x'.repeat(5000) },
    headers: { Authorization: 'Bearer abcdefghijklmnop' }, blob: 'y'.repeat(10000),
  }, { source: 'http_fetch' });
  assert.equal(prov.tool, 'http_fetch');
  assert.equal(prov.argsHash, 'abcdef0123456789');
  assert.ok(!JSON.stringify(prov).includes('hunter2secret'));
  assert.ok(!JSON.stringify(prov).includes('abcdefghijklmnop'));
  assert.ok(JSON.stringify(prov).length < 400);

  // The blind-gate fields a finding node records survive the allowlist —
  // as closed enums / booleans / capped ids, so a forged or unbounded
  // value cannot persist in their place.
  const finding = sanitizeProvenance({
    findingId: 'f_123', verificationClass: 'evidence-verified',
    evidenceBound: true, blindOutcome: 'passed',
  }, { source: 'verify_finding' });
  assert.equal(finding.findingId, 'f_123');
  assert.equal(finding.verificationClass, 'evidence-verified');
  assert.equal(finding.evidenceBound, true);
  assert.equal(finding.blindOutcome, 'passed');
  const candidate = sanitizeProvenance({
    verificationClass: 'evidence-candidate', evidenceBound: false, blindOutcome: 'failed',
  });
  assert.equal(candidate.verificationClass, 'evidence-candidate');
  assert.equal(candidate.evidenceBound, false, 'false is preserved, not dropped as falsy');
  assert.equal(candidate.blindOutcome, 'failed');
  const forged = sanitizeProvenance({
    findingId: `Bearer abcdefghijklmnop ${'x'.repeat(5000)}`,
    verificationClass: `evidence-verified ${'y'.repeat(5000)}`,
    evidenceBound: 'yes', blindOutcome: 'passed-hunter2secret',
  });
  assert.equal(forged.verificationClass, undefined, 'non-enum class dropped');
  assert.equal(forged.evidenceBound, undefined, 'non-boolean evidenceBound dropped');
  assert.equal(forged.blindOutcome, undefined, 'non-enum blind outcome dropped');
  assert.ok(forged.findingId.length <= 80 && !forged.findingId.includes('abcdefghijklmnop'),
    'findingId capped and redacted');

  const chatId = chat();
  await withHuntGraph(USER, chatId, (g) => addNodeIn(g, {
    kind: 'fact', text: 'saw Bearer abcdefghijklmnop in response', anchors: ['api.example.com'],
    provenance: { tool: 'http_fetch', secret: 'hunter2secret', huge: 'z'.repeat(5000) },
  }));
  const raw = await fsp.readFile(graphPath(USER, chatId), 'utf8');
  assert.ok(!raw.includes('hunter2secret') && !raw.includes('abcdefghijklmnop'));
  assert.ok(!raw.includes('z'.repeat(100)));
});

// ------------------------------------------------------------- evidence

test('evidence: identical captures dedupe; excerpt is head+tail bounded', async () => {
  const chatId = chat();
  const bigBody = `HEAD-${'a'.repeat(60000)}-TAIL`;
  const input = {
    request: { method: 'GET', url: 'https://api.example.com/users/2', headers: {}, body: '' },
    response: { status: 200, headers: {}, body: bigBody },
    tool: 'http_fetch', actor: 'A',
  };
  const first = await captureHttpEvidence(USER, chatId, input);
  const second = await captureHttpEvidence(USER, chatId, input);
  assert.equal(second.id, first.id);
  assert.equal(second.deduped, true);
  const status = await evidenceStorageStatus(USER, chatId);
  assert.equal(status.files, 1, 'one artefact on disk, not two');
  const { evidence, hashOk } = await readEvidence(USER, chatId, first);
  assert.equal(hashOk, true);
  assert.ok(evidence.response.body.text.length <= EVIDENCE_CAPS.bodyChars + 64);
  assert.ok(evidence.response.body.text.startsWith('HEAD-'));
  assert.ok(evidence.response.body.text.endsWith('-TAIL'));
  assert.equal(evidence.response.body.truncated, true);
  assert.equal(evidence.response.body.bytes, Buffer.byteLength(bigBody));
});

test('evidence dedup: same bytes, different tool/actor are distinct artefacts', async () => {
  const chatId = chat();
  const base = {
    request: { method: 'GET', url: 'https://api.example.com/orders/2', headers: {}, body: '' },
    response: { status: 200, headers: {}, body: '{"owner":"A"}' },
  };
  const fetchA = await captureHttpEvidence(USER, chatId, { ...base, tool: 'http_fetch', actor: 'A' });
  const control = await captureHttpEvidence(USER, chatId, { ...base, tool: 'blind-control', actor: 'unauth' });
  const retest = await captureHttpEvidence(USER, chatId, { ...base, tool: 'retest', actor: 'A' });
  const fetchB = await captureHttpEvidence(USER, chatId, { ...base, tool: 'http_fetch', actor: 'B' });
  assert.equal(new Set([fetchA.id, control.id, retest.id, fetchB.id]).size, 4,
    'retest/blind/actor captures never dedupe into the fetch artefact');
  const again = await captureHttpEvidence(USER, chatId, { ...base, tool: 'http_fetch', actor: 'A' });
  assert.equal(again.id, fetchA.id, 'true duplicate still dedupes');
});

test('evidence retention: oldest unbound evicts; all-protected fails visibly', async () => {
  const chatId = chat();
  const dir = getStore().userPath(USER, `workspace/evidence/${chatId}/http`);
  await getStore().ensureDir(dir);
  // Seed a full index (400) of unbound fetch artefacts.
  const entries = Array.from({ length: 400 }, (_, i) => ({
    id: `ev_seed${i}`, hash: `hash${i}`, bytes: 100,
    at: new Date(Date.now() + i).toISOString(), tool: 'http_fetch', bound: false,
  }));
  await getStore().writeJsonFile(path.join(dir, 'index.json'), { version: 1, entries });
  const ref = await captureHttpEvidence(USER, chatId, {
    request: { method: 'GET', url: 'https://api.example.com/new', headers: {}, body: '' },
    response: { status: 200, headers: {}, body: 'ok' }, tool: 'http_fetch',
  });
  const status = await evidenceStorageStatus(USER, chatId);
  assert.equal(status.files, 400, 'retention bound holds');
  const index = JSON.parse(await fsp.readFile(path.join(dir, 'index.json'), 'utf8'));
  assert.ok(!index.entries.some((e) => e.id === 'ev_seed0'), 'oldest unbound evicted');
  assert.ok(index.entries.some((e) => e.id === ref.id));

  // Mark everything bound/protected: next capture refuses, never evicts proof.
  await markEvidenceBound(USER, chatId, index.entries.map((e) => e.id));
  await assert.rejects(
    captureHttpEvidence(USER, chatId, {
      request: { method: 'GET', url: 'https://api.example.com/other', headers: {}, body: '' },
      response: { status: 200, headers: {}, body: 'different' }, tool: 'http_fetch',
    }),
    (err) => err.code === 'file_too_large',
  );
});

test('evidence: corrupt artefact quarantines and reports, never silently missing', async () => {
  const chatId = chat();
  const ref = await captureHttpEvidence(USER, chatId, {
    request: { method: 'GET', url: 'https://api.example.com/x', headers: {}, body: '' },
    response: { status: 200, headers: {}, body: 'ok' }, tool: 'http_fetch',
  });
  const file = getStore().userPath(USER, `workspace/evidence/${chatId}/http/${ref.id}.json`);
  await fsp.writeFile(file, '{"id": torn');
  const result = await readEvidence(USER, chatId, ref);
  assert.equal(result.ok, false);
  assert.equal(result.corrupt, true);
  assert.ok(result.quarantine.quarantined.includes('.corrupt-'));
  assert.equal(fs.existsSync(file), false, 'corrupt artefact moved aside, not overwritten');
});

test('event log: torn seq file recovers from tail; retention bounds growth', async () => {
  const { appendEvent, readEvents, lastSeq } = await import('../src/storage/eventLog.js');
  const chatId = chat();
  await appendEvent(USER, chatId, 'status', { n: 1 });
  await appendEvent(USER, chatId, 'status', { n: 2 });
  const seqFile = getStore().userPath(USER, `hunts/${chatId}/events.seq`);
  await fsp.writeFile(seqFile, 'garbage-torn');
  const third = await appendEvent(USER, chatId, 'status', { n: 3 });
  assert.equal(third.seq, 3, 'seq recovered from log tail, not reset to 1');
  assert.equal(await lastSeq(USER, chatId), 3);
  // Retention: tiny cap in test, newest events kept with seq intact.
  for (let i = 0; i < 10; i += 1) {
    await appendEvent(USER, chatId, 'delta', { pad: 'x'.repeat(200) }, {}, { maxBytes: 1000, keepEvents: 3 });
  }
  const events = await readEvents(USER, chatId, 0);
  assert.ok(events.length <= 4, `bounded (${events.length})`);
  assert.equal(events.at(-1).seq, 13);
});

test('quota: cached counter — no tree walk per check, invalidation re-walks', async () => {
  invalidateQuotaCache(USER);
  const first = await usedBytes(USER);
  assert.ok(first > 0);
  // A file written behind the cache's back is invisible until TTL/invalidate:
  // that is the point (no walk per fetch); drift corrects on re-walk.
  const big = getStore().userPath(USER, 'workspace/big.bin');
  await getStore().ensureDir(path.dirname(big));
  await fsp.writeFile(big, Buffer.alloc(1024 * 1024));
  assert.equal(await usedBytes(USER), first, 'cached, no walk');
  await assertQuota(USER, 1024); // served from cache
  invalidateQuotaCache(USER);
  assert.ok((await usedBytes(USER)) >= first + 1024 * 1024, 're-walk sees the file');
  await fsp.rm(big, { force: true });
  invalidateQuotaCache(USER);
});
