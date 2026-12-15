/**
 * Evidence-bound findings (architecture upgrade worker 1): redacted hashed
 * artefacts, verified gate, scope-checked retest, fingerprint dedup,
 * canonical counting, verification.js integration. Filesystem + pure only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-evidence-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const {
  redactHeaders, redactUrl, redactBody, captureHttpEvidence, readEvidence,
  findingFingerprint, dedupeFindings, assessVerifiedGate, performRetest,
  countFindings, isEvidenceBoundVerified,
} = await import('../src/services/evidence.js');
const { recordFinding, listFindings, findingReportSection } = await import('../src/services/verification.js');

const USER = '0123456789abcdef01234567';
let chatSeq = 0;
const chat = () => `evidence-chat-${++chatSeq}`;

test('redaction: credential headers, URL secrets and body fields never survive', () => {
  const headers = redactHeaders({
    Authorization: 'Bearer abcdefghijklmnop',
    Cookie: 'session=supersecretvalue',
    'X-Api-Key': 'key-123456789',
    'Content-Type': 'application/json',
  });
  assert.equal(headers.authorization, '[redacted]');
  assert.equal(headers.cookie, '[redacted]');
  assert.equal(headers['x-api-key'], '[redacted]');
  assert.equal(headers['content-type'], 'application/json');
  const url = redactUrl('https://user:pass1234@api.example.com/x?token=abc123456&ok=1');
  assert.ok(!url.includes('pass1234') && !url.includes('abc123456'));
  assert.ok(url.includes('ok=1'));
  const body = redactBody('{"username":"a","password":"hunter2secret"}');
  assert.ok(!body.includes('hunter2secret'));
});

test('capture: artefact persisted redacted + hashed, ref is small, hash verifies', async () => {
  const chatId = chat();
  const ref = await captureHttpEvidence(USER, chatId, {
    request: { method: 'GET', url: 'https://api.example.com/users/2', headers: { Authorization: 'Bearer secrettoken123' } },
    response: { status: 200, headers: { 'Set-Cookie': 's=abc' }, body: '{"id":2,"email":"a@example.com"}' },
    tool: 'http_fetch', actor: 'B',
  });
  assert.match(ref.id, /^ev_/);
  assert.equal(ref.status, 200);
  assert.ok(ref.hash);
  const { ok, evidence, hashOk } = await readEvidence(USER, chatId, ref);
  assert.equal(ok, true);
  assert.equal(hashOk, true);
  const onDisk = JSON.stringify(evidence);
  assert.ok(!onDisk.includes('secrettoken123'), 'credential not on disk');
  assert.equal(evidence.request.headers.authorization, '[redacted]');
  assert.equal(evidence.response.headers['set-cookie'], '[redacted]');
});

test('gate: steps + evidence + scope-checked reproduced retest, all required', () => {
  const ref = { id: 'ev_1', hash: 'abc' };
  assert.deepEqual(assessVerifiedGate({}).missing, ['reproduction-steps', 'evidence', 'retest']);
  assert.equal(assessVerifiedGate({ reproduction: 'GET /x as B', evidenceRefs: [ref], retest: { scopeChecked: false, outcome: 'reproduced' } }).ok, false);
  assert.equal(assessVerifiedGate({ reproduction: 'GET /x as B', evidenceRefs: [ref], retest: { scopeChecked: true, outcome: 'not-reproduced' } }).ok, false);
  assert.equal(assessVerifiedGate({ reproduction: 'GET /x as B', evidenceRefs: [ref], retest: { scopeChecked: true, outcome: 'reproduced' } }).ok, true);
});

test('retest: scope checked before replay, outcome + evidence recorded', async () => {
  const chatId = chat();
  const order = [];
  const retest = await performRetest(USER, chatId, {
    request: { method: 'GET', url: 'https://api.example.com/users/2', headers: { Authorization: 'Bearer secrettoken123' } },
    expect: { status: 200, bodyContains: 'a@example.com' },
    actor: 'B',
    assertScope: async () => { order.push('scope'); },
    transport: async () => { order.push('fetch'); return { status: 200, headers: {}, body: '{"email":"a@example.com"}' }; },
  });
  assert.deepEqual(order, ['scope', 'fetch']);
  assert.equal(retest.outcome, 'reproduced');
  assert.equal(retest.scopeChecked, true);
  assert.ok(retest.evidenceRef?.id);

  await assert.rejects(
    performRetest(USER, chatId, {
      request: { url: 'https://outside.example.net/x' },
      assertScope: async () => { throw new Error('not in scope'); },
      transport: async () => { throw new Error('must never be called'); },
    }),
    /not in scope/,
  );
});

test('fingerprint: templated target dedupes, different bug class does not', () => {
  const a = findingFingerprint({ bugClass: 'idor-access-control', target: 'https://api.example.com/users/2' });
  const b = findingFingerprint({ bugClass: 'IDOR Access Control', target: 'https://api.example.com/users/99' });
  const c = findingFingerprint({ bugClass: 'xss', target: 'https://api.example.com/users/2' });
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('counting: evidence-bound vs legacy verified, deduped uniques', () => {
  const records = [
    { id: '1', kind: 'finding', status: 'verified', bugClass: 'idor', target: 'https://api.example.com/users/2', evidenceRefs: [{ id: 'ev_1', hash: 'h' }], retest: { scopeChecked: true, outcome: 'reproduced' } },
    { id: '2', kind: 'finding', status: 'verified', bugClass: 'idor', target: 'https://api.example.com/users/3' },
    { id: '3', kind: 'finding', status: 'verified', bugClass: 'xss', target: 'https://api.example.com/search' },
    { id: '4', kind: 'observation', status: 'unverified' },
  ];
  const counts = countFindings(records);
  assert.equal(counts.verified, 3);
  assert.equal(counts.evidenceBoundVerified, 1);
  assert.equal(counts.legacyVerified, 2);
  assert.equal(counts.uniqueFindings, 2, 'the two IDOR records are one bug');
  assert.equal(counts.uniqueVerified, 2);
  assert.equal(isEvidenceBoundVerified(records[0]), true);
  assert.equal(dedupeFindings(records)[0].id, '1', 'strongest record kept');
});

test('verification integration: legacy path unchanged, evidence path gated + deduped', async () => {
  const chatId = chat();
  const legacy = await recordFinding(USER, chatId, {
    title: 'Legacy XSS', bugClass: 'xss', target: 'https://api.example.com/search',
    reproduction: 'GET /search?q=<script> reflects', reproduced: true,
  });
  assert.equal(legacy.status, 'verified');
  assert.equal(legacy.fingerprint, undefined, 'legacy record shape unchanged');

  // Evidence claimed but retest missing: must NOT verify.
  const ref = await captureHttpEvidence(USER, chatId, {
    request: { method: 'GET', url: 'https://api.example.com/users/2' },
    response: { status: 200, body: '{"id":2}' },
  });
  const claimed = await recordFinding(USER, chatId, {
    title: 'IDOR on users', bugClass: 'idor-access-control', target: 'https://api.example.com/users/2',
    reproduction: 'GET /users/2 as B returns A data', reproduced: true, evidenceRefs: [ref],
  });
  assert.equal(claimed.status, 'unverified');
  assert.deepEqual(claimed.gateMissing, ['retest']);

  // Same bug re-recorded with a passing retest: merges + upgrades, no duplicate.
  const retest = await performRetest(USER, chatId, {
    request: { method: 'GET', url: 'https://api.example.com/users/2' },
    expect: { status: 200 },
    assertScope: async () => {},
    transport: async () => ({ status: 200, headers: {}, body: '{"id":2}' }),
  });
  const upgraded = await recordFinding(USER, chatId, {
    title: 'IDOR on user object (reworded)', bugClass: 'idor-access-control', target: 'https://api.example.com/users/7',
    reproduction: 'GET /users/2 as B returns A data', reproduced: true,
    evidenceRefs: [ref, retest.evidenceRef], retest,
  });
  assert.equal(upgraded.deduped, true);
  assert.equal(upgraded.id, claimed.id);
  assert.equal(upgraded.status, 'verified');
  assert.equal(isEvidenceBoundVerified(upgraded), true);

  const all = await listFindings(USER, chatId);
  assert.equal(all.length, 2, 'legacy + one deduped IDOR');
  const counts = countFindings(all);
  assert.equal(counts.evidenceBoundVerified, 1);
  assert.equal(counts.legacyVerified, 1);
  const section = findingReportSection(all.find((r) => r.id === claimed.id));
  assert.match(section, /Captured evidence/);
  assert.match(section, /Retest:\*\* reproduced/);
});
