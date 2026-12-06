/**
 * Human-like reasoning loop (gap 4).
 * Filesystem-level + pure functions only: no LLM, no Mongo, no HTTP.
 * Hypotheses persist in the agent-home target files (gap 3) and, when a
 * chatId is given, in the hunt log.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-reasoning-loop-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const {
  recordHypothesis,
  dropLead,
  updateHypothesis,
  readHypotheses,
  reflectPhase,
  hypothesisBlock,
  reflectPrompt,
  HYPOTHESIS_BLOCK_MAX_CHARS,
} = await import('../src/services/reasoningLoop.js');
const { readTargetNote } = await import('../src/services/agentMemory.js');

// FsStore requires a 24-hex user id; chat ids must match safeSegment.
const USER = '0123456789abcdef01234567';
const TARGET = 'https://api.example.com';
const CHAT = 'test-chat-1';

test('hypothesis record -> persist -> read-back', async () => {
  const rec = await recordHypothesis(USER, {
    target: TARGET,
    phase: '1',
    hypothesis: 'this endpoint takes an id → test IDOR',
  });
  assert.equal(rec.status, 'open');
  assert.equal(rec.hypothesis, 'this endpoint takes an id → test IDOR');
  const hyps = await readHypotheses(USER, TARGET);
  assert.equal(hyps.length, 1);
  assert.equal(hyps[0].hypothesis, 'this endpoint takes an id → test IDOR');
  assert.equal(hyps[0].status, 'open');
  assert.equal(hyps[0].phase, '1');
  const note = await readTargetNote(USER, TARGET);
  assert.match(note, /\[open\] \(phase 1\) this endpoint takes an id → test IDOR/);
});

test('hypothesis updates: latest status wins on read-back', async () => {
  const user = '0123456789abcdef01234568';
  await recordHypothesis(user, { target: TARGET, phase: '1', hypothesis: 'admin panel at /admin' });
  await updateHypothesis(user, { target: TARGET, phase: '1', hypothesis: 'admin panel at /admin', status: 'confirmed', reason: 'returned 200 with login form' });
  const hyps = await readHypotheses(user, TARGET);
  assert.equal(hyps.length, 1);
  assert.equal(hyps[0].status, 'confirmed');
  assert.equal(hyps[0].reason, 'returned 200 with login form');
});

test('dropLead requires a reason and persists it', async () => {
  const user = '0123456789abcdef01234569';
  await assert.rejects(
    dropLead(user, { target: TARGET, phase: '1', hypothesis: 'fuzz the login form' }),
    /reason is required/,
  );
  await assert.rejects(
    dropLead(user, { target: TARGET, phase: '1', hypothesis: 'fuzz the login form', reason: '   ' }),
    /reason is required/,
  );
  await assert.rejects(
    updateHypothesis(user, { target: TARGET, phase: '1', hypothesis: 'fuzz the login form', status: 'dropped' }),
    /reason is required/,
  );
  const rec = await dropLead(user, {
    target: TARGET,
    phase: '1',
    hypothesis: 'fuzz the login form',
    reason: 'rate-limited after 3 attempts',
  });
  assert.equal(rec.status, 'dropped');
  const hyps = await readHypotheses(user, TARGET);
  assert.equal(hyps[0].status, 'dropped');
  assert.equal(hyps[0].reason, 'rate-limited after 3 attempts');
});

test('recordHypothesis validates its inputs', async () => {
  await assert.rejects(recordHypothesis(USER, { target: TARGET, phase: '1', hypothesis: '  ' }), /hypothesis is required/);
  await assert.rejects(recordHypothesis(USER, { target: TARGET, phase: '', hypothesis: 'x' }), /phase is required/);
  await assert.rejects(recordHypothesis(USER, { target: TARGET, phase: '1', hypothesis: 'x', status: 'maybe' }), /Unknown hypothesis status/);
  await assert.rejects(recordHypothesis(USER, { target: '', phase: '1', hypothesis: 'x' }), /empty/);
});

test('hypotheses with a chatId also land in the hunt log', async () => {
  const user = '0123456789abcdef0123456a';
  await recordHypothesis(user, { target: TARGET, phase: '2', hypothesis: 'order ids are sequential', chatId: CHAT });
  const { readHuntLog } = await import('../src/services/huntLog.js');
  const lines = await readHuntLog(user, CHAT);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'hypothesis');
  assert.equal(lines[0].hypothesis, 'order ids are sequential');
  assert.equal(lines[0].status, 'open');
  assert.equal(lines[0].phase, '2');
});

test('reflectPhase is a pure summary: counts, dropped reasons, still open', () => {
  const out = reflectPhase('2', [
    { phase: '2', hypothesis: 'idor on /api/orders', status: 'confirmed', reason: null },
    { phase: '2', hypothesis: 'sqli in search', status: 'refuted', reason: 'parameterised' },
    { phase: '2', hypothesis: 'fuzz login', status: 'dropped', reason: 'rate-limited' },
    { phase: '2', hypothesis: 'ssrf in avatar upload', status: 'open', reason: null },
  ]);
  assert.equal(out.phase, '2');
  assert.equal(out.total, 4);
  assert.equal(out.confirmed, 1);
  assert.equal(out.refuted, 1);
  assert.equal(out.dropped, 1);
  assert.equal(out.open, 1);
  assert.deepEqual(out.droppedReasons, [{ hypothesis: 'fuzz login', reason: 'rate-limited' }]);
  assert.deepEqual(out.stillOpen, ['ssrf in avatar upload']);
  assert.match(out.summary, /4 hypotheses — 1 confirmed, 1 refuted, 1 dropped, 1 still open/);
  assert.match(out.summary, /rate-limited/);
  assert.match(out.summary, /ssrf in avatar upload/);
});

test('reflectPhase with no hypotheses is still a valid summary', () => {
  const out = reflectPhase('1', []);
  assert.equal(out.total, 0);
  assert.equal(out.open, 0);
  assert.match(out.summary, /0 hypotheses/);
  assert.match(out.summary, /Nothing still open/);
});

test('hypothesisBlock contains open hypotheses + dropped-lead reasons, capped', () => {
  const hyps = [
    { phase: '1', hypothesis: 'idor on /api/orders', status: 'open', reason: null },
    { phase: '1', hypothesis: 'fuzz login', status: 'dropped', reason: 'rate-limited after 3 attempts' },
    { phase: '1', hypothesis: 'x'.repeat(3000), status: 'open', reason: null },
  ];
  const block = hypothesisBlock('1', hyps);
  assert.match(block, /idor on \/api\/orders/);
  assert.match(block, /fuzz login \(dropped: rate-limited after 3 attempts\)/);
  assert.ok(block.length <= HYPOTHESIS_BLOCK_MAX_CHARS, `block was ${block.length} chars`);
  assert.equal(hypothesisBlock('1', []), '');
});

test('reflectPrompt names the phase and asks for confirm/refute/drop/next', () => {
  const prompt = reflectPrompt(3);
  assert.match(prompt, /Phase 3 boundary/);
  assert.match(prompt, /confirmed/);
  assert.match(prompt, /refuted/);
  assert.match(prompt, /drop/);
  assert.match(prompt, /most promising untested lead/);
});

test('hypotheses from different targets stay separate', async () => {
  const user = '0123456789abcdef0123456b';
  await recordHypothesis(user, { target: 'api.example.com', phase: '1', hypothesis: 'hypothesis A' });
  await recordHypothesis(user, { target: 'www.example.com', phase: '1', hypothesis: 'hypothesis B' });
  const a = await readHypotheses(user, 'api.example.com');
  const b = await readHypotheses(user, 'www.example.com');
  assert.deepEqual(a.map((h) => h.hypothesis), ['hypothesis A']);
  assert.deepEqual(b.map((h) => h.hypothesis), ['hypothesis B']);
});

test('readHypotheses on an unknown target returns an empty list', async () => {
  assert.deepEqual(await readHypotheses(USER, 'never-tested.example.com'), []);
});

test('teardown removes temp dir', () => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  assert.ok(!fs.existsSync(tmpDir));
});
