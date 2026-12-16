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
  countFindings, isEvidenceBoundVerified, verificationClass, annotateFinding,
} = await import('../src/services/evidence.js');
const { recordFinding, recordObservation, listFindings, findingReportSection, buildHuntReport, findingsPath } = await import('../src/services/verification.js');
const { readFile } = await import('../src/storage/workspace.js');
const { lessonsForTarget } = await import('../src/services/memory.js');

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
  assert.equal(legacy.verificationClass, 'legacy-verified', 'legacy path is labelled legacy-verified');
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
  assert.equal(claimed.verificationClass, 'suspected');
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
  assert.equal(upgraded.verificationClass, 'evidence-verified');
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

test('verificationClass: three classes, derived not trusted, annotate copies', () => {
  const evidence = { kind: 'finding', status: 'verified', evidenceRefs: [{ id: 'ev_1', hash: 'h' }], retest: { scopeChecked: true, outcome: 'reproduced' } };
  const legacy = { kind: 'finding', status: 'verified', reproduction: 'steps' };
  assert.equal(verificationClass(evidence), 'evidence-verified');
  assert.equal(verificationClass(legacy), 'legacy-verified');
  assert.equal(verificationClass({ kind: 'finding', status: 'unverified' }), 'suspected');
  assert.equal(verificationClass({ kind: 'observation', status: 'unverified' }), 'suspected');
  assert.equal(verificationClass(null), 'suspected');
  // A stored/claimed class is never trusted over the actual proof.
  assert.equal(verificationClass({ ...legacy, verificationClass: 'evidence-verified' }), 'legacy-verified');
  const annotated = annotateFinding(legacy);
  assert.equal(annotated.verificationClass, 'legacy-verified');
  assert.equal(legacy.verificationClass, undefined, 'annotateFinding does not mutate the stored record');
});

test('counting: verificationClasses unique split, suspected defined', () => {
  const records = [
    { id: '1', kind: 'finding', status: 'verified', bugClass: 'idor', target: 'https://api.example.com/users/2', evidenceRefs: [{ id: 'ev_1', hash: 'h' }], retest: { scopeChecked: true, outcome: 'reproduced' } },
    { id: '2', kind: 'finding', status: 'verified', bugClass: 'idor', target: 'https://api.example.com/users/3' },
    { id: '3', kind: 'finding', status: 'verified', bugClass: 'xss', target: 'https://api.example.com/search' },
    { id: '4', kind: 'finding', status: 'unverified', bugClass: 'ssrf', target: 'https://api.example.com/fetch' },
    { id: '5', kind: 'observation', status: 'unverified' },
  ];
  const counts = countFindings(records);
  assert.equal(counts.uniqueLegacyVerified, 1, 'deduped IDOR counts once, as evidence');
  assert.deepEqual(counts.verificationClasses, { evidenceVerified: 1, legacyVerified: 1, suspected: 2 },
    'suspected = unique unverified findings + observations');
  assert.equal(counts.uniqueSuspected, 2);
});

test('annotation on read: class present on copies, never persisted', async () => {
  const chatId = chat();
  const legacy = await recordFinding(USER, chatId, {
    title: 'Annotation legacy', bugClass: 'xss', target: 'https://api.example.com/a',
    reproduction: 'steps', reproduced: true,
  });
  assert.equal(legacy.verificationClass, 'legacy-verified');
  const obs = await recordObservation(USER, chatId, { text: 'maybe a header', target: 'https://api.example.com/' });
  assert.equal(obs.verificationClass, 'suspected');
  const listed = await listFindings(USER, chatId);
  assert.deepEqual(listed.map((r) => r.verificationClass), ['legacy-verified', 'suspected']);
  listed[0].title = 'mutated copy';
  assert.equal((await listFindings(USER, chatId))[0].title, 'Annotation legacy', 'read copies do not mutate storage');
  const stored = JSON.parse((await readFile(USER, findingsPath(chatId))).content);
  assert.ok(stored.every((r) => !('verificationClass' in r)), 'verificationClass is not persisted as authoritative data');
});

test('lessons: legacy teaches nothing, evidence upgrade teaches once', async () => {
  const chatId = chat();
  const title = 'Lesson gate IDOR unique';
  const lessonsNamed = async () => {
    const all = [...await lessonsForTarget(USER, 'api', 100), ...await lessonsForTarget(USER, 'web-app', 100)];
    return all.filter((l) => l.technique.includes(title) && l.outcome === 'worked');
  };
  await recordFinding(USER, chatId, {
    title, bugClass: 'idor-access-control', target: 'https://api.example.com/items/2',
    reproduction: 'GET /items/2 as B', reproduced: true,
  });
  assert.equal((await lessonsNamed()).length, 0, 'legacy-verified self-attestation must not teach a worked lesson');

  const ref = await captureHttpEvidence(USER, chatId, {
    request: { method: 'GET', url: 'https://api.example.com/items/2' },
    response: { status: 200, body: '{"id":2}' },
  });
  const retest = await performRetest(USER, chatId, {
    request: { method: 'GET', url: 'https://api.example.com/items/2' },
    expect: { status: 200 },
    assertScope: async () => {},
    transport: async () => ({ status: 200, headers: {}, body: '{"id":2}' }),
  });
  const upgraded = await recordFinding(USER, chatId, {
    title, bugClass: 'idor-access-control', target: 'https://api.example.com/items/9',
    reproduction: 'GET /items/2 as B', reproduced: true, evidenceRefs: [ref], retest,
  });
  assert.equal(upgraded.deduped, true, 'evidence re-record merges into the legacy record');
  assert.equal(upgraded.verificationClass, 'evidence-verified');
  assert.equal((await lessonsNamed()).length, 1, 'transition to evidence-verified teaches the lesson');

  await recordFinding(USER, chatId, {
    title, bugClass: 'idor-access-control', target: 'https://api.example.com/items/9',
    reproduction: 'GET /items/2 as B', reproduced: true, evidenceRefs: [ref], retest,
  });
  assert.equal((await lessonsNamed()).length, 1, 'already evidence-verified: no duplicate lesson');
});

test('report: legacy separated from confirmed, honest no-evidence wording', () => {
  const legacy = { kind: 'finding', status: 'verified', title: 'Legacy only bug', severity: 'high', target: 'https://api.example.com/x', reproduction: 'steps' };
  const section = findingReportSection(legacy);
  assert.match(section, /LEGACY-VERIFIED — self-attested reproduction, no captured proof/);
  assert.doesNotMatch(section, /EVIDENCE-VERIFIED — captured proof/);
  const md = buildHuntReport({ title: 'Hunt report — legacy', findings: [legacy] });
  assert.match(md, /## Confirmed findings \(evidence-verified\)/);
  assert.match(md, /No evidence-verified bugs found/);
  assert.match(md, /## Legacy-verified findings \(self-attested reproduction, no captured proof\)/);
  assert.match(md, /evidence-verified 0 · legacy-verified \(self-attested, no captured proof\) 1 · suspected\/unverified 0/);
  const confirmedPart = md.slice(md.indexOf('## Confirmed findings'), md.indexOf('## Legacy-verified'));
  assert.doesNotMatch(confirmedPart, /Legacy only bug/, 'legacy never appears under Confirmed findings');
  const dup = buildHuntReport({ title: 'Hunt report — dup', findings: [legacy, { ...legacy, id: 'dup' }] });
  assert.match(dup, /legacy-verified \(self-attested, no captured proof\) 1/, 're-recorded bug counts once in the report');
  const empty = buildHuntReport({ title: 'Hunt report — empty', findings: [] });
  assert.match(empty, /No confirmed bugs found\. No evidence-verified bugs found\./);
});
