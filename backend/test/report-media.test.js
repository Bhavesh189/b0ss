/**
 * Cycle 20 — elite report media:
 *  - bound recording + key-step screenshots, hashed manifest, Library;
 *  - honesty ladder: elite only when reproduction matched in code AND
 *    finding evidence-verified; failed/partial/candidate/no-expectation
 *    media labelled, never proof; nothing fabricated when unavailable;
 *  - capture ladder: playwright recordVideo -> frame-sequence-ffmpeg ->
 *    frame-sequence, each labelled; oversize recording discarded;
 *  - caps/dedup/attempts/retention/cleanup, redaction, owner-only
 *    serving + path safety, report embedding + code appendix;
 *  - planner media intent, manager media-claim review, browse gate.
 * Fake browser/ffmpeg only — no real Chromium, Mongo, AI or hunts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-media-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore, getStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const {
  recordReproductionMedia, readMedia, listHuntMedia, cleanupHuntMedia,
  mediaStorageStatus, mediaPresentation, sanitizeStepLabel, MEDIA_CAPS,
} = await import('../src/services/huntMedia.js');
const {
  recordFinding, listFindings, attachFindingMedia, buildHuntReport,
  mediaAppendixMarkdown,
} = await import('../src/services/verification.js');
const { guessMime, isPreviewable, categoryOf, listFiles, openSignedDownload } =
  await import('../src/services/files.js');
const { resolveWorkspacePath } = await import('../src/storage/workspace.js');
const { clampViewport, maskSensitiveFields } = await import('../src/services/browser.js');
const { redactForLog } = await import('../src/lib/redact.js');
const { generateIntents } = await import('../src/services/huntPlan.js');
const { reviewResult } = await import('../src/services/huntManager.js');
const { browseGateBlocksTool } = await import('../src/services/huntBrowse.js');
const { workerToolAllowlist, TARGET_FACING_TOOLS } = await import('../src/services/tools.js');

const USER = '0123456789abcdef01234567';
const OTHER = '0123456789abcdef01234568';
let seq = 0;
const chat = () => `media-chat-${++seq}`;
const TARGET = 'https://app.example.com/users/2';

function verifiedFinding(over = {}) {
  return {
    id: 'fnd_media1', kind: 'finding', title: 'IDOR on user profile',
    bugClass: 'idor-access-control', severity: 'high', target: TARGET,
    evidence: 'B read A profile', reproduction: 'As B, open /users/2',
    status: 'verified', reproduced: true, fingerprint: 'fp_media1',
    evidenceRefs: [{
      id: 'ev_bound1', hash: 'a'.repeat(64), tool: 'differential_test',
      method: 'GET', url: TARGET, status: 200, actor: 'B',
    }],
    retest: { scopeChecked: true, outcome: 'reproduced', method: 'GET', url: TARGET, status: 200, blind: true },
    blindCheck: {
      outcome: 'passed', mode: 'artefact-pair', controlKind: 'mutate-id',
      claimActor: 'B', boundEvidenceId: 'ev_bound1', checks: { scopeChecked: true },
    },
    ...over,
  };
}

/** Fake Playwright session: hooks + screenshots + optional video file. */
function fakeRunner({
  finalText = 'Profile of Alice alice@example.com', finalUrl = TARGET,
  status = 200, videoBytes = 4096, failAfterSteps = null, note = null,
  presentSelectors = [],
} = {}) {
  let shot = 0;
  return async ({ url, steps, videoDir, hooks, finalCheck }) => {
    if (note) return { ok: false, note, steps: [] };
    let currentUrl = url;
    const page = {
      url: () => currentUrl,
      screenshot: async ({ type } = {}) => {
        shot += 1;
        const head = type === 'jpeg' ? Buffer.from([0xff, 0xd8, 0xff]) : Buffer.from([0x89, 0x50, 0x4e, 0x47]);
        return Buffer.concat([head, Buffer.from(`frame-${shot}-${'x'.repeat(64)}`)]);
      },
      $: async (sel) => (presentSelectors.includes(sel) ? {} : null),
    };
    await hooks.onStart(page, { url: currentUrl, status });
    const done = [];
    for (let i = 0; i < steps.length; i += 1) {
      if (failAfterSteps != null && i >= failAfterSteps) {
        let videoPath = null;
        if (videoBytes) {
          videoPath = path.join(videoDir, 'page@fake.webm');
          await fsp.writeFile(videoPath, Buffer.alloc(videoBytes, 7));
        }
        return {
          ok: false, error: 'page crashed mid-reproduction', url: currentUrl,
          steps: done, network: [], videoPath, partial: Boolean(videoPath),
        };
      }
      if (steps[i].action === 'goto') currentUrl = steps[i].url;
      done.push({ action: steps[i].action, ok: true, url: currentUrl });
      await hooks.afterStep(page, { step: steps[i], index: i, url: currentUrl });
    }
    currentUrl = finalUrl;
    await finalCheck(page, { url: currentUrl, status, text: finalText });
    await hooks.onEnd(page, { url: currentUrl, status });
    let videoPath = null;
    if (videoBytes) {
      videoPath = path.join(videoDir, 'page@fake.webm');
      await fsp.writeFile(videoPath, Buffer.alloc(videoBytes, 7));
    }
    return {
      ok: true, url: currentUrl, status, title: 'Profile', text: finalText,
      steps: done, videoPath,
      network: [{ url: TARGET, method: 'GET', status: 200 }],
    };
  };
}

const noFfmpeg = async () => ({ ok: false, error: 'ffmpeg not found' });
const scopeOk = async () => {};
const STEPS = [
  { action: 'goto', url: TARGET, label: 'Open victim profile as B' },
  { action: 'waitForSelector', selector: '.profile', label: 'Profile renders' },
];

test('elite capture: bound manifest, hashes, Library, report embedding', async () => {
  const chatId = chat();
  const finding = verifiedFinding();
  const out = await recordReproductionMedia(USER, chatId, {
    finding, url: TARGET, steps: STEPS, actor: 'B',
    expect: { textContains: 'alice@example.com' },
    checkScope: scopeOk, sessionRunner: fakeRunner(), ffmpegRunner: noFfmpeg,
  });
  assert.equal(out.ok, true);
  assert.equal(out.presentation, 'elite');
  assert.equal(out.manifest.outcome, 'reproduced');
  assert.equal(out.manifest.recording.captureMethod, 'playwright-recordVideo');
  assert.equal(out.manifest.boundEvidenceId, 'ev_bound1');
  assert.equal(out.manifest.fingerprint, 'fp_media1');
  assert.ok(out.manifest.screenshots.length >= 3, 'start + steps + proof');
  assert.ok(out.manifest.screenshots.some((s) => s.kind === 'proof'));
  assert.ok(out.manifest.steps.every((s) => s.label && !JSON.stringify(s).includes('alice@')));
  // Hash verification + manifest hash
  const read = await readMedia(USER, chatId, out.manifest.id, { verifyHashes: true });
  assert.equal(read.manifestHashOk, true);
  assert.equal(read.filesOk, true, JSON.stringify(read.files));
  // Library shares exist, owner-visible, video previewable
  const files = await listFiles(USER, {});
  const mine = files.items.filter((f) => f.name.includes(out.manifest.id.slice(-6)));
  assert.ok(mine.some((f) => f.kind === 'video'), JSON.stringify(mine.map((f) => f.name)));
  assert.ok(mine.every((f) => f.category === 'evidence'));
  // Report embeds recording + screenshots + steps + appendix
  const manifests = await listHuntMedia(USER, chatId, { verifyHashes: true });
  const md = buildHuntReport({
    title: 'Hunt report', findings: [finding], mediaManifests: manifests,
  });
  assert.match(md, /Elite report media \(bound to this finding\)/);
  assert.match(md, /continuous screen recording/);
  assert.match(md, /\[watch\/download the reproduction recording\]\(\.\.\/evidence\//);
  assert.match(md, /!\[Open victim profile as B\]\(\.\.\/evidence\//);
  assert.match(md, /Recorded reproduction steps/);
  assert.match(md, /Report media appendix \(code-generated\)/);
  assert.match(md, /\| elite \|/);
  assert.match(md, /\*\*Impact:\*\*/);
  assert.match(md, /To be completed by the reviewer/);
  // Dedup: identical reproduction returns existing, no second recording
  const again = await recordReproductionMedia(USER, chatId, {
    finding, url: TARGET, steps: STEPS, actor: 'B',
    expect: { textContains: 'alice@example.com' },
    checkScope: scopeOk, sessionRunner: fakeRunner(), ffmpegRunner: noFfmpeg,
  });
  assert.equal(again.deduped, true);
  assert.equal(again.manifest.id, out.manifest.id);
  assert.equal((await mediaStorageStatus(USER, chatId)).recordings, 1);
});

test('attachFindingMedia persists ref; upgraded finding protects media', async () => {
  const chatId = chat();
  const record = await recordFinding(USER, chatId, {
    title: 'IDOR on user profile', bugClass: 'idor', severity: 'high',
    target: TARGET, evidence: 'B read A', reproduction: 'As B open /users/2',
    reproduced: true,
    evidenceRefs: verifiedFinding().evidenceRefs,
    retest: verifiedFinding().retest,
    blindCheck: verifiedFinding().blindCheck,
    impact: 'Any user reads any profile', remediation: 'Check ownership server-side',
  });
  assert.equal(record.verificationClass, 'evidence-verified');
  const out = await recordReproductionMedia(USER, chatId, {
    finding: record, url: TARGET, steps: STEPS, actor: 'B',
    expect: { textContains: 'alice@example.com' },
    checkScope: scopeOk, sessionRunner: fakeRunner(), ffmpegRunner: noFfmpeg,
  });
  const updated = await attachFindingMedia(USER, chatId, record.id, out.ref);
  assert.equal(updated.mediaRefs.length, 1);
  assert.equal(updated.mediaRefs[0].outcome, 'reproduced');
  const listed = await listFindings(USER, chatId);
  assert.equal(listed[0].impact, 'Any user reads any profile');
  const md = buildHuntReport({
    title: 'Hunt', findings: listed,
    mediaManifests: await listHuntMedia(USER, chatId, { verifyHashes: true }),
  });
  assert.match(md, /Any user reads any profile/);
  assert.match(md, /Check ownership server-side/);
});

test('honesty ladder: failed / candidate / no-expectation / partial / captcha', async () => {
  // Failed expectation
  let chatId = chat();
  let out = await recordReproductionMedia(USER, chatId, {
    finding: verifiedFinding(), url: TARGET, steps: STEPS, actor: 'B',
    expect: { textContains: 'not-on-page-marker' },
    checkScope: scopeOk, sessionRunner: fakeRunner(), ffmpegRunner: noFfmpeg,
  });
  assert.equal(out.manifest.outcome, 'failed-attempt');
  assert.equal(out.presentation, 'failed-attempt');
  let md = buildHuntReport({
    title: 'Hunt', findings: [verifiedFinding()],
    mediaManifests: await listHuntMedia(USER, chatId, { verifyHashes: true }),
  });
  assert.match(md, /labelled failed-attempt/);
  assert.doesNotMatch(md, /Elite report media \(bound/);

  // Candidate finding: reproduced media is not-verified, never proof
  chatId = chat();
  const candidate = verifiedFinding({ blindCheck: null, status: 'unverified' });
  out = await recordReproductionMedia(USER, chatId, {
    finding: candidate, url: TARGET, steps: STEPS, actor: 'B',
    expect: { textContains: 'alice@example.com' },
    checkScope: scopeOk, sessionRunner: fakeRunner(), ffmpegRunner: noFfmpeg,
  });
  assert.equal(out.manifest.outcome, 'reproduced');
  assert.equal(out.presentation, 'not-verified');
  assert.equal(mediaPresentation(out.manifest, verifiedFinding()), 'elite',
    'same media becomes elite only once the finding itself is evidence-verified');

  // No expectation: completed script is not proof
  chatId = chat();
  out = await recordReproductionMedia(USER, chatId, {
    finding: verifiedFinding(), url: TARGET, steps: STEPS, actor: 'B',
    checkScope: scopeOk, sessionRunner: fakeRunner(), ffmpegRunner: noFfmpeg,
  });
  assert.equal(out.manifest.outcome, 'completed-no-expectation');
  assert.equal(out.presentation, 'not-proof');

  // Partial: crash mid-steps keeps labelled partial media
  chatId = chat();
  out = await recordReproductionMedia(USER, chatId, {
    finding: verifiedFinding(), url: TARGET, steps: STEPS, actor: 'B',
    expect: { textContains: 'alice@example.com' },
    checkScope: scopeOk, sessionRunner: fakeRunner({ failAfterSteps: 1 }),
    ffmpegRunner: noFfmpeg,
  });
  assert.equal(out.manifest.outcome, 'partial');
  assert.equal(out.presentation, 'partial');
  assert.ok(out.manifest.steps.some((s) => s.ok === false));

  // Captcha wall beats a matched expectation
  chatId = chat();
  out = await recordReproductionMedia(USER, chatId, {
    finding: verifiedFinding(), url: TARGET, steps: STEPS, actor: 'B',
    expect: { textContains: 'alice@example.com' },
    checkScope: scopeOk,
    sessionRunner: fakeRunner({ finalText: 'Please complete the captcha alice@example.com' }),
    ffmpegRunner: noFfmpeg,
  });
  assert.equal(out.manifest.outcome, 'failed-attempt');
  assert.equal(out.manifest.wall, 'captcha');
});

test('capture ladder: frame-sequence-ffmpeg, ffmpeg-absent, oversize discard', async () => {
  // No video + ffmpeg present -> encoded frames, honestly labelled
  let chatId = chat();
  const fakeFfmpeg = async (args) => {
    if (args[0] === '-version') return { ok: true };
    await fsp.writeFile(args[args.length - 1], Buffer.alloc(2048, 3));
    return { ok: true };
  };
  let out = await recordReproductionMedia(USER, chatId, {
    finding: verifiedFinding(), url: TARGET, steps: STEPS, actor: 'B',
    expect: { textContains: 'alice@example.com' },
    checkScope: scopeOk, sessionRunner: fakeRunner({ videoBytes: 0 }),
    ffmpegRunner: fakeFfmpeg,
  });
  assert.equal(out.manifest.recording.captureMethod, 'frame-sequence-ffmpeg');
  assert.match(out.manifest.recording.note, /not a continuous screen recording/);

  // No video + no ffmpeg -> frames only
  chatId = chat();
  out = await recordReproductionMedia(USER, chatId, {
    finding: verifiedFinding(), url: TARGET, steps: STEPS, actor: 'B',
    expect: { textContains: 'alice@example.com' },
    checkScope: scopeOk, sessionRunner: fakeRunner({ videoBytes: 0 }),
    ffmpegRunner: noFfmpeg,
  });
  assert.equal(out.manifest.recording.captureMethod, 'frame-sequence');
  assert.equal(out.manifest.recording.file, null);
  assert.match(out.manifest.recording.note, /ffmpeg is not installed/);
  assert.ok(out.manifest.screenshots.length >= 3);

  // Oversize continuous recording, no ffmpeg to shrink -> discarded
  chatId = chat();
  out = await recordReproductionMedia(USER, chatId, {
    finding: verifiedFinding(), url: TARGET, steps: STEPS, actor: 'B',
    expect: { textContains: 'alice@example.com' },
    checkScope: scopeOk,
    sessionRunner: fakeRunner({ videoBytes: MEDIA_CAPS.perFindingBytes + 1024 }),
    ffmpegRunner: noFfmpeg,
  });
  assert.equal(out.manifest.recording.file, null);
  assert.match(out.manifest.recording.note, /over the .* per-finding cap/);
  assert.ok(out.manifest.totalBytes <= MEDIA_CAPS.perFindingBytes);
});

test('redaction, host binding, browser-unavailable honesty', async () => {
  const chatId = chat();
  const secretUrl = `${TARGET}?token=supersecretvalue123`;
  const out = await recordReproductionMedia(USER, chatId, {
    finding: verifiedFinding(), url: secretUrl,
    steps: [
      { action: 'fill', selector: '#password', value: 'hunter2secretvalue', label: 'Fill token=supersecretvalue123' },
      { action: 'goto', url: secretUrl },
    ],
    actor: 'B', expect: { textContains: 'alice@example.com' },
    checkScope: scopeOk, sessionRunner: fakeRunner(), ffmpegRunner: noFfmpeg,
  });
  const manifestText = JSON.stringify(out.manifest);
  assert.ok(!manifestText.includes('supersecretvalue123'), 'url/label secret leaked');
  assert.ok(!manifestText.includes('hunter2secretvalue'), 'filled value leaked');
  assert.match(out.manifest.target, /redacted/);
  assert.equal(sanitizeStepLabel({ action: 'fill', selector: '#pw', value: 'x' }, 0), 'Step 1: fill #pw');

  await assert.rejects(
    recordReproductionMedia(USER, chat(), {
      finding: verifiedFinding(), url: 'https://other.example.com/users/2',
      steps: [], actor: 'B', expect: { status: 200 },
      checkScope: scopeOk, sessionRunner: fakeRunner(), ffmpegRunner: noFfmpeg,
    }),
    /does not match the finding target host/,
  );

  const chatId2 = chat();
  const unavailable = await recordReproductionMedia(USER, chatId2, {
    finding: verifiedFinding(), url: TARGET, steps: STEPS, actor: 'B',
    expect: { status: 200 }, checkScope: scopeOk,
    sessionRunner: fakeRunner({ note: 'The headless browser is not installed on this server.' }),
    ffmpegRunner: noFfmpeg,
  });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.code, 'browser-unavailable');
  assert.equal((await mediaStorageStatus(USER, chatId2)).recordings, 0, 'no fabricated manifest');
});

test('attempt cap, cleanup ageing, bound media protected', async () => {
  const chatId = chat();
  const finding = verifiedFinding();
  // Elite (bound/protected) first
  const elite = await recordReproductionMedia(USER, chatId, {
    finding, url: TARGET, steps: STEPS, actor: 'B',
    expect: { textContains: 'alice@example.com' },
    checkScope: scopeOk, sessionRunner: fakeRunner(), ffmpegRunner: noFfmpeg,
  });
  assert.equal(elite.manifest.bound, true);
  // Failed attempts with distinct steps until the per-finding cap
  for (let i = 0; i < MEDIA_CAPS.attemptsPerFinding - 1; i += 1) {
    const out = await recordReproductionMedia(USER, chatId, {
      finding, url: TARGET,
      steps: [{ action: 'wait', ms: 100 + i, label: `attempt ${i}` }],
      actor: 'B', expect: { textContains: 'never-present' },
      checkScope: scopeOk, sessionRunner: fakeRunner(), ffmpegRunner: noFfmpeg,
    });
    assert.equal(out.manifest.outcome, 'failed-attempt');
  }
  await assert.rejects(
    recordReproductionMedia(USER, chatId, {
      finding, url: TARGET, steps: [{ action: 'wait', ms: 999 }],
      actor: 'B', expect: { textContains: 'never-present' },
      checkScope: scopeOk, sessionRunner: fakeRunner(), ffmpegRunner: noFfmpeg,
    }),
    /already has 5 recordings/,
  );
  // Ageing: failed media ages out after 7d, bound elite survives
  const cleaned = await cleanupHuntMedia(USER, chatId, { now: Date.now() + 8 * 24 * 3600 * 1000 });
  assert.equal(cleaned.removed.length, MEDIA_CAPS.attemptsPerFinding - 1);
  const status = await mediaStorageStatus(USER, chatId);
  assert.equal(status.recordings, 1);
  assert.equal(status.bound, 1);
  const read = await readMedia(USER, chatId, elite.manifest.id, { verifyHashes: true });
  assert.equal(read.filesOk, true);
});

test('corrupt/missing media degrades report honestly', async () => {
  const chatId = chat();
  const finding = verifiedFinding();
  const out = await recordReproductionMedia(USER, chatId, {
    finding, url: TARGET, steps: STEPS, actor: 'B',
    expect: { textContains: 'alice@example.com' },
    checkScope: scopeOk, sessionRunner: fakeRunner(), ffmpegRunner: noFfmpeg,
  });
  const dir = getStore().userPath(USER, `workspace/evidence/${chatId}/media/${out.manifest.id}`);
  await fsp.writeFile(path.join(dir, out.manifest.recording.file), 'tampered');
  await fsp.rm(path.join(dir, out.manifest.screenshots[0].file));
  const manifests = await listHuntMedia(USER, chatId, { verifyHashes: true });
  assert.equal(manifests[0]._verified, false);
  const md = buildHuntReport({ title: 'Hunt', findings: [finding], mediaManifests: manifests });
  assert.match(md, /hash verification FAILED/);
  assert.match(md, /recording file is missing or corrupt/);
  assert.match(md, /FAILED \(missing\/corrupt\)/);
  assert.doesNotMatch(md, /watch\/download the reproduction recording/);
});

test('owner-only serving + path safety + mime/category', async () => {
  assert.equal(guessMime('recording.webm'), 'video/webm');
  assert.equal(guessMime('recording.mp4'), 'video/mp4');
  assert.equal(isPreviewable({ kind: 'video', mimeType: 'video/webm', name: 'r.webm' }), true);
  assert.equal(categoryOf('evidence/chat/media/med_x/recording.webm', 'r.webm', 'video'), 'evidence');
  await assert.rejects(resolveWorkspacePath(USER, '../other-user/secret'), /outside/);
  await assert.rejects(readMedia(USER, chat(), '../../etc'), /That item|outside|Invalid/);
  // Another user cannot resolve this user's Library file id
  const files = await listFiles(USER, {});
  const video = files.items.find((f) => f.kind === 'video');
  assert.ok(video);
  await assert.rejects(
    openSignedDownload(video.id, OTHER, '9999999999', 'badsig'),
    /expired|not found/i,
  );
});

test('legacy/candidate report media labelling', () => {
  const legacy = {
    id: 'fnd_legacy', kind: 'finding', title: 'Legacy bug', severity: 'low',
    target: TARGET, reproduction: 'steps', status: 'verified', reproduced: true,
  };
  const md = buildHuntReport({ title: 'Hunt', findings: [legacy], mediaManifests: [] });
  assert.match(md, /LEGACY-VERIFIED/);
  assert.match(md, /Report media:\*\* not captured \/ not verified/);
  assert.match(mediaAppendixMarkdown([legacy], []), /No reproduction media captured/);
});

test('planner media intent, manager claim review, gates and allowlists', () => {
  const finding = verifiedFinding();
  const { intents } = generateIntents({ findings: [finding] }, {});
  const media = intents.find((i) => i.source === 'finding-media');
  assert.ok(media, JSON.stringify(intents.map((i) => i.source)));
  assert.equal(media.kind, 'verify');
  const withMedia = generateIntents({
    findings: [{ ...finding, mediaRefs: [{ id: 'med_x', outcome: 'reproduced' }] }],
  }, {});
  assert.ok(!withMedia.intents.some((i) => i.source === 'finding-media'));

  const intent = { id: 'i1', kind: 'verify', anchors: [TARGET], source: 'finding-media' };
  const claim = reviewResult(intent, {
    result: {
      summary: 'Screen recording captured and screenshots attached in the Library. Done.',
      outcome: 'done', claimedTested: true,
      coverageActivity: [{ tool: 'record_reproduction', host: 'app.example.com' }],
      evidenceRefs: [], toolLog: [],
    },
  });
  assert.ok(claim.codes.includes('class-overclaim'), claim.codes.join(','));
  const backed = reviewResult(intent, {
    result: {
      summary: 'Screen recording captured via record_reproduction. Done.',
      outcome: 'done', claimedTested: true,
      coverageActivity: [{ tool: 'record_reproduction', host: 'app.example.com' }],
      evidenceRefs: [],
      toolLog: [{ tool: 'record_reproduction', ok: true, host: 'app.example.com' }],
    },
  });
  assert.ok(!backed.checks.some((c) => c.code === 'class-overclaim' && c.severity === 'fail'
    && /media/.test(c.detail)), JSON.stringify(backed.checks));

  assert.equal(browseGateBlocksTool('record_reproduction', {}), true);
  assert.ok(workerToolAllowlist({ family: 'general', kind: 'verify' }).has('record_reproduction'));
  assert.ok(!workerToolAllowlist({ family: 'auth', kind: 'coverage' }).has('record_reproduction'),
    'media tool rides only on verify intents (worker slice prompt budget)');
  assert.ok(TARGET_FACING_TOOLS.has('record_reproduction'));
});

test('browser helpers: viewport clamp + sensitive masking selector', async () => {
  assert.deepEqual(clampViewport({ width: 3840, height: 2160 }), { width: 1280, height: 720 });
  assert.deepEqual(clampViewport({ width: 800, height: 600 }), { width: 800, height: 600 });
  let seen = '';
  const page = {
    evaluate: async (fn) => { seen = String(fn); return 3; },
  };
  assert.equal(await maskSensitiveFields(page), 3);
  assert.match(seen, /input\[type="password"\]/);
  assert.match(seen, /one-time-code/);
  assert.match(seen, /cc-/);
});

test('concurrent captures queue on the media lane; fill values never log', async () => {
  const chatId = chat();
  const mk = (id, fp) => recordReproductionMedia(USER, chatId, {
    finding: verifiedFinding({ id, fingerprint: fp }), url: TARGET, steps: STEPS,
    actor: 'B', expect: { textContains: 'alice@example.com' },
    checkScope: scopeOk, sessionRunner: fakeRunner(), ffmpegRunner: noFfmpeg,
  });
  const [a, b] = await Promise.all([mk('fnd_conc1', 'fp_conc1'), mk('fnd_conc2', 'fp_conc2')]);
  assert.equal(a.presentation, 'elite');
  assert.equal(b.presentation, 'elite');
  assert.notEqual(a.manifest.id, b.manifest.id);
  assert.equal((await mediaStorageStatus(USER, chatId)).recordings, 2);
  const logged = JSON.stringify(redactForLog({
    steps: [{ action: 'fill', selector: '#password', value: 'hunter2secretvalue' }],
  }));
  assert.ok(!logged.includes('hunter2secretvalue'));
});
