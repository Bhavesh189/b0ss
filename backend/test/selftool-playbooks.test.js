/**
 * Self-tooling stages 3-4: headless browser, deep playbooks, finding
 * verification. Mock LLM only; no real browser (Playwright is not installed
 * here), no real hunt.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { buildTools, runTool } = await import('../src/services/tools.js');
const { addOwnedAsset } = await import('../src/services/scope.js');
const { listPlaybooks, getPlaybook, enumerateChecks, playbookPromptBlock, PLAYBOOKS } = await import('../src/services/playbooks.js');
const {
  recordFinding,
  recordObservation,
  listFindings,
  verifiedFindings,
  unverifiedRecords,
  findingReportSection,
  buildHuntReport,
  writeHuntReport,
} = await import('../src/services/verification.js');
const { isBrowserAvailable, renderPage, chromiumLaunchOptions } = await import('../src/services/browser.js');
const { request, auth, signup } = t;

let alice;
let chatId;

const call = (name, args = {}) => {
  const ctx = { userId: alice.user.id, chatId, job: null };
  return runTool(ctx, buildTools(ctx), { id: 'tc1', name, arguments: JSON.stringify(args) });
};

test('setup: user, hunt, owned asset', async () => {
  alice = await signup('Playbook Alice');
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'Playbooks' });
  chatId = chat.body.id;
  await addOwnedAsset(alice.user.id, { identifier: '127.0.0.1' });
});

// ---- browser (stage 3) -----------------------------------------------------

test('browser: not installed here, so it says so honestly and never lingers', async () => {
  const avail = await isBrowserAvailable();
  assert.equal(avail.available, false, 'no Playwright on this machine');
  assert.ok(chromiumLaunchOptions().args.includes('--no-sandbox'));
  assert.ok(chromiumLaunchOptions().args.includes('--disable-dev-shm-usage'));
});

test('browser: internal hosts are refused before any launch (SSRF guard)', async () => {
  const res = await renderPage({ url: 'http://127.0.0.1/' });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /internal/i);
});

test('browser_open tool: out-of-scope target is refused, in-scope without a browser gets the honest note', async () => {
  const refused = await call('browser_open', { url: 'https://example.com/' });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.match(refused.error, /not in scope/i);
  const inScope = await call('browser_open', { url: 'http://127.0.0.1:9/' });
  // 127.0.0.1 is in scope (owned asset) but internal: the SSRF guard refuses it.
  assert.equal(inScope.ok, false, JSON.stringify(inScope));
});

// ---- playbooks (stage 4) ---------------------------------------------------

test('playbooks: all 42 bug classes exist, each with checks', () => {
  assert.equal(PLAYBOOKS.length, 42);
  const ids = PLAYBOOKS.map((p) => p.id);
  for (const want of ['headers-cors-cookies', 'auth-session', 'idor-access-control', 'xss', 'ssrf', 'open-redirect', 'injection', 'info-disclosure', 'subdomain-takeover', 'business-logic']) {
    assert.ok(ids.includes(want), want);
  }
  for (const p of PLAYBOOKS) {
    assert.ok(p.checks.length >= 2, `${p.id} has checks`);
    for (const c of p.checks) {
      assert.ok(c.title && c.method && Array.isArray(c.tools) && c.tools.length, `${p.id}/${c.id} is a real check`);
    }
  }
  assert.equal(listPlaybooks().length, 42);
  assert.equal(getPlaybook('xss').name, 'XSS (reflected, stored, DOM)');
  assert.equal(getPlaybook('nope'), null);
});

test('playbooks: enumerateChecks lists the test cases for a class + target', () => {
  const res = enumerateChecks('idor-access-control', 'https://127.0.0.1/api/users/1');
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(res.cases.length >= 4, 'IDOR enumerates several cases');
  assert.ok(res.cases.every((c) => c.status === 'not-run' && c.target === 'https://127.0.0.1/api/users/1'));
  assert.ok(res.cases.some((c) => c.title.includes('Direct object reference')));
  assert.equal(enumerateChecks('nope', 'x').ok, false);
});

test('playbooks: the prompt block names every class and the verification + report rules', () => {
  const block = playbookPromptBlock();
  for (const p of PLAYBOOKS) assert.ok(block.includes(p.id), p.id);
  assert.match(block, /VERIFICATION/);
  assert.match(block, /write_report before hunt_complete/);
});

test('get_playbook tool: the agent can consult one class per target', async () => {
  const res = await call('get_playbook', { bugClass: 'ssrf', target: 'https://127.0.0.1/webhook' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(res.cases.length >= 3);
  assert.equal((await call('get_playbook', { bugClass: 'nope' })).ok, false);
});

// ---- verification (stage 4) ------------------------------------------------

test('verification: a reproduced candidate is verified, anything else is unverified', async () => {
  const verified = await recordFinding(alice.user.id, chatId, {
    title: 'Reflected XSS on search',
    bugClass: 'xss',
    severity: 'high',
    target: 'https://127.0.0.1/search',
    evidence: 'Payload <script> reflected in the response body.',
    reproduction: 'GET /search?q=<script>alert(1)</script> returns the payload unencoded.',
    reproduced: true,
  });
  assert.equal(verified.status, 'verified');
  assert.equal(verified.verificationClass, 'legacy-verified', 'reproduced+steps alone is legacy-verified');

  const claimed = await recordFinding(alice.user.id, chatId, {
    title: 'Missing CSP header',
    bugClass: 'headers-cors-cookies',
    severity: 'low',
    target: 'https://127.0.0.1/',
    evidence: 'No content-security-policy header.',
    reproduction: '',
    reproduced: true, // claimed verified, but no steps: stays unverified
  });
  assert.equal(claimed.status, 'unverified', 'verified needs real reproduction steps');

  const notReproduced = await recordFinding(alice.user.id, chatId, {
    title: 'Possible IDOR on /api/users/2',
    bugClass: 'idor-access-control',
    severity: 'medium',
    target: 'https://127.0.0.1/api/users/2',
    evidence: 'Returned 200 as the wrong user once.',
    reproduction: 'GET /api/users/2 as user B.',
    reproduced: false,
  });
  assert.equal(notReproduced.status, 'unverified');
});

test('verification: observations are recorded as unverified, never as bugs', async () => {
  const obs = await recordObservation(alice.user.id, chatId, { text: 'Server header says nginx 1.18 — old, worth checking.', target: 'https://127.0.0.1/' });
  assert.equal(obs.status, 'unverified');
  assert.equal(obs.kind, 'observation');
  const all = await listFindings(alice.user.id, chatId);
  assert.equal(all.length, 4, 'three candidates + one observation');
  assert.equal(verifiedFindings(all).length, 1, 'only the reproduced one counts');
  assert.equal(unverifiedRecords(all).length, 3);
});

test('verification: report sections label verified vs unverified up front', async () => {
  const all = await listFindings(alice.user.id, chatId);
  const v = findingReportSection(verifiedFindings(all)[0]);
  assert.match(v, /LEGACY-VERIFIED — self-attested reproduction, no captured proof/);
  assert.doesNotMatch(v, /EVIDENCE-VERIFIED — captured proof/);
  assert.doesNotMatch(v, /UNVERIFIED/);
  const u = findingReportSection(unverifiedRecords(all)[0]);
  assert.match(u, /UNVERIFIED — observation only, NOT a confirmed bug/);
});

test('verification: verify_finding + record_observation tools record and label', async () => {
  const res = await call('verify_finding', {
    title: 'Open redirect on /login?next=',
    bugClass: 'open-redirect',
    severity: 'medium',
    target: 'https://127.0.0.1/login',
    evidence: 'Location: https://evil.example.com returned.',
    reproduction: 'GET /login?next=https://evil.example.com returns 302 to evil.example.com.',
    reproduced: true,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.record.status, 'verified');
  assert.equal(res.record.verificationClass, 'legacy-verified');
  assert.equal(res.verificationClass, 'legacy-verified');
  assert.match(res.note, /LEGACY-VERIFIED — self-attested reproduction with no captured proof/);
  assert.match(res.note, /Not evidence-verified and not a confirmed bug/);
  const obs = await call('record_observation', { text: 'robots.txt disallows /admin.', target: 'https://127.0.0.1/robots.txt' });
  assert.equal(obs.ok, true, JSON.stringify(obs));
  assert.equal(obs.record.status, 'unverified');
  const all = await listFindings(alice.user.id, chatId);
  assert.equal(verifiedFindings(all).length, 2);
  assert.equal(unverifiedRecords(all).length, 4);
});

test('verification: hunt report separates confirmed bugs from unverified observations', async () => {
  const all = await listFindings(alice.user.id, chatId);
  const md = buildHuntReport({ title: 'Hunt report — test', target: 'https://127.0.0.1/', toolsUsed: ['http_fetch', 'httpx'], findings: all, spend: '100 tokens' });
  assert.match(md, /## Confirmed findings \(evidence-verified\)/);
  assert.match(md, /No evidence-verified bugs found/, 'only legacy findings here, so confirmed section is honestly empty');
  assert.match(md, /## Legacy-verified findings \(self-attested reproduction, no captured proof\)/);
  assert.match(md, /Reflected XSS on search/);
  const confirmedPart = md.slice(md.indexOf('## Confirmed findings'), md.indexOf('## Legacy-verified'));
  assert.doesNotMatch(confirmedPart, /Reflected XSS on search/, 'legacy finding not under Confirmed');
  assert.match(md, /## Unverified observations \(NOT bugs\)/);
  assert.match(md, /could NOT be reproduced/);
  assert.doesNotMatch(md, /No confirmed bugs found/, 'placeholder text must NOT appear when there are findings');
  const empty = buildHuntReport({ title: 'Hunt report — empty', findings: [] });
  assert.match(empty, /No confirmed bugs found\./);
});

test('verification: writeHuntReport saves md + pdf to the Library', async () => {
  const res = await writeHuntReport(alice.user.id, chatId, { title: 'Hunt report — test target', target: 'https://127.0.0.1/', toolsUsed: ['http_fetch'] });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.match(res.markdownPath, /^reports\//);
  assert.match(res.pdfPath, /\.pdf$/);
  assert.ok(res.file?.id, 'shared to the Library');
});

// ---- learning memory (stage 5) --------------------------------------------

test('learning memory: target types, record/recall, worked-first ordering', async () => {
  const { targetTypeFor, recordHuntLesson, lessonsForTarget, huntLessonsBlock } = await import('../src/services/memory.js');
  assert.equal(targetTypeFor({ assetType: 'api' }), 'api');
  assert.equal(targetTypeFor({ host: 'api.example.com' }), 'api');
  assert.equal(targetTypeFor({ host: 'example.com' }), 'web-app');
  assert.equal(targetTypeFor({}), 'web-app');

  await recordHuntLesson(alice.user.id, { targetType: 'api', technique: 'test-technique-dead-end', outcome: 'failed', target: 'https://127.0.0.1/api', detail: 'No params reflected.', chatId });
  await recordHuntLesson(alice.user.id, { targetType: 'api', technique: 'test-technique-winner', outcome: 'worked', target: 'https://127.0.0.1/api', detail: 'IDOR on /users/{id}.', chatId });
  const apiLessons = await lessonsForTarget(alice.user.id, 'api', 10);
  assert.ok(apiLessons.some((l) => l.technique === 'test-technique-winner' && l.outcome === 'worked'));
  assert.ok(apiLessons.some((l) => l.technique === 'test-technique-dead-end' && l.outcome === 'failed'));
  assert.equal(apiLessons[0].outcome, 'worked', 'worked lessons come first');

  const block = await huntLessonsBlock(alice.user.id, { assets: [{ identifier: 'api.example.com', assetType: 'api' }] });
  assert.match(block, /test-technique-winner/);
  assert.match(block, /do not repeat the failures/);
  assert.equal(await huntLessonsBlock(alice.user.id, { assets: [] }), '');
});

test('learning memory: record_lesson + hunt_lessons tools', async () => {
  const saved = await call('record_lesson', { technique: 'tool-test-lesson', outcome: 'partial', targetType: 'web-app', detail: 'Half the checks ran.' });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.lesson.technique, 'tool-test-lesson');
  const listed = await call('hunt_lessons', { targetType: 'web-app' });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.ok(listed.lessons.some((l) => l.technique === 'tool-test-lesson'));
  // A legacy-verified finding (the earlier verify_finding call:
  // open-redirect on /login, reproduced+steps, no captured proof) must NOT
  // teach a worked lesson — only evidence-verified findings do.
  assert.ok(!listed.lessons.some((l) => /open-redirect/i.test(l.technique) && l.outcome === 'worked'), 'legacy-verified finding taught no lesson');
});

test('teardown', async () => {
  await t.teardown();
});
