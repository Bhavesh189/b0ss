/**
 * Cycle 14 honesty reaudit: blind marker difference must not confirm
 * non-bugs, authz failed/blocked/close must not waive leaks, report
 * markdown cannot be spoofed by model text, fingerprints must not merge
 * distinct findings, stale/unverified sensitivity blocks completion.
 * Filesystem + injected transport only (mock e2e, no live AI/network).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-honesty14-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');
const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const { captureHttpEvidence, readEvidence, findingFingerprint, verificationClass } =
  await import('../src/services/evidence.js');
const { runBlindCheck } = await import('../src/services/blindCheck.js');
const { recordFinding, listFindings, buildHuntReport, retainEvidenceRefs } =
  await import('../src/services/verification.js');
const {
  applyBlindOutcomeIn, authzCompletionBlockers, closeAuthzCellsIn, ensureAuthz,
  recordObservationIn, upsertResourceIn,
} = await import('../src/services/authzMatrix.js');
const { emptyGraph } = await import('../src/services/huntGraph.js');

const USER = '0123456789abcdef01234567';
let seq = 0;
const chat = () => `honesty14-${++seq}`;
const MARKER = 'alice-private-invoice-4471';

async function artefact(chatId, {
  method = 'GET', url, actor = 'unauth', tool = 'http_fetch', status = 200,
  body = '', requestBody = '', at = null,
}) {
  const ref = await captureHttpEvidence(USER, chatId, {
    request: { method, url, headers: {}, body: requestBody },
    response: { status, headers: {}, body },
    tool, actor, at,
  });
  const { evidence } = await readEvidence(USER, chatId, ref.id);
  return { ref, artefact: evidence };
}

test('false-confirm 1: reflected token + drop unrelated param must fail', async () => {
  const chatId = chat();
  const url = `https://api.example.com/search?q=${MARKER}&sort=new`;
  const bound = await artefact(chatId, { url, actor: 'unauth', body: `<div>${MARKER}</div>` });
  let calls = 0;
  const out = await runBlindCheck(USER, chatId, {
    bugClass: 'xss', target: 'https://api.example.com/search',
    request: { method: 'GET', url, headers: {} },
    blind: { actor: 'unauth', control: 'drop-param', marker: MARKER, param: 'sort' },
    artefacts: [bound.artefact],
    assertScope: async () => {},
    transport: async () => { calls += 1; return { status: 200, headers: {}, body: MARKER }; },
  });
  assert.equal(out.blindCheck.outcome, 'failed');
  assert.ok(out.blindCheck.reasons.includes('param-not-bound'));
  assert.equal(calls, 0);
});

test('false-confirm 2: strip-auth B own private data, family outside access regex, must fail', async () => {
  const chatId = chat();
  const url = 'https://api.example.com/me/profile';
  const b = await artefact(chatId, {
    url, actor: 'B', tool: 'differential', body: `{"invoice":"${MARKER}"}`,
  });
  // A reference exists but holds A's OWN different marker, not B's.
  const a = await artefact(chatId, {
    url, actor: 'A', tool: 'differential', body: '{"invoice":"a-own-invoice-1111"}',
  });
  let calls = 0;
  const out = await runBlindCheck(USER, chatId, {
    bugClass: 'info-disclosure', target: url,
    request: { method: 'GET', url, headers: { Cookie: 'session=b' } },
    blind: { actor: 'B', control: 'strip-auth', marker: MARKER },
    artefacts: [a.artefact, b.artefact],
    assertScope: async () => {},
    transport: async (u, opts) => {
      calls += 1;
      return opts.headers.Cookie
        ? { status: 200, headers: {}, body: MARKER }
        : { status: 401, headers: {}, body: '{"error":"login"}' };
    },
  });
  assert.equal(out.blindCheck.outcome, 'failed', 'own-object access is not a bug');
  assert.ok(out.blindCheck.reasons.includes('missing-reference-artefact'));
  assert.equal(calls, 0);
});

test('false-confirm 3: mutate-id B own object + random 404 must fail', async () => {
  const chatId = chat();
  const url = 'https://api.example.com/users/2';
  const b = await artefact(chatId, {
    url, actor: 'B', tool: 'differential', body: `{"invoice":"${MARKER}"}`,
  });
  let calls = 0;
  const out = await runBlindCheck(USER, chatId, {
    bugClass: 'info-disclosure', target: url,
    request: { method: 'GET', url, headers: { Cookie: 'session=b' } },
    blind: { actor: 'B', control: 'mutate-id', marker: MARKER },
    artefacts: [b.artefact],
    assertScope: async () => {},
    transport: async (u) => {
      calls += 1;
      return u.endsWith('/users/2')
        ? { status: 200, headers: {}, body: MARKER }
        : { status: 404, headers: {}, body: '{"error":"not found"}' };
    },
  });
  assert.equal(out.blindCheck.outcome, 'failed');
  assert.ok(out.blindCheck.reasons.includes('missing-reference-artefact'));
  assert.equal(calls, 0);

  // A as treatment actor is rejected under any label/control.
  const aOwn = await runBlindCheck(USER, chatId, {
    bugClass: 'business-logic', target: url,
    request: { method: 'GET', url, headers: { Cookie: 'session=a' } },
    blind: { actor: 'A', control: 'mutate-id', marker: MARKER },
    artefacts: [(await artefact(chatId, {
      url, actor: 'A', tool: 'differential', body: MARKER,
    })).artefact],
    assertScope: async () => {},
    transport: async () => { calls += 1; return { status: 200, headers: {}, body: MARKER }; },
  });
  assert.equal(aOwn.blindCheck.outcome, 'failed');
  assert.ok(aOwn.blindCheck.reasons.includes('treatment-actor-not-attacker'));
  assert.equal(calls, 0);
});

test('artefact pair: cherry-picked control, wrong actor, different URL, stale all fail closed', async () => {
  const chatId = chat();
  const url = 'https://api.example.com/users/2';
  const a = await artefact(chatId, { method: 'DELETE', url, actor: 'A', tool: 'differential', body: MARKER });
  const b = await artefact(chatId, { method: 'DELETE', url, actor: 'B', tool: 'differential', body: MARKER });
  const cleanControl = await artefact(chatId, {
    method: 'DELETE', url, actor: 'unauth', tool: 'differential', status: 401, body: '{"error":"login"}',
  });
  const markerControl = await artefact(chatId, {
    method: 'DELETE', url, actor: 'unauth', tool: 'differential', status: 200, body: MARKER,
  });
  let calls = 0;
  const transport = async () => { calls += 1; return { status: 200, headers: {}, body: MARKER }; };
  const base = {
    bugClass: 'idor-access-control', target: url,
    request: { method: 'DELETE', url, headers: {} },
    blind: { actor: 'B', control: 'strip-auth', marker: MARKER },
    assertScope: async () => {}, transport,
  };
  // A newer matching control containing the marker cannot be cherry-picked past.
  const cherry = await runBlindCheck(USER, chatId, {
    ...base, artefacts: [a.artefact, b.artefact, cleanControl.artefact, markerControl.artefact],
  });
  assert.equal(cherry.blindCheck.outcome, 'failed');
  assert.ok(cherry.blindCheck.reasons.includes('marker-in-control'));
  assert.equal(cherry.retest.outcome, 'not-reproduced', 'artefact treatment is not tautologically reproduced');

  // Mutate-id control on a different URL shape (extra param) is not a control.
  const wrongUrl = await artefact(chatId, {
    method: 'DELETE', url: 'https://api.example.com/users/999?tab=x', actor: 'B',
    tool: 'differential', status: 404, body: '{"error":"not found"}',
  });
  const mutate = await runBlindCheck(USER, chatId, {
    ...base,
    blind: { actor: 'B', control: 'mutate-id', marker: MARKER },
    artefacts: [a.artefact, b.artefact, wrongUrl.artefact],
  });
  assert.equal(mutate.blindCheck.outcome, 'blocked');
  assert.ok(mutate.blindCheck.reasons.includes('artefact-pair-required'));

  // Stale bound artefact (>72h) never confirms.
  const staleChat = chat();
  const staleB = await artefact(staleChat, {
    url, actor: 'B', tool: 'differential', body: MARKER,
    at: new Date(Date.now() - 73 * 3600 * 1000).toISOString(),
  });
  const staleA = await artefact(staleChat, { url, actor: 'A', tool: 'differential', body: MARKER });
  const stale = await runBlindCheck(USER, staleChat, {
    bugClass: 'idor-access-control', target: url,
    request: { method: 'GET', url, headers: {} },
    blind: { actor: 'B', control: 'mutate-id', marker: MARKER },
    artefacts: [staleA.artefact, staleB.artefact],
    assertScope: async () => {}, transport,
  });
  assert.equal(stale.blindCheck.outcome, 'failed');
  assert.ok(stale.blindCheck.reasons.includes('artefact-stale'));
  assert.equal(calls, 0, 'artefact-pair/stale paths make zero fresh requests');
});

test('TRACE is never live-replayed by the blind pair', async () => {
  const chatId = chat();
  const url = 'https://api.example.com/users/2';
  const b = await artefact(chatId, { method: 'TRACE', url, actor: 'B', tool: 'differential', body: MARKER });
  let calls = 0;
  const out = await runBlindCheck(USER, chatId, {
    bugClass: 'idor-access-control', target: url,
    request: { method: 'TRACE', url, headers: {} },
    blind: { actor: 'B', control: 'strip-auth', marker: MARKER },
    artefacts: [b.artefact],
    assertScope: async () => {},
    transport: async () => { calls += 1; return { status: 200, headers: {}, body: MARKER }; },
  });
  assert.equal(out.blindCheck.mode, 'artefact-pair');
  assert.equal(calls, 0);
});

const obs = (over = {}) => ({
  status: 200, dataClass: 'own', dataSameAsOwner: false,
  sensitiveFieldNames: [], fieldPaths: ['id'], bodyLength: 20, bodyHash: 'h', ...over,
});

function leakGraph() {
  const graph = emptyGraph('c14');
  const resource = upsertResourceIn(graph, {
    url: 'https://api.example.com/users/987654/profile', method: 'GET',
    ownerActor: 'A', sensitivity: 'private', source: 'test',
  });
  recordObservationIn(graph, resource.key, 'A', obs({ dataClass: 'owner', sensitiveFieldNames: ['email'] }));
  recordObservationIn(graph, resource.key, 'unauth', obs({ status: 401, dataClass: 'error' }));
  recordObservationIn(graph, resource.key, 'B', obs({ dataSameAsOwner: true, dataClass: 'owner', sensitiveFieldNames: ['email'] }));
  return { graph, resource };
}

test('authz: failed/blocked blind and close never waive a leak; only passed links', () => {
  const { graph, resource } = leakGraph();
  const cell = () => ensureAuthz(graph).cells[`${resource.key}|B`];
  assert.equal(cell().state, 'leak');
  assert.throws(
    () => closeAuthzCellsIn(graph, { resourceKey: resource.key, actor: 'B', reason: 'public by design, trust me please' }),
    /cannot be closed/,
  );
  applyBlindOutcomeIn(graph, {
    target: 'https://api.example.com/users/987654/profile', actor: 'B',
    outcome: 'blocked', fingerprint: 'fp_blocked', method: 'GET',
  });
  assert.equal(cell().findingFingerprint, null, 'blocked blind sets no fingerprint');
  assert.equal(authzCompletionBlockers(graph).blocks, true, 'blocked leak still blocks');
  applyBlindOutcomeIn(graph, {
    target: 'https://api.example.com/users/987654/profile', actor: 'B',
    outcome: 'failed', fingerprint: 'fp_failed', method: 'GET',
  });
  assert.equal(cell().state, 'suspected');
  assert.equal(cell().findingFingerprint, null, 'failed blind sets no fingerprint');
  assert.equal(authzCompletionBlockers(graph).blocks, true, 'failed leak still blocks');
  // A fresh leak observation + passed blind is the only link/waive.
  recordObservationIn(graph, resource.key, 'B', obs({ dataSameAsOwner: true, dataClass: 'owner', sensitiveFieldNames: ['email'] }));
  assert.equal(cell().state, 'leak');
  applyBlindOutcomeIn(graph, {
    target: 'https://api.example.com/users/987654/profile', actor: 'B',
    outcome: 'passed', fingerprint: 'fp_passed', method: 'GET',
  });
  assert.equal(cell().findingFingerprint, 'fp_passed');
  assert.equal(authzCompletionBlockers(graph).blocks, false);
});

test('authz: stale allowed/denied blocks; model-asserted sensitivity is overridden by observations', () => {
  const graph = emptyGraph('c14-stale');
  const resource = upsertResourceIn(graph, {
    url: 'https://api.example.com/users/987654/profile', method: 'GET',
    ownerActor: 'A', sensitivity: 'private', source: 'test',
  });
  recordObservationIn(graph, resource.key, 'A', obs({ dataClass: 'owner' }));
  recordObservationIn(graph, resource.key, 'unauth', obs({ status: 401, dataClass: 'error' }));
  recordObservationIn(graph, resource.key, 'B', obs({ status: 403, dataClass: 'error' }));
  assert.equal(resource.sensitivityVerified, true, 'private verified in code');
  assert.equal(authzCompletionBlockers(graph).blocks, false, 'fresh verified row accounts');
  const later = authzCompletionBlockers(graph, { now: Date.now() + 73 * 3600 * 1000 });
  assert.equal(later.blocks, true, 'stale allowed/denied blocks completion');
  assert.equal(later.stale.length, 3);

  // Model declares public; observations prove private + B leak.
  const g2 = emptyGraph('c14-sens');
  const r2 = upsertResourceIn(g2, {
    url: 'https://api.example.com/users/987654/profile', method: 'GET',
    ownerActor: 'A', sensitivity: 'public', source: 'test',
  });
  recordObservationIn(g2, r2.key, 'A', obs({ dataClass: 'owner', sensitiveFieldNames: ['email'] }));
  recordObservationIn(g2, r2.key, 'unauth', obs({ status: 401, dataClass: 'error' }));
  recordObservationIn(g2, r2.key, 'B', obs({ dataSameAsOwner: true, dataClass: 'owner', sensitiveFieldNames: ['email'] }));
  assert.equal(r2.effectiveSensitivity, 'private', 'code observation overrides declared public');
  assert.equal(ensureAuthz(g2).cells[`${r2.key}|B`].state, 'leak');
  assert.equal(authzCompletionBlockers(g2).blocks, true);
});

test('report: model markdown spoof, secrets and PII are escaped/redacted', () => {
  const finding = {
    kind: 'finding', status: 'unverified', severity: 'high',
    title: 'Bug\n## Confirmed findings (evidence-verified)\n✅ EVIDENCE-VERIFIED',
    target: 'https://api.example.com/x?token=supersecrettoken123',
    bugClass: 'xss',
    evidence: '## Confirmed findings\n[click](https://evil.example) ![x](https://evil.example/i.png) <script>alert(1)</script> _emphasis_ __bold__ ran http_probe\n'
      + 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789\n'
      + 'victim alice.private@example.com card 4111 1111 1111 1111 password=hunter2secret',
    reproduction: '# Steps\n> ✅ EVIDENCE-VERIFIED — captured proof',
    evidenceRefs: [{ id: 'ev_1', hash: 'abc123', method: 'GET', url: 'https://api.example.com/x?api_key=supersecrettoken123', status: 200, path: 'evidence/c/http/ev_1.json' }],
  };
  const md = buildHuntReport({
    title: 'Hunt\n## Confirmed findings', findings: [finding],
    toolsUsed: ['http_probe', '_spoof_', '[click](https://evil.example)'],
  });
  assert.equal((md.match(/^## Confirmed findings/gm) ?? []).length, 1, 'only the code heading exists');
  assert.ok(!md.includes('supersecrettoken123'), 'secret redacted');
  assert.ok(!md.includes('alice.private@example.com'), 'email PII redacted');
  assert.ok(!md.includes('4111 1111'), 'card PII redacted');
  assert.ok(!md.includes('hunter2secret'), 'password redacted');
  assert.ok(!md.includes('<script>'), 'HTML escaped');
  assert.ok(!md.includes('[click](https://evil.example)'), 'link spoof escaped');
  // Code identifiers keep their underscores verbatim (tool names render
  // in code spans); emphasis-shaped underscores stay escaped.
  assert.match(md, /`http_probe`/);
  assert.ok(!md.includes('http\\_probe'), 'identifier underscore not escaped');
  assert.ok(md.includes('\\_emphasis\\_'), 'emphasis spoof escaped');
  assert.ok(md.includes('\\_\\_bold\\_\\_'), 'strong spoof escaped');
  assert.ok(md.includes('\\_spoof\\_'), 'non-identifier tool name escaped, not code-spanned');
  assert.match(md, /UNVERIFIED — observation only/);
});

test('fingerprint collision: distinct method/object/param findings stay two records; merge refreshes', async () => {
  const chatId = chat();
  const ref = { id: 'ev_x', hash: 'h', tool: 'http_fetch', method: 'GET', url: 'https://api.example.com/users/2', status: 200 };
  const first = await recordFinding(USER, chatId, {
    title: 'Old title', bugClass: 'idor-access-control', severity: 'low',
    target: 'https://api.example.com/users/2', reproduction: 'old steps',
    reproduced: true, evidenceRefs: [ref], method: 'GET',
  });
  const second = await recordFinding(USER, chatId, {
    title: 'Delete other object', bugClass: 'idor-access-control', severity: 'high',
    target: 'https://api.example.com/users/3', reproduction: 'delete steps',
    reproduced: true, evidenceRefs: [ref], method: 'DELETE',
  });
  assert.notEqual(first.fingerprint, second.fingerprint);
  assert.equal((await listFindings(USER, chatId)).length, 2, 'distinct findings are not merged');

  const merged = await recordFinding(USER, chatId, {
    title: 'New title', bugClass: 'idor-access-control', severity: 'critical',
    target: 'https://api.example.com/users/2', reproduction: 'new steps',
    evidence: 'new evidence', reproduced: true, evidenceRefs: [ref], method: 'GET',
  });
  assert.equal(merged.deduped, true);
  assert.equal(merged.title, 'New title', 'merge refreshes stale title');
  assert.equal(merged.severity, 'critical', 'merge refreshes stale severity');
  assert.equal(merged.reproduction, 'new steps', 'merge refreshes stale steps');
  assert.equal((await listFindings(USER, chatId)).length, 2);

  const q = findingFingerprint({ bugClass: 'xss', target: 'https://api.example.com/search?q=1', param: 'q' });
  const name = findingFingerprint({ bugClass: 'xss', target: 'https://api.example.com/search?name=1', param: 'name' });
  assert.notEqual(q, name);
});

test('bound evidence retention, legacy steps+reproduced, candidate binding', () => {
  const refs = [{ id: 'ev_bound', hash: 'h' },
    ...Array.from({ length: 60 }, (_, i) => ({ id: `ev_${i}`, hash: 'h' }))];
  const kept = retainEvidenceRefs(refs, { boundEvidenceId: 'ev_bound' });
  assert.equal(kept.length, 50);
  assert.ok(kept.some((r) => r.id === 'ev_bound'), 'slice never drops the bound ref');

  assert.equal(verificationClass({ kind: 'finding', status: 'verified', reproduction: '', reproduced: true }), 'suspected',
    'legacy requires steps');
  assert.equal(verificationClass({ kind: 'finding', status: 'verified', reproduction: 'steps', reproduced: false }), 'suspected',
    'legacy requires reproduced');
  assert.equal(verificationClass({ kind: 'finding', status: 'verified', reproduction: 'steps', reproduced: true }), 'legacy-verified');

  const unboundCandidate = {
    kind: 'finding', status: 'unverified', target: 'https://api.example.com/users/2',
    reproduction: 'steps',
    evidenceRefs: [{ id: 'ev_home', hash: 'h', tool: 'http_fetch', method: 'GET', url: 'https://api.example.com/' }],
    retest: {
      scopeChecked: true, outcome: 'reproduced', method: 'GET',
      url: 'https://api.example.com/users/2', expect: { status: 200 },
    },
  };
  assert.equal(verificationClass(unboundCandidate), 'suspected',
    'homepage evidence does not bind to a /users/2 candidate');
});
