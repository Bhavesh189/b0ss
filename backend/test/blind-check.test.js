/**
 * Blind reproduction gate (Cycle 3): code-run treatment/control pair,
 * bound-evidence selection, marker validation, artefact-pair mode for
 * state-changing methods, attempts/downgrade/merge, candidate class for
 * pre-blind records, and redaction. Filesystem + injected transport only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-blind-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const { captureHttpEvidence, readEvidence, evidenceRef, performRetest, verificationClass, countFindings, dedupeFindings, findingFingerprint } = await import('../src/services/evidence.js');
const { runBlindCheck, validateMarker, buildControlRequest } = await import('../src/services/blindCheck.js');
const { recordFinding, listFindings, buildHuntReport } = await import('../src/services/verification.js');
const { NoiseGovernor } = await import('../src/services/brakes.js');
const { lessonsForTarget } = await import('../src/services/memory.js');

const USER = '0123456789abcdef01234567';
let chatSeq = 0;
const chat = () => `blind-chat-${++chatSeq}`;
const MARKER = 'alice-private-invoice-4471';

async function artefact(chatId, { method = 'GET', url, actor = 'unauth', tool = 'http_fetch', status = 200, body = '', headers = {}, requestBody = '' }) {
  const ref = await captureHttpEvidence(USER, chatId, {
    request: { method, url, headers, body: requestBody },
    response: { status, headers: {}, body },
    tool, actor,
  });
  const { evidence } = await readEvidence(USER, chatId, ref.id);
  return { ref, artefact: evidence };
}

function blindArgs(chatId, over = {}) {
  return {
    bugClass: 'idor-access-control',
    target: 'https://api.example.com/users/2',
    fingerprint: findingFingerprint({ bugClass: 'idor-access-control', target: 'https://api.example.com/users/2' }),
    request: { method: 'GET', url: 'https://api.example.com/users/2', headers: { Cookie: 'session=bob-secret-cookie' } },
    blind: { actor: 'B', control: 'mutate-id', marker: MARKER },
    artefacts: [],
    existingRecords: [],
    assertScope: async () => {},
    transport: async () => ({ status: 404, headers: {}, body: '{"error":"not found"}' }),
    ...over,
  };
}

async function idorArtefacts(chatId) {
  const a = await artefact(chatId, {
    url: 'https://api.example.com/users/2', actor: 'A', tool: 'differential',
    body: `{"id":2,"invoice":"${MARKER}"}`,
  });
  const b = await artefact(chatId, {
    url: 'https://api.example.com/users/2', actor: 'B', tool: 'differential',
    body: `{"id":2,"invoice":"${MARKER}"}`,
  });
  return { a, b };
}

test('marker validation: generic/short rejected, specific/canary/email accepted', () => {
  assert.equal(validateMarker('welcome').ok, false);
  assert.equal(validateMarker('error page html').ok, false);
  assert.equal(validateMarker('short').ok, false);
  assert.equal(validateMarker('aaaaaaaa').ok, false);
  assert.equal(validateMarker(MARKER).ok, true);
  assert.equal(validateMarker('alice@example.com').ok, true);
  assert.equal(validateMarker('canary-9f3ka').ok, true);
});

test('tautology: homepage evidence + bare retest true is only suspected (no expectation)', async () => {
  const chatId = chat();
  const home = await artefact(chatId, {
    url: 'https://api.example.com/', actor: 'unauth',
    body: '<html><body>Welcome home</body></html>',
  });
  const retest = await performRetest(USER, chatId, {
    request: { method: 'GET', url: 'https://api.example.com/' },
    expect: {},
    assertScope: async () => {},
    transport: async () => ({ status: 200, headers: {}, body: '<html>anything</html>' }),
  });
  assert.equal(retest.outcome, 'reproduced', 'bare retest still reproduces (candidate leg)');
  const record = await recordFinding(USER, chatId, {
    title: 'Homepage tautology', bugClass: 'xss', target: 'https://api.example.com/',
    reproduction: 'GET / returns the homepage', reproduced: true,
    evidenceRefs: [home.ref], retest,
  });
  assert.equal(record.verificationClass, 'suspected', 'tautological retest earns not even candidate');
  assert.equal(record.status, 'unverified');
  assert.deepEqual(record.gateMissing, ['retest-expectation', 'blind-check']);
  const counts = countFindings(await listFindings(USER, chatId));
  assert.equal(counts.verificationClasses.evidenceVerified, 0);
  assert.equal(counts.verificationClasses.evidenceCandidate, 0);
  assert.equal(counts.uniqueEvidenceCandidate, 0);
});

test('IDOR differential pass with mutate-id; marker/credentials never persisted', async () => {
  const chatId = chat();
  const { a, b } = await idorArtefacts(chatId);
  const calls = [];
  const out = await runBlindCheck(USER, chatId, blindArgs(chatId, {
    artefacts: [a.artefact, b.artefact],
    transport: async (url, opts) => {
      calls.push({ url, headers: opts.headers });
      if (url.endsWith('/users/2')) return { status: 200, headers: {}, body: `{"id":2,"invoice":"${MARKER}"}` };
      return { status: 404, headers: {}, body: '{"error":"not found"}' };
    },
  }));
  assert.equal(out.blindCheck.outcome, 'passed', JSON.stringify(out.blindCheck.reasons));
  assert.equal(out.blindCheck.mode, 'live-pair');
  assert.equal(out.blindCheck.boundEvidenceId, b.ref.id);
  assert.equal(calls.length, 2, 'treatment + control, sequential');
  assert.ok(!calls[1].url.endsWith('/users/2'), 'control mutated the id');
  assert.equal(out.retest.outcome, 'reproduced');
  assert.equal(out.retest.scopeChecked, true);
  const persisted = JSON.stringify(out);
  assert.ok(!persisted.includes(MARKER), 'raw marker never in blindCheck/retest');
  assert.ok(!persisted.includes('bob-secret-cookie'), 'credentials never in blindCheck/retest');
  const treatment = await readEvidence(USER, chatId, out.blindCheck.treatment.evidenceRef.id);
  assert.ok(!JSON.stringify(treatment.evidence).includes(MARKER), 'marker scrubbed from blind artefact');
  assert.ok(!JSON.stringify(treatment.evidence).includes('bob-secret-cookie'), 'cookie redacted in blind artefact');

  const title = 'Blind IDOR lesson unique';
  const record = await recordFinding(USER, chatId, {
    title, bugClass: 'idor-access-control', target: 'https://api.example.com/users/2',
    reproduction: 'GET /users/2 as B returns A invoice', reproduced: true,
    evidenceRefs: [a.ref, b.ref], retest: out.retest, blindCheck: out.blindCheck,
  });
  assert.equal(record.verificationClass, 'evidence-verified');
  assert.equal(record.status, 'verified');
  assert.equal(record.blindAttempts.length, 1);
  const lessons = [...await lessonsForTarget(USER, 'api', 100), ...await lessonsForTarget(USER, 'web-app', 100)]
    .filter((l) => l.technique.includes(title) && l.outcome === 'worked');
  assert.equal(lessons.length, 1, 'blind-passed transition teaches once');
  const report = buildHuntReport({ title: 'Blind report', findings: [record] });
  assert.match(report, /## Confirmed findings \(evidence-verified\)/);
  assert.match(report, /Blind check:\*\* passed \(live-pair, control mutate-id, actor B\)/);
});

test('generic marker, unbound evidence, retest-artefact leg, reuse, actor mismatch: fail closed, zero requests', async () => {
  const chatId = chat();
  const { a, b } = await idorArtefacts(chatId);
  let calls = 0;
  const transport = async () => { calls += 1; return { status: 200, headers: {}, body: MARKER }; };

  const generic = await runBlindCheck(USER, chatId, blindArgs(chatId, {
    artefacts: [a.artefact, b.artefact], transport,
    blind: { actor: 'B', control: 'mutate-id', marker: 'welcome' },
  }));
  assert.equal(generic.blindCheck.outcome, 'failed');
  assert.ok(generic.blindCheck.reasons.includes('marker-generic'));

  const other = await artefact(chatId, {
    url: 'https://api.example.com/orders/2', actor: 'B', body: MARKER,
  });
  const unbound = await runBlindCheck(USER, chatId, blindArgs(chatId, {
    artefacts: [other.artefact], transport,
  }));
  assert.ok(unbound.blindCheck.reasons.includes('unbound-evidence'));

  const retestArt = await artefact(chatId, {
    url: 'https://api.example.com/users/2', actor: 'B', tool: 'retest', body: MARKER,
  });
  const retestLeg = await runBlindCheck(USER, chatId, blindArgs(chatId, {
    artefacts: [retestArt.artefact], transport,
  }));
  assert.ok(retestLeg.blindCheck.reasons.includes('unbound-evidence'), 'retest artefact cannot be the evidence leg');

  const reuse = await runBlindCheck(USER, chatId, blindArgs(chatId, {
    artefacts: [a.artefact, b.artefact], transport,
    existingRecords: [{ kind: 'finding', fingerprint: 'fp_other', evidenceRefs: [{ id: b.ref.id }] }],
  }));
  assert.ok(reuse.blindCheck.reasons.includes('evidence-reuse'));

  const mismatch = await runBlindCheck(USER, chatId, blindArgs(chatId, {
    artefacts: [a.artefact], transport,
  }));
  assert.ok(mismatch.blindCheck.reasons.includes('actor-mismatch'));

  const noReference = await runBlindCheck(USER, chatId, blindArgs(chatId, {
    artefacts: [b.artefact], transport,
  }));
  assert.ok(noReference.blindCheck.reasons.includes('missing-reference-artefact'));

  assert.equal(calls, 0, 'pre-flight failures make no requests');
});

test('public page strip-auth as unauth fails: control actor invalid', async () => {
  const chatId = chat();
  const pub = await artefact(chatId, {
    url: 'https://api.example.com/announcements', actor: 'unauth',
    body: '{"note":"public-announcement-2026"}',
  });
  const out = await runBlindCheck(USER, chatId, {
    bugClass: 'info-disclosure', target: 'https://api.example.com/announcements',
    request: { method: 'GET', url: 'https://api.example.com/announcements', headers: {} },
    blind: { actor: 'unauth', control: 'strip-auth', marker: 'public-announcement-2026' },
    artefacts: [pub.artefact],
    assertScope: async () => {},
    transport: async () => ({ status: 200, headers: {}, body: '{"note":"public-announcement-2026"}' }),
  });
  assert.equal(out.blindCheck.outcome, 'failed');
  assert.ok(out.blindCheck.reasons.includes('control-actor-invalid'));
});

test('strip-auth pass: B sees A marker, unauth control does not', async () => {
  const chatId = chat();
  const { a, b } = await idorArtefacts(chatId);
  const out = await runBlindCheck(USER, chatId, blindArgs(chatId, {
    artefacts: [a.artefact, b.artefact],
    blind: { actor: 'B', control: 'strip-auth', marker: MARKER },
    transport: async (url, opts) => (opts.headers.Cookie
      ? { status: 200, headers: {}, body: `{"invoice":"${MARKER}"}` }
      : { status: 401, headers: {}, body: '{"error":"login required"}' }),
  }));
  assert.equal(out.blindCheck.outcome, 'passed', JSON.stringify(out.blindCheck.reasons));
  assert.equal(out.blindCheck.control.actor, 'unauth');
});

test('reflected active payload benign-value passes; plain token and stored marker fail', async () => {
  const chatId = chat();
  const payload = '<svg data-canary=4471x>';
  const reflected = await artefact(chatId, {
    url: `https://api.example.com/search?q=${encodeURIComponent(payload)}`, actor: 'unauth',
    body: `<div>Results for ${payload}</div>`,
  });
  const pass = await runBlindCheck(USER, chatId, {
    bugClass: 'xss', target: 'https://api.example.com/search',
    request: { method: 'GET', url: `https://api.example.com/search?q=${encodeURIComponent(payload)}`, headers: {} },
    blind: { actor: 'unauth', control: 'benign-value', marker: payload, param: 'q' },
    artefacts: [reflected.artefact],
    assertScope: async () => {},
    transport: async (url) => {
      const q = new URL(url).searchParams.get('q');
      return { status: 200, headers: {}, body: `<div>Results for ${q}</div>` };
    },
  });
  assert.equal(pass.blindCheck.outcome, 'passed', JSON.stringify(pass.blindCheck.reasons));

  // Plain reflected token is not XSS proof.
  const plain = await artefact(chatId, {
    url: `https://api.example.com/search?q=${MARKER}`, actor: 'unauth',
    body: `<div>Results for ${MARKER}</div>`,
  });
  const plainFail = await runBlindCheck(USER, chatId, {
    bugClass: 'xss', target: 'https://api.example.com/search',
    request: { method: 'GET', url: `https://api.example.com/search?q=${MARKER}`, headers: {} },
    blind: { actor: 'unauth', control: 'benign-value', marker: MARKER, param: 'q' },
    artefacts: [plain.artefact],
    assertScope: async () => {},
    transport: async () => ({ status: 200, headers: {}, body: MARKER }),
  });
  assert.equal(plainFail.blindCheck.outcome, 'failed');
  assert.ok(plainFail.blindCheck.reasons.includes('reflection-not-proof'));

  const stored = await artefact(chatId, {
    url: 'https://api.example.com/comments?sort=new', actor: 'unauth',
    body: `<div>${MARKER}</div>`,
  });
  const fail = await runBlindCheck(USER, chatId, {
    bugClass: 'xss', target: 'https://api.example.com/comments',
    request: { method: 'GET', url: 'https://api.example.com/comments?sort=new', headers: {} },
    blind: { actor: 'unauth', control: 'benign-value', marker: MARKER, param: 'sort' },
    artefacts: [stored.artefact],
    assertScope: async () => {},
    transport: async () => ({ status: 200, headers: {}, body: `<div>${MARKER}</div>` }),
  });
  assert.equal(fail.blindCheck.outcome, 'failed');
  assert.ok(fail.blindCheck.reasons.includes('param-not-bound'));
});

test('drop-param POST is artefact-pair only (never live-duplicated); POST mutate-id never replays live', async () => {
  const chatId = chat();
  const payload = '<svg data-canary=9917z>';
  const treatment = await artefact(chatId, {
    method: 'POST', url: 'https://api.example.com/preview', actor: 'unauth', tool: 'differential',
    requestBody: JSON.stringify({ q: payload }),
    body: JSON.stringify({ html: payload }),
  });
  const control = await artefact(chatId, {
    method: 'POST', url: 'https://api.example.com/preview', actor: 'unauth', tool: 'differential',
    requestBody: JSON.stringify({}),
    body: JSON.stringify({ html: 'empty' }),
  });
  let calls = 0;
  const out = await runBlindCheck(USER, chatId, {
    bugClass: 'xss', target: 'https://api.example.com/preview',
    request: { method: 'POST', url: 'https://api.example.com/preview', headers: {}, body: JSON.stringify({ q: payload }) },
    blind: { actor: 'unauth', control: 'drop-param', marker: payload, param: 'q' },
    artefacts: [treatment.artefact, control.artefact],
    assertScope: async () => {},
    transport: async () => { calls += 1; return { status: 200, headers: {}, body: payload }; },
  });
  assert.equal(out.blindCheck.outcome, 'passed', JSON.stringify(out.blindCheck.reasons));
  assert.equal(out.blindCheck.mode, 'artefact-pair');
  assert.equal(calls, 0, 'POST pair is never replayed live (no duplication)');

  const blocked = await runBlindCheck(USER, chatId, {
    bugClass: 'idor-access-control', target: 'https://api.example.com/users/2',
    request: { method: 'POST', url: 'https://api.example.com/users/2', headers: {} },
    blind: { actor: 'B', control: 'mutate-id', marker: MARKER },
    artefacts: [],
    assertScope: async () => {},
    transport: async () => { calls += 1; return { status: 200, headers: {}, body: MARKER }; },
  });
  assert.equal(blocked.blindCheck.mode, 'artefact-pair');
  assert.equal(calls, 0);
});

test('DELETE: no differential pair blocked with zero fresh requests; artefact pair passes with zero fresh', async () => {
  const chatId = chat();
  let calls = 0;
  const transport = async () => { calls += 1; return { status: 200, headers: {}, body: MARKER }; };
  const solo = await artefact(chatId, {
    method: 'DELETE', url: 'https://api.example.com/users/2', actor: 'B', body: `{"deleted":"${MARKER}"}`,
  });
  const blocked = await runBlindCheck(USER, chatId, blindArgs(chatId, {
    request: { method: 'DELETE', url: 'https://api.example.com/users/2', headers: {} },
    blind: { actor: 'B', control: 'strip-auth', marker: MARKER },
    artefacts: [solo.artefact], transport,
  }));
  assert.equal(blocked.blindCheck.outcome, 'blocked');
  assert.ok(blocked.blindCheck.reasons.includes('artefact-pair-required'));
  assert.equal(calls, 0, 'state-changing method never replayed');

  const a = await artefact(chatId, {
    method: 'DELETE', url: 'https://api.example.com/users/2', actor: 'A', tool: 'differential',
    body: `{"deleted":"${MARKER}"}`,
  });
  const b = await artefact(chatId, {
    method: 'DELETE', url: 'https://api.example.com/users/2', actor: 'B', tool: 'differential',
    body: `{"deleted":"${MARKER}"}`,
  });
  const unauth = await artefact(chatId, {
    method: 'DELETE', url: 'https://api.example.com/users/2', actor: 'unauth', tool: 'differential',
    status: 401, body: '{"error":"login required"}',
  });
  const pass = await runBlindCheck(USER, chatId, blindArgs(chatId, {
    request: { method: 'DELETE', url: 'https://api.example.com/users/2', headers: {} },
    blind: { actor: 'B', control: 'strip-auth', marker: MARKER },
    artefacts: [a.artefact, b.artefact, unauth.artefact], transport,
  }));
  assert.equal(pass.blindCheck.outcome, 'passed', JSON.stringify(pass.blindCheck.reasons));
  assert.equal(pass.blindCheck.mode, 'artefact-pair');
  assert.equal(pass.blindCheck.control.source, 'artefact');
  assert.equal(calls, 0, 'artefact pair makes zero fresh requests');
});

test('scope hop forbidden throws; governor 429/backoff is error with no retry', async () => {
  const chatId = chat();
  const { a, b } = await idorArtefacts(chatId);
  await assert.rejects(
    runBlindCheck(USER, chatId, blindArgs(chatId, {
      artefacts: [a.artefact, b.artefact],
      assertScope: async (url) => {
        if (url.includes('outside.example.net')) {
          const err = new Error('out of scope');
          err.code = 'forbidden';
          throw err;
        }
      },
      transport: async () => ({ status: 302, headers: { location: 'https://outside.example.net/x' }, body: '' }),
    })),
    (err) => err.code === 'forbidden',
  );

  let calls = 0;
  const limited = await runBlindCheck(USER, chatId, blindArgs(chatId, {
    artefacts: [a.artefact, b.artefact],
    transport: async () => { calls += 1; return { status: 429, headers: {}, body: 'slow down' }; },
  }));
  assert.equal(limited.blindCheck.outcome, 'error');
  assert.ok(limited.blindCheck.reasons.includes('rate-limited'));
  assert.equal(calls, 1, 'no retry through 429, control not sent');

  const governor = new NoiseGovernor({ baseBackoffMs: 60000 });
  governor.recordResponse('api.example.com', 429, {});
  calls = 0;
  const braked = await runBlindCheck(USER, chatId, blindArgs(chatId, {
    artefacts: [a.artefact, b.artefact],
    governor,
    transport: async () => { calls += 1; return { status: 200, headers: {}, body: MARKER }; },
  }));
  assert.equal(braked.blindCheck.outcome, 'error');
  assert.ok(braked.blindCheck.reasons.some((r) => r.startsWith('governor-')));
  assert.equal(calls, 0);
});

test('attempts cap, latest-wins downgrade, merge with different evidence replaces pass', async () => {
  const chatId = chat();
  const { a, b } = await idorArtefacts(chatId);
  const passingTransport = async (url) => (url.endsWith('/users/2')
    ? { status: 200, headers: {}, body: `{"invoice":"${MARKER}"}` }
    : { status: 404, headers: {}, body: '{"error":"not found"}' });
  const first = await runBlindCheck(USER, chatId, blindArgs(chatId, {
    artefacts: [a.artefact, b.artefact], transport: passingTransport,
  }));
  assert.equal(first.blindCheck.outcome, 'passed');
  const base = {
    title: 'Downgrade IDOR', bugClass: 'idor-access-control', target: 'https://api.example.com/users/2',
    reproduction: 'GET /users/2 as B', reproduced: true, evidenceRefs: [a.ref, b.ref],
  };
  let record = await recordFinding(USER, chatId, { ...base, retest: first.retest, blindCheck: first.blindCheck });
  assert.equal(record.verificationClass, 'evidence-verified');

  // Attempts exhausted: no attempt ran, prior pass stands.
  let calls = 0;
  const exhausted = await runBlindCheck(USER, chatId, blindArgs(chatId, {
    artefacts: [a.artefact, b.artefact], priorAttempts: 3,
    transport: async () => { calls += 1; return { status: 200, headers: {}, body: MARKER }; },
  }));
  assert.equal(exhausted.blindCheck.outcome, 'blocked');
  assert.ok(exhausted.blindCheck.reasons.includes('attempts-exhausted'));
  assert.equal(calls, 0);
  record = await recordFinding(USER, chatId, { ...base, retest: first.retest, blindCheck: exhausted.blindCheck });
  assert.equal(record.verificationClass, 'evidence-verified', 'attempts-exhausted does not downgrade');
  assert.equal(record.blindAttempts.length, 1, 'no summary appended for a non-attempt');

  // Newer failed attempt (marker now in control too) downgrades the pass.
  const second = await runBlindCheck(USER, chatId, blindArgs(chatId, {
    artefacts: [a.artefact, b.artefact],
    transport: async () => ({ status: 200, headers: {}, body: `{"invoice":"${MARKER}"}` }),
  }));
  assert.equal(second.blindCheck.outcome, 'failed');
  record = await recordFinding(USER, chatId, { ...base, retest: second.retest, blindCheck: second.blindCheck });
  assert.equal(record.verificationClass, 'evidence-candidate', 'latest blind attempt wins');
  assert.equal(record.status, 'unverified');
  assert.equal(record.blindAttempts.length, 2);
});

test('compat: pre-blind evidence record reads candidate; dedup strength blind > candidate > legacy', () => {
  const candidate = {
    id: 'c1', kind: 'finding', status: 'verified', bugClass: 'idor',
    target: 'https://api.example.com/users/2', reproduction: 'steps',
    evidenceRefs: [{ id: 'ev_1', hash: 'h', tool: 'http_fetch' }],
    retest: { scopeChecked: true, outcome: 'reproduced', expect: { status: 200 } },
  };
  assert.equal(verificationClass(candidate), 'evidence-candidate', 'no grandfathering');
  const legacy = { ...candidate, id: 'l1', evidenceRefs: undefined, retest: undefined };
  assert.equal(verificationClass(legacy), 'legacy-verified');
  assert.equal(dedupeFindings([legacy, candidate])[0].id, 'c1', 'candidate beats legacy');
  const blind = {
    ...candidate, id: 'b1',
    blindCheck: {
      outcome: 'passed', boundEvidenceId: 'ev_1', checks: { scopeChecked: true },
    },
  };
  assert.equal(verificationClass(blind), 'evidence-verified');
  assert.equal(dedupeFindings([candidate, blind])[0].id, 'b1', 'blind beats candidate');
  const counts = countFindings([blind, candidate, legacy,
    { id: 'o1', kind: 'observation', status: 'unverified' }]);
  assert.deepEqual(counts.verificationClasses, {
    evidenceVerified: 1, evidenceCandidate: 0, legacyVerified: 0, suspected: 1,
  }, 'same fingerprint dedupes to the blind-passed record');
  assert.equal(counts.evidenceCandidate, 1, 'raw candidate count still reported');
});

test('control construction stays on host/template and strips auth headers', () => {
  const strip = buildControlRequest('strip-auth', {
    method: 'GET', url: 'https://api.example.com/users/2',
    headers: { Authorization: 'Bearer x', Cookie: 's=1', 'X-Api-Key': 'k', Accept: 'application/json' },
  }, { claimActor: 'B' });
  assert.deepEqual(Object.keys(strip.request.headers), ['Accept']);
  assert.equal(strip.actor, 'unauth');
  const mutate = buildControlRequest('mutate-id', {
    method: 'GET', url: 'https://api.example.com/users/2?tab=info', headers: {},
  }, { claimActor: 'B' });
  assert.match(mutate.request.url, /^https:\/\/api\.example\.com\/users\/\d+\?tab=info$/);
  assert.ok(!mutate.request.url.endsWith('/users/2?tab=info'));
  const noId = buildControlRequest('mutate-id', {
    method: 'GET', url: 'https://api.example.com/profile', headers: {},
  }, { claimActor: 'B' });
  assert.equal(noId.error, 'mutate-id-no-id-found');
});
