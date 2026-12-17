/**
 * Cycle 27 — end-to-end re-audit regressions + mock hunt.
 * Audit fixes covered: payment-gate evasions (body sandbox flag,
 * unlabelled money steps, field variants/string/query/negative/minor
 * amounts, declared-vs-host sandbox caps), browse host-cap silent
 * drop (overflow + rotation), media force attempt-cap bypass,
 * translation failed-attempt cost accounting, context compaction
 * depth/truncation honesty.
 * Mock hunt: browse-first -> planner -> logic/authz -> candidate ->
 * blind -> media (fake) -> report -> language -> options/recovery,
 * asserting the completion predicate + appendix honesty.
 * No network, AI, Mongo or real browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-cycle27-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');
const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const { paymentGateCheck, deriveLogicFromBrowseIn, declareWorkflowIn,
  runLogicCase, recordLogicRunIn, closeLogicCasesIn, logicCompletionBlockers,
  applyLogicBlindOutcomeIn, caseAccounted } = await import('../src/services/huntLogic.js');
const { emptyGraph } = await import('../src/services/huntGraph.js');
const { ensureBrowseFirstIn, recordBrowseObservationIn, browseGate,
  browseSummary, browseGateBlocksTool, BROWSE_CAPS } = await import('../src/services/huntBrowse.js');
const { emptyPlan, generateIntents, completionPredicate } = await import('../src/services/huntPlan.js');
const { recordReproductionMedia, mediaPresentation, MEDIA_CAPS } = await import('../src/services/huntMedia.js');
const { buildHuntReport, verificationClass } = await import('../src/services/verification.js');
const { setReportLanguage, reportLanguageStatus } = await import('../src/services/reportLanguage.js');
const { writeFile, readFile } = await import('../src/storage/workspace.js');
const { shareWorkspaceFile } = await import('../src/services/files.js');
const { deriveAvailableActions, recoveryStatus } = await import('../src/services/huntActions.js');
const { compactToolResult, budgetedLines } = await import('../src/services/contextCost.js');
const { supervisorStatus, reportAppendix } = await import('../src/services/huntObservability.js');

const USER = '0123456789abcdef01234567';
const HOST = 'shop.example.com';
const base = `https://${HOST}`;

test('payment gate: body sandbox flag never unlocks a production checkout', () => {
  const wf = { ownerActor: 'A', testMode: false, sandbox: false };
  const pay = { name: 'pay', host: HOST, payment: true, stateChanging: true };
  for (const body of [
    { amount: 50, testMode: true },
    { amount: 50, sandbox: true },
    { amount: 50, mode: 'test' },
  ]) {
    const gate = paymentGateCheck({ workflow: wf, transition: pay, actor: 'A', confirmOwnObject: true, body });
    assert.equal(gate.allowed, false, JSON.stringify(body));
    assert.equal(gate.code, 'payment-gate');
  }
});

test('payment gate: unlabelled money steps and amount evasions are gated', () => {
  const live = { ownerActor: 'A', testMode: false, sandbox: false };
  const finalize = { name: 'finalize', host: HOST, payment: false, stateChanging: true };
  const cases = [
    { body: { amount: 500 } },
    { body: { totalAmount: '500' } },
    { body: { amount_minor: 50000 } },
    { body: { amount: -500 } },
    { body: 'amount=500&currency=USD' },
    { body: '{"amount":500}' },
    { body: {}, url: `${base}/api/finalize?amount=500` },
    { body: { nested: [{ payableAmount: 500 }] } },
  ];
  for (const c of cases) {
    const gate = paymentGateCheck({
      workflow: live, transition: finalize, actor: 'A', confirmOwnObject: true, ...c,
    });
    assert.equal(gate.allowed, false, JSON.stringify(c));
  }
  // Tiny unlabelled amounts still run (tamper probes); cart price/total
  // fields on setup steps are not payment amounts.
  assert.equal(paymentGateCheck({
    workflow: live, transition: finalize, actor: 'A', confirmOwnObject: true,
    body: { amount: 0.5 },
  }).allowed, true);
  assert.equal(paymentGateCheck({
    workflow: live, transition: finalize, actor: 'A', confirmOwnObject: true,
    body: { price: 100, total: 100, quantity: 1 },
  }).allowed, true);
  // Real instrument in the query string is refused too.
  assert.equal(paymentGateCheck({
    workflow: live, transition: finalize, actor: 'A', confirmOwnObject: true,
    body: {}, url: `${base}/api/finalize?card=4532015112830366`,
  }).code, 'real-instrument');
});

test('payment gate: declared sandbox caps below host sandbox', () => {
  const pay = { name: 'pay', host: HOST, payment: true, stateChanging: true };
  const declared = { ownerActor: 'A', testMode: true, sandbox: true };
  assert.equal(paymentGateCheck({
    workflow: declared, transition: pay, actor: 'A', confirmOwnObject: true,
    body: { amount: 500 },
  }).allowed, false, 'declared-only sandbox on prod host: 500 refused');
  assert.equal(paymentGateCheck({
    workflow: declared, transition: pay, actor: 'A', confirmOwnObject: true,
    body: { amount: 50 },
  }).allowed, true);
  const sandboxHost = { ...pay, host: 'sandbox.shop.example.com' };
  assert.equal(paymentGateCheck({
    workflow: declared, transition: sandboxHost, actor: 'A', confirmOwnObject: true,
    body: { amount: 500 },
  }).allowed, true, 'sandbox host earns the full sandbox cap');
});

test('browse-first: hosts beyond cap are overflow, then rotate in accounted', () => {
  const graph = emptyGraph('overflow-chat');
  const targets = Array.from({ length: BROWSE_CAPS.hosts + 2 }, (_, i) => ({
    identifier: `https://h${i}.example.com`, assetType: 'url',
  }));
  ensureBrowseFirstIn(graph, { targets, required: true });
  let gate = browseGate(graph.browseFirst);
  assert.equal(gate.accounted, false);
  assert.equal(gate.overflowHosts, 2, 'overflow recorded, not silently dropped');
  assert.equal(browseSummary(graph.browseFirst).overflowHosts, 2);
  // Account the whole window (tool pages + flow), then re-ensure with
  // the same targets: window archives, overflow rotates in.
  for (const host of Object.values(graph.browseFirst.hosts)) {
    for (const p of ['/', '/cart', '/account']) {
      recordBrowseObservationIn(graph, {
        url: `${host.asset}${p}`, flowKinds: p === '/cart' ? ['cart'] : [],
        evidenceRefs: [{ id: 'ev-b' }],
      }, { provenance: 'tool', tool: 'browser_open' });
    }
  }
  assert.equal(browseGate(graph.browseFirst).accounted, false, 'overflow still blocks');
  ensureBrowseFirstIn(graph, { targets, required: true });
  gate = browseGate(graph.browseFirst);
  assert.equal(gate.overflowHosts, 0);
  assert.equal(gate.archivedHosts, BROWSE_CAPS.hosts);
  assert.equal(gate.unaccounted.length, 2, 'rotated-in hosts are the unaccounted work');
  assert.equal(gate.accounted, false);
});

test('context compaction: deep nesting bounded, truncation wording honest', () => {
  let deep = { leaf: 'x'.repeat(6000) };
  for (let i = 0; i < 200; i += 1) deep = { nest: deep };
  const out = compactToolResult('http_fetch', { ok: true, deep, evidenceRef: { id: 'ev_1' } });
  assert.ok(out.chars <= 4200 + 200);
  assert.match(out.text, /truncated/);
  const brief = budgetedLines(
    [{ text: 'required scope line', required: true, priority: 100 },
      ...Array.from({ length: 30 }, (_, i) => ({ text: `optional ${i} ${'y'.repeat(80)}`, priority: 10 }))],
    { maxChars: 800, label: 'brief' },
  );
  assert.match(brief.text, /required lines above are complete/);
  assert.doesNotMatch(brief.text, /open blockers\/intents above are complete/);
});

test('media: force bypasses dedup, never the attempt cap', async () => {
  const chatId = 'cycle27-media';
  const finding = {
    id: 'fnd_c27', kind: 'finding', title: 'IDOR', severity: 'high',
    target: `${base}/users/2`, fingerprint: 'fp_c27', status: 'verified',
    reproduced: true,
    evidenceRefs: [{ id: 'ev_1', hash: 'a'.repeat(64), tool: 'differential_test', method: 'GET', url: `${base}/users/2`, status: 200, actor: 'B' }],
    blindCheck: { outcome: 'passed', boundEvidenceId: 'ev_1' },
  };
  const runner = async ({ url, hooks, finalCheck, videoDir }) => {
    const page = {
      url: () => url,
      screenshot: async () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from('x'.repeat(64))]),
      $: async () => null,
    };
    await hooks.onStart(page, { url, status: 200 });
    await finalCheck(page, { url, status: 200, text: 'alice@example.com' });
    await hooks.onEnd(page, { url, status: 200 });
    return { ok: true, url, status: 200, text: 'alice@example.com', steps: [], videoPath: null, network: [] };
  };
  const noFfmpeg = async () => ({ ok: false, error: 'no ffmpeg' });
  for (let i = 0; i < MEDIA_CAPS.attemptsPerFinding; i += 1) {
    const out = await recordReproductionMedia(USER, chatId, {
      finding, url: `${base}/users/2`, steps: [], actor: 'B', force: true,
      expect: { textContains: 'alice@example.com' },
      checkScope: async () => {}, sessionRunner: runner, ffmpegRunner: noFfmpeg,
    });
    assert.equal(out.ok, true, `attempt ${i + 1}`);
  }
  await assert.rejects(
    recordReproductionMedia(USER, chatId, {
      finding, url: `${base}/users/2`, steps: [], actor: 'B', force: true,
      expect: { textContains: 'alice@example.com' },
      checkScope: async () => {}, sessionRunner: runner, ffmpegRunner: noFfmpeg,
    }),
    /cap/,
    'force=true past the attempt cap is refused',
  );
});

test('report language: failed translation still counts as a paid attempt', async () => {
  const chatId = 'cycle27-lang';
  const report = '# Hunt report\n\n## Confirmed findings\n\nEvidence ev_abc123 (P2) in 3 requests.\n';
  await writeFile(USER, 'reports/cycle27.md', report);
  await shareWorkspaceFile(USER, 'reports/cycle27.md', { name: 'cycle27.md', mimeType: 'text/markdown', chatId });
  const badTranslator = async () => ({ model: 'fake', text: '# Totally different\n\nNo protected tokens here.\n' });
  await assert.rejects(
    setReportLanguage(USER, 'reports/cycle27.md', 'hinglish', { chatId, translator: badTranslator }),
    /preservation/,
  );
  const status = await reportLanguageStatus(USER, 'reports/cycle27.md', { chatId });
  assert.equal(status.activeLanguage, 'en', 'atomic failure keeps English active');
  const { userData } = await import('../src/storage/userData.js');
  const meta = (await userData(USER).files.all()).find((f) => f.workspacePath === 'reports/cycle27.md');
  assert.equal(meta.reportLanguage.paidTranslations, 1, 'failed attempt counted toward the cap');
});

test('mock hunt end-to-end: browse -> plan -> logic/authz -> candidate -> blind -> media -> report -> language -> options', async () => {
  const chatId = 'cycle27-e2e';
  const graph = emptyGraph(chatId);
  ensureBrowseFirstIn(graph, { targets: [{ identifier: base, assetType: 'url' }], required: true });

  // 1. Browse-first gate: attack tools blocked, read-only allowed.
  assert.equal(browseGateBlocksTool('http_fetch', { method: 'POST' }), true);
  assert.equal(browseGateBlocksTool('http_fetch', { method: 'GET' }), false);
  assert.equal(browseGateBlocksTool('business_logic', {}), true);
  assert.equal(browseGate(graph.browseFirst).accounted, false);

  // Planner emits browse-only intents while unaccounted.
  const plan = emptyPlan();
  const early = generateIntents({ browseFirst: graph.browseFirst, logic: null, frontierNext: [], authzNext: [] }, { plan });
  assert.ok(early.intents.length > 0);
  assert.ok(early.intents.every((i) => i.kind === 'browse-first'), JSON.stringify(early.intents.map((i) => i.kind)));

  // 2. Browse like a user (tool provenance).
  for (const page of [
    { url: `${base}/`, flowKinds: [] },
    { url: `${base}/cart`, flowKinds: ['cart'] },
    { url: `${base}/checkout`, flowKinds: ['checkout', 'payment'] },
    { url: `${base}/account`, flowKinds: ['profile'] },
  ]) {
    recordBrowseObservationIn(graph, { ...page, evidenceRefs: [{ id: 'ev-browse' }] },
      { provenance: 'tool', tool: 'browser_open' });
  }
  assert.equal(browseGate(graph.browseFirst).accounted, true);

  // 3. Logic workflows derive from browsed money flows; planner now
  // emits logic intents, completion blocks on unaccounted cases.
  deriveLogicFromBrowseIn(graph);
  assert.ok(Object.keys(graph.logic.workflows).length > 0);
  assert.equal(logicCompletionBlockers(graph).blocks, true);

  // 4. Declare checkout + run a violated abuse case against a fake
  // target (authz-flavoured: B completes A's order via skip-step).
  const { workflow } = declareWorkflowIn(graph, {
    kind: 'checkout', host: HOST, pattern: `${HOST}/checkout`,
    ownerActor: 'A', testMode: true, sandbox: true,
    transitions: [
      { id: 'setup-cart', name: 'create cart', role: 'setup', method: 'POST', url: `${base}/api/cart`, actor: 'A', body: { total: 100, quantity: 1 }, extract: { orderId: 'id' } },
      { id: 'pay', name: 'pay', role: 'final', method: 'POST', payment: true, url: `${base}/api/pay`, actor: 'A', body: { orderId: '{{orderId}}', amount: 0.5, currency: 'USD' } },
    ],
    observation: { url: `${base}/api/cart/{{orderId}}`, fields: { total: 'total', status: 'status', ownerId: 'ownerId' } },
  }, { provenance: 'claimed' });
  const orders = new Map();
  let seq = 0;
  const transport = async (url, opts = {}) => {
    const u = new URL(url);
    const reply = (status, obj) => ({ status, headers: {}, body: JSON.stringify(obj) });
    if (opts.method === 'POST' && u.pathname === '/api/cart') {
      seq += 1;
      const order = { id: `o-${seq}`, total: 100, status: 'pending', ownerId: 'A' };
      orders.set(order.id, order);
      return reply(201, order);
    }
    if (opts.method === 'POST' && u.pathname === '/api/pay') {
      const body = JSON.parse(opts.body ?? '{}');
      const order = orders.get(body.orderId);
      if (order) order.status = 'paid'; // vulnerable: no payment-state check
      return reply(200, order ?? {});
    }
    const m = u.pathname.match(/^\/api\/cart\/(.+)$/);
    if (m) return reply(200, orders.get(m[1]) ?? {});
    return reply(404, {});
  };
  const skipCase = Object.values(graph.logic.cases)
    .find((c) => c.workflowId === workflow.id && c.kind === 'skip-step')
    ?? Object.values(graph.logic.cases).find((c) => c.workflowId === workflow.id);
  const run = await runLogicCase({
    userId: USER, chatId, workflow, caseObj: skipCase,
    actors: { A: { headers: { Cookie: 'session=a' } }, B: { headers: { Cookie: 'session=b' } } },
    confirmOwnObject: true,
    assertScope: async () => {}, transport,
    captureEvidenceFn: async () => ({ id: 'ev-logic-e2e', hash: 'h'.repeat(8) }),
    sleep: async () => {},
  });
  recordLogicRunIn(graph, workflow.id, skipCase.id, run);

  // 5. Candidate honesty: violated != confirmed until blind passes.
  const finding = {
    id: 'fnd_e2e', kind: 'finding', title: 'Checkout skip-step', severity: 'high',
    bugClass: 'business-logic', target: `${base}/api/pay`, fingerprint: 'fp_e2e',
    evidence: 'skip-step violated invariant', reproduction: 'pay without checkout',
    status: 'verified', reproduced: true,
    evidenceRefs: [{ id: 'ev-logic-e2e', hash: 'a'.repeat(64), tool: 'business_logic', method: 'POST', url: `${base}/api/pay`, status: 200, actor: 'A' }],
    retest: { scopeChecked: true, outcome: 'reproduced', method: 'POST', url: `${base}/api/pay`, status: 200, blind: true },
    blindCheck: { outcome: 'failed', boundEvidenceId: 'ev-logic-e2e' },
  };
  assert.notEqual(verificationClass(finding), 'evidence-verified');
  if (run.verdict === 'violated') {
    assert.equal(caseAccounted(graph.logic.cases[skipCase.id]), false);
    applyLogicBlindOutcomeIn(graph, { evidenceIds: ['ev-logic-e2e'], outcome: 'passed', fingerprint: 'fp_e2e' });
    assert.equal(caseAccounted(graph.logic.cases[skipCase.id]), true);
  }
  finding.blindCheck = { outcome: 'passed', boundEvidenceId: 'ev-logic-e2e', checks: { scopeChecked: true } };
  assert.equal(verificationClass(finding), 'evidence-verified');

  // Close remaining logic cases with a recorded basis, then the
  // completion predicate passes on accounted state.
  for (const wf of Object.values(graph.logic.workflows)) {
    closeLogicCasesIn(graph, {
      workflowId: wf.id, basis: 'no-test-creds',
      reason: 'Remaining cases need sandbox credentials not provided for this mock target.',
    });
  }
  const predicate = completionPredicate({
    coverage: { complete: true, total: 42, remaining: 0 },
    frozenEpochs: [{ total: 10, unresolved: 0 }],
    authzOpen: 0, extractedOpen: 0, boardOpen: 0, hypothesesOpen: 0,
    activeIntents: 0, findings: [finding], lastWiden: { newIntents: 0 },
    lastReplan: { newIntents: 0 }, reportWritten: true, graph,
  });
  assert.equal(predicate.complete, true, JSON.stringify(predicate.blockers));

  // 6. Media (fake session): elite only because blind passed + matched.
  const runner = async ({ url, hooks, finalCheck }) => {
    const page = {
      url: () => url,
      screenshot: async () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(`f${Math.random()}`.repeat(16))]),
      $: async () => null,
    };
    await hooks.onStart(page, { url, status: 200 });
    await finalCheck(page, { url, status: 200, text: 'Order paid' });
    await hooks.onEnd(page, { url, status: 200 });
    return { ok: true, url, status: 200, text: 'Order paid', steps: [], videoPath: null, network: [] };
  };
  const media = await recordReproductionMedia(USER, chatId, {
    finding, url: `${base}/checkout`, steps: [], actor: 'A',
    expect: { textContains: 'Order paid' },
    checkScope: async () => {}, sessionRunner: runner,
    ffmpegRunner: async () => ({ ok: false, error: 'no ffmpeg' }),
  });
  assert.equal(media.ok, true);
  assert.equal(mediaPresentation(media.manifest, finding), 'elite');
  assert.equal(media.manifest.recording.captureMethod, 'frame-sequence',
    'no ffmpeg/video: labelled frame-sequence, never continuous video');

  // 7. Report + appendices honesty.
  const appendix = reportAppendix({ plan, graph });
  const markdown = buildHuntReport({
    title: 'Mock hunt', target: HOST, findings: [finding],
    authzGraph: graph, planAppendix: appendix, mediaManifests: [media.manifest],
  });
  assert.match(markdown, /evidence-verified/i);
  assert.doesNotMatch(markdown, /continuous screen recording was captured/i);

  // 8. Language: canonical preserved, sibling labelled.
  await writeFile(USER, 'reports/cycle27-e2e.md', markdown);
  await shareWorkspaceFile(USER, 'reports/cycle27-e2e.md', { name: 'e2e.md', mimeType: 'text/markdown', chatId });
  const translated = await setReportLanguage(USER, 'reports/cycle27-e2e.md', 'hinglish', {
    chatId,
    translator: async ({ chunk }) => ({ model: 'fake', text: chunk.replace(/\bConfirmed\b/g, 'Pakka') }),
  });
  assert.equal(translated.status.activeLanguage, 'hinglish');
  const canonicalAfter = await readFile(USER, 'reports/cycle27-e2e.md');
  assert.equal(canonicalAfter.content, markdown, 'canonical English never rewritten');

  // 9. Options/recovery status surfaces.
  const actions = deriveAvailableActions({
    chatId, running: false, outcome: 'completed', quarantine: [],
    findingsByClass: { 'evidence-verified': 1 }, verifiedIds: ['fnd_e2e'],
    report: { exists: true, stale: false, activeLanguage: 'hinglish' },
  });
  assert.ok(Array.isArray(actions) && actions.length > 0);
  const recovery = await recoveryStatus(USER, chatId);
  assert.equal(recovery.quarantined, 0);
  const status = supervisorStatus({ plan, graph, outcome: 'completed' });
  assert.ok(status && typeof status === 'object');
});
