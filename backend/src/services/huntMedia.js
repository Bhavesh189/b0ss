/**
 * Elite report media (Cycle 20) — screen recording + key-step screenshots
 * of a finding's reproduction, bound to the finding, in the Library.
 *
 * Bhavesh's spec: a found bug's report includes a full screen recording
 * of the reproduction, screenshots of the key steps, complete reproduce
 * steps and the request/response evidence. This service is the capture
 * and storage half; verification.js renders the elite report section.
 *
 * Honesty rules (same ladder as evidence/blind):
 * - Media is captured by tool only (Playwright session + screenshots via
 *   hooks). Nothing here fabricates a frame: if the browser is not
 *   installed, the session fails, or no video was produced, the manifest
 *   says so and the report labels the media missing/failed.
 * - Capture ladder for the recording, labelled in the manifest:
 *   1. 'playwright-recordVideo' — true continuous webm screencast.
 *   2. 'frame-sequence-ffmpeg' — key-step frames encoded to webm with
 *      ffmpeg when present (NOT continuous video; labelled as such).
 *   3. 'frame-sequence' — frames/screenshots only, no video file.
 * - Media only counts as elite-report proof when the reproduction
 *   actually succeeded (code-checked expectation matched) AND the
 *   finding is evidence-verified (blind pair passed) AND the manifest
 *   binds to that finding's fingerprint + bound evidence artefact.
 *   Failed/partial attempts are labelled failed-attempt, never proof.
 * - Every artefact is sha256-hashed in a manifest; the manifest itself
 *   is hashed. Report rendering re-verifies hashes and degrades
 *   honestly on missing/corrupt media.
 *
 * 1 GB bounds: viewport <=1280x720, session <=120 s, steps <=30,
 * screenshots <=16, per-finding <=25 MB, per-hunt <=128 MB / 20
 * recordings, one capture (and one ffmpeg encode) at a time process-wide
 * on top of the browser slot (browser.js, 1 Chromium). Frames stream to
 * disk; nothing holds a whole recording in RAM. Bound reproduced media
 * is retention-protected like bound evidence (Cycle 17); unbound/failed
 * media evicts first and ages out.
 *
 * Privacy: password/OTP/card fields are blurred in the DOM before every
 * screenshot (browser.js maskSensitiveFields; the recording context
 * masks at start and after each step, so typed secrets are blurred in
 * frames taken after masking — a secret typed and submitted between
 * steps can still appear briefly in a continuous recording, which the
 * manifest's privacy note states plainly). URLs are stored redacted +
 * as canonical patterns; step labels/selectors are sanitised; filled
 * values, headers and vault secrets are never stored; filenames carry
 * ids only, never titles/targets.
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { getStore, safeSegment, userData } from '../storage/userData.js';
import { errors } from '../lib/errors.js';
import { id as newId } from '../lib/crypto.js';
import { redactSecrets } from '../lib/redact.js';
import { assertQuota, noteQuotaDelta } from '../storage/workspace.js';
import { canonicalizeTarget, hashValue } from './huntGraph.js';
import { redactUrl, verificationClass } from './evidence.js';

export const MEDIA_CAPS = Object.freeze({
  maxDurationMs: 120_000,
  maxSteps: 30,
  maxScreenshots: 16,
  maxScreenshotBytes: 2 * 1024 * 1024,
  viewport: Object.freeze({ width: 1280, height: 720 }),
  fpsCap: 10,
  perFindingBytes: 25 * 1024 * 1024,
  attemptsPerFinding: 5,
});

export const MEDIA_RETENTION = Object.freeze({
  maxRecordingsPerHunt: 20,
  maxBytesPerHunt: 128 * 1024 * 1024,
  failedMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
});

const PRIVACY_NOTE = 'Sensitive inputs (password/OTP/card) are blurred before screenshots and after each step; '
  + 'a secret typed and submitted between steps may appear briefly in a continuous recording. '
  + 'URLs are stored redacted; filled values and credentials are never stored. '
  + 'Review media before sharing it outside the program.';

export function mediaDirRel(chatId) {
  return `evidence/${safeSegment(chatId)}/media`;
}
function mediaRootAbs(userId, chatId) {
  return getStore().userPath(userId, `workspace/${mediaDirRel(chatId)}`);
}
function mediaIndexFile(userId, chatId) {
  return path.join(mediaRootAbs(userId, chatId), 'index.json');
}
function mediaAbs(userId, chatId, mediaId) {
  return path.join(mediaRootAbs(userId, chatId), safeSegment(mediaId));
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const clean = (v, max = 300) => redactSecrets(String(v ?? '')).replace(/\s+/g, ' ').trim().slice(0, max);

/** Step label for the timeline: caller label or a generated one. Filled
 * values NEVER appear; selectors are capped + redacted. */
export function sanitizeStepLabel(step, index) {
  if (step?.label) return clean(step.label, 160);
  const action = clean(step?.action, 24) || 'step';
  if (action === 'goto') return `Step ${index + 1}: open ${clean(redactUrl(step?.url ?? ''), 160)}`;
  if (action === 'wait') return `Step ${index + 1}: wait ${Math.min(Number(step?.ms) || 0, 10000)}ms`;
  const selector = step?.selector ? ` ${clean(step.selector, 80)}` : '';
  const key = action === 'press' && step?.key ? ` ${clean(step.key, 24)}` : '';
  return `Step ${index + 1}: ${action}${selector}${key}`;
}

/** Dedup identity: same finding + same reproduction script + same
 * expectation = same recording; re-recording identical work is waste. */
export function mediaDedupKey({ finding, url, steps = [], actor = null, expect = null }) {
  return hashValue({
    fingerprint: finding?.fingerprint ?? finding?.id ?? null,
    urlPattern: canonicalizeTarget(url)?.key ?? clean(redactUrl(url), 200),
    actor: actor ?? null,
    steps: (steps ?? []).map((s) => ({
      action: s?.action ?? null,
      selector: s?.selector ? clean(s.selector, 120) : null,
      key: s?.key ?? null,
      url: s?.url ? (canonicalizeTarget(s.url)?.key ?? null) : null,
      // Values are hashed, never stored: a changed payload is new work.
      valueHash: typeof s?.value === 'string' ? hashValue(s.value).slice(0, 16) : null,
    })),
    expect: expect ? {
      textHash: expect.textContains ? hashValue(String(expect.textContains)).slice(0, 16) : null,
      selector: expect.selector ? clean(expect.selector, 120) : null,
      urlContains: expect.urlContains ? clean(expect.urlContains, 120) : null,
      status: expect.status ?? null,
    } : null,
  }).slice(0, 32);
}

/** The small reference stored on a finding (no paths beyond Library rel). */
export function mediaRef(manifest) {
  if (!manifest?.id) return null;
  return {
    id: manifest.id,
    kind: 'reproduction-media',
    findingId: manifest.findingId ?? null,
    fingerprint: manifest.fingerprint ?? null,
    boundEvidenceId: manifest.boundEvidenceId ?? null,
    outcome: manifest.outcome,
    captureMethod: manifest.recording?.captureMethod ?? 'frame-sequence',
    manifestPath: `${mediaDirRel(manifest.chatId)}/${manifest.id}/manifest.json`,
    manifestHash: manifest.manifestHash ?? null,
    recordingPath: manifest.recording?.file
      ? `${mediaDirRel(manifest.chatId)}/${manifest.id}/${manifest.recording.file}` : null,
    screenshots: (manifest.screenshots ?? []).length,
    bytes: manifest.totalBytes ?? 0,
    actor: manifest.actor ?? null,
    capturedAt: manifest.startedAt ?? null,
  };
}

/**
 * How a manifest may be presented for a finding RIGHT NOW (derived,
 * never stored): elite only when reproduction succeeded and the finding
 * is currently evidence-verified with matching fingerprint + bound
 * evidence + actor. Everything else is labelled, never proof.
 */
export function mediaPresentation(manifest, finding) {
  if (!manifest) return 'missing';
  if (manifest.outcome === 'failed-attempt') return 'failed-attempt';
  if (manifest.outcome === 'partial') return 'partial';
  if (manifest.outcome !== 'reproduced') return 'not-proof';
  if (!finding || verificationClass(finding) !== 'evidence-verified') return 'not-verified';
  if (manifest.fingerprint && finding.fingerprint && manifest.fingerprint !== finding.fingerprint) return 'not-proof';
  if (manifest.boundEvidenceId && finding.blindCheck?.boundEvidenceId
    && manifest.boundEvidenceId !== finding.blindCheck.boundEvidenceId) return 'not-proof';
  const claimActor = finding.blindCheck?.claimActor ?? null;
  if (claimActor && manifest.actor && String(manifest.actor).toLowerCase() !== String(claimActor).toLowerCase()) {
    return 'not-proof';
  }
  return 'elite';
}

/** Latest elite-eligible manifest for a finding, or null. */
export function eliteMediaForFinding(finding, manifests = []) {
  const eligible = (manifests ?? []).filter((m) => m
    && (m.findingId === finding?.id || (m.fingerprint && m.fingerprint === finding?.fingerprint))
    && mediaPresentation(m, finding) === 'elite');
  eligible.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  return eligible[0] ?? null;
}

// ---------------------------------------------------------------------------
// Index (derived; manifests on disk are the truth)
// ---------------------------------------------------------------------------

async function loadMediaIndex(userId, chatId) {
  const store = getStore();
  const file = mediaIndexFile(userId, chatId);
  try {
    const doc = await store.readJsonGuarded(file, null, {
      validate: (d) => Boolean(d) && typeof d === 'object' && Array.isArray(d.entries),
    });
    if (doc) {
      // Dedupe by id (keep last): a rebuild racing a push must never
      // double-count a recording against caps/retention.
      const byId = new Map();
      for (const e of doc.entries) if (e?.id) byId.set(e.id, e);
      return [...byId.values()];
    }
  } catch (err) {
    if (err?.code !== 'storage_corrupt') throw err;
    await store.recoverQuarantine(file, { action: 'discard' }).catch(() => {});
  }
  // Rebuild from manifests present on disk.
  const entries = [];
  for (const entry of await store.list(mediaRootAbs(userId, chatId))) {
    if (!entry.isDirectory() || !/^med_[A-Za-z0-9_-]+$/.test(entry.name)) continue;
    const manifest = await store.readJsonFile(
      path.join(mediaRootAbs(userId, chatId), entry.name, 'manifest.json'), null,
    ).catch(() => null);
    if (!manifest?.id) continue;
    entries.push(indexEntryOf(manifest));
  }
  entries.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return entries;
}

function indexEntryOf(manifest) {
  return {
    id: manifest.id,
    findingId: manifest.findingId ?? null,
    fingerprint: manifest.fingerprint ?? null,
    dedupKey: manifest.dedupKey ?? null,
    outcome: manifest.outcome,
    bound: manifest.bound === true,
    bytes: manifest.totalBytes ?? 0,
    at: manifest.startedAt ?? null,
  };
}

async function saveMediaIndex(userId, chatId, entries) {
  await getStore().writeJsonFile(mediaIndexFile(userId, chatId), {
    version: 1, entries: entries.slice(-MEDIA_RETENTION.maxRecordingsPerHunt * 2),
  });
}

async function withMediaIndex(userId, chatId, fn) {
  return getStore().withLock(mediaIndexFile(userId, chatId), async () => {
    const entries = await loadMediaIndex(userId, chatId);
    const out = await fn(entries);
    await saveMediaIndex(userId, chatId, entries);
    return out;
  });
}

const isProtectedEntry = (e) => e.bound === true && e.outcome === 'reproduced';

async function removeMediaDir(userId, chatId, mediaId) {
  const dir = mediaAbs(userId, chatId, mediaId);
  const bytes = await getStore().sizeOf(dir).catch(() => 0);
  await getStore().remove(dir).catch(() => {});
  // Library metas pointing into the removed dir must not dangle.
  const relPrefix = `${mediaDirRel(chatId)}/${mediaId}/`;
  await userData(userId).files.removeWhere(
    (f) => String(f.workspacePath ?? '').startsWith(relPrefix),
  ).catch(() => {});
  if (bytes) noteQuotaDelta(userId, -bytes);
  return bytes;
}

/**
 * Retention + ageing: evict oldest unprotected (unbound or failed)
 * recordings until the hunt is inside caps; failed/unbound older than
 * failedMaxAgeMs age out even under cap. Bound reproduced media is
 * never evicted — if only protected media remains over cap, that is
 * reported, not silently grown past.
 */
export async function cleanupHuntMedia(userId, chatId, { now = Date.now(), protectId = null } = {}) {
  return withMediaIndex(userId, chatId, async (entries) => {
    const removed = [];
    const aged = entries.filter((e) => e.id !== protectId && !isProtectedEntry(e)
      && e.at && now - Date.parse(e.at) > MEDIA_RETENTION.failedMaxAgeMs);
    for (const victim of aged) {
      entries.splice(entries.indexOf(victim), 1);
      await removeMediaDir(userId, chatId, victim.id);
      removed.push({ id: victim.id, reason: 'aged-out' });
    }
    let total = entries.reduce((sum, e) => sum + (e.bytes ?? 0), 0);
    while (entries.length > MEDIA_RETENTION.maxRecordingsPerHunt
      || total > MEDIA_RETENTION.maxBytesPerHunt) {
      const idx = entries.findIndex((e) => e.id !== protectId && !isProtectedEntry(e));
      if (idx === -1) break;
      const [victim] = entries.splice(idx, 1);
      total -= victim.bytes ?? 0;
      await removeMediaDir(userId, chatId, victim.id);
      removed.push({ id: victim.id, reason: 'retention' });
    }
    return {
      removed,
      recordings: entries.length,
      bytes: entries.reduce((sum, e) => sum + (e.bytes ?? 0), 0),
      overCapProtected: entries.length > MEDIA_RETENTION.maxRecordingsPerHunt
        || total > MEDIA_RETENTION.maxBytesPerHunt,
    };
  });
}

export async function mediaStorageStatus(userId, chatId) {
  const entries = await loadMediaIndex(userId, chatId).catch(() => []);
  return {
    recordings: entries.length,
    bytes: entries.reduce((sum, e) => sum + (e.bytes ?? 0), 0),
    bound: entries.filter(isProtectedEntry).length,
    failed: entries.filter((e) => e.outcome !== 'reproduced').length,
    maxRecordings: MEDIA_RETENTION.maxRecordingsPerHunt,
    maxBytes: MEDIA_RETENTION.maxBytesPerHunt,
    perFindingMaxBytes: MEDIA_CAPS.perFindingBytes,
  };
}

/** Read one manifest and (optionally) verify every artefact hash. */
export async function readMedia(userId, chatId, mediaId, { verifyHashes = false } = {}) {
  const store = getStore();
  const dir = mediaAbs(userId, chatId, mediaId);
  let manifest = null;
  try {
    manifest = await store.readJsonGuarded(path.join(dir, 'manifest.json'), null, {
      validate: (d) => Boolean(d) && typeof d === 'object' && d.id === mediaId,
    });
  } catch (err) {
    if (err?.code === 'storage_corrupt') return { ok: false, manifest: null, corrupt: true };
    throw err;
  }
  if (!manifest) return { ok: false, manifest: null, missing: true };
  const { manifestHash, ...unsigned } = manifest;
  const manifestHashOk = hashValue(unsigned) === manifestHash;
  let files = null;
  if (verifyHashes) {
    files = [];
    const artefacts = [
      ...(manifest.screenshots ?? []).map((s) => ({ file: s.file, sha256: s.sha256, kind: 'screenshot' })),
      ...(manifest.recording?.file
        ? [{ file: manifest.recording.file, sha256: manifest.recording.sha256, kind: 'recording' }] : []),
    ];
    for (const art of artefacts) {
      // Artefact names are ours (step-NN.png / recording.webm); refuse
      // anything path-like a tampered manifest might smuggle in.
      if (!/^[A-Za-z0-9._-]+$/.test(art.file ?? '')) {
        files.push({ ...art, ok: false, problem: 'unsafe-name' });
        continue;
      }
      const buf = await fsp.readFile(path.join(dir, art.file)).catch(() => null);
      if (!buf) files.push({ ...art, ok: false, problem: 'missing' });
      else files.push({ ...art, ok: sha256(buf) === art.sha256, problem: sha256(buf) === art.sha256 ? null : 'hash-mismatch' });
    }
  }
  return {
    ok: true, manifest, manifestHashOk,
    ...(files ? { files, filesOk: files.every((f) => f.ok) } : {}),
  };
}

/** All manifests for a hunt (newest last), hash-verified on request. */
export async function listHuntMedia(userId, chatId, { verifyHashes = false } = {}) {
  const entries = await loadMediaIndex(userId, chatId).catch(() => []);
  const out = [];
  for (const entry of entries) {
    const read = await readMedia(userId, chatId, entry.id, { verifyHashes }).catch(() => null);
    if (read?.ok) out.push({ ...read.manifest, _verified: verifyHashes ? (read.manifestHashOk && read.filesOk) : null, _files: read.files ?? null });
  }
  return out;
}

/** Mark a recording bound/protected (elite at capture or upgraded). */
export async function markMediaBound(userId, chatId, mediaId) {
  return withMediaIndex(userId, chatId, async (entries) => {
    const entry = entries.find((e) => e.id === mediaId);
    if (entry && !entry.bound) entry.bound = true;
    return Boolean(entry);
  }).catch(() => false);
}

// ---------------------------------------------------------------------------
// ffmpeg (optional; absence degrades the ladder honestly)
// ---------------------------------------------------------------------------

let ffmpegProbe = null;
export function ffmpegAvailable(runner = null) {
  if (runner) return runner(['-version']).then((r) => r.ok === true).catch(() => false);
  if (!ffmpegProbe) {
    ffmpegProbe = runFfmpeg(['-version'], { timeoutMs: 5000 }).then((r) => r.ok).catch(() => false);
  }
  return ffmpegProbe;
}

export function runFfmpeg(args, { timeoutMs = 90_000 } = {}) {
  const bin = process.env.FFMPEG_PATH || 'ffmpeg';
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        error: err ? clean(stderr || err.message, 300) : null,
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Capture lane: one recording/encode at a time (browser slot is the other)
// ---------------------------------------------------------------------------

let mediaTail = Promise.resolve();
let mediaWaiting = 0;
export function mediaLaneStatus() {
  return { waiting: mediaWaiting, maxConcurrent: 1 };
}
async function withMediaLane(fn) {
  if (mediaWaiting >= 4) {
    throw errors.validation('Media capture queue is full (one recording at a time on this server); retry shortly');
  }
  mediaWaiting += 1;
  let release;
  const held = new Promise((r) => { release = r; });
  const before = mediaTail;
  mediaTail = before.then(() => held);
  await before.catch(() => {});
  mediaWaiting -= 1;
  try {
    return await fn();
  } finally {
    release();
  }
}

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

async function defaultSessionRunner(args) {
  const { interactWithPage, maskSensitiveFields } = await import('./browser.js');
  const hooks = {};
  for (const [name, fn] of Object.entries(args.hooks ?? {})) {
    hooks[name] = async (page, arg) => {
      await maskSensitiveFields(page);
      await fn(page, arg);
    };
  }
  return interactWithPage({
    url: args.url,
    steps: args.steps,
    checkScope: args.checkScope,
    waitMs: 800,
    captureNetwork: true,
    captureCookies: false, // cookies never belong in report media
    includeBodies: false,
    timeoutMs: args.timeoutMs,
    viewport: args.viewport,
    extraHTTPHeaders: args.headers ?? null,
    recordVideoDir: args.videoDir,
    hooks,
    finalCheck: args.finalCheck,
  });
}

function detectWall({ url, text, actor }) {
  const hay = `${url ?? ''}\n${String(text ?? '').slice(0, 4000)}`.toLowerCase();
  if (/captcha|recaptcha|hcaptcha|are you a robot|verify you are human/.test(hay)) return 'captcha';
  if (actor && actor !== 'unauth' && /\/(login|signin|sign-in)(\b|\/|\?)/.test(String(url ?? '').toLowerCase())) {
    return 'auth-expired-or-login-wall';
  }
  return null;
}

/**
 * Record one reproduction for a finding.
 *
 * finding: the stored finding record (id/fingerprint/blindCheck/target).
 * steps: browser steps (same shape as browser_open; label optional).
 * expect: { textContains?, selector?, urlContains?, status? } — the
 *   code-checked proof state. Without it the outcome can never be
 *   'reproduced' (a completed script is not proof the bug showed).
 * checkScope: async (url, method) throws out of scope (tool layer).
 * sessionRunner / ffmpegRunner: injectable for tests.
 *
 * Returns { ok, deduped?, manifest, ref, presentation, note }.
 * Browser unavailable -> { ok:false, code:'browser-unavailable', note }
 * with NO manifest fabricated.
 */
export async function recordReproductionMedia(userId, chatId, {
  finding, url, steps = [], actor = null, expect = null, headers = null,
  checkScope = null, sessionRunner = null, ffmpegRunner = null,
  force = false, timeoutMs = null, now = null,
} = {}) {
  if (!finding?.id) throw errors.validation('record_reproduction needs a finding (verify_finding first)');
  if (!url) throw errors.validation('record_reproduction needs the reproduction start URL');
  const stepList = Array.isArray(steps) ? steps.slice(0, MEDIA_CAPS.maxSteps) : [];
  const stepsTruncated = Array.isArray(steps) && steps.length > MEDIA_CAPS.maxSteps;
  const dedupKey = mediaDedupKey({ finding, url, steps: stepList, actor, expect });
  const targetHost = canonicalizeTarget(url)?.host ?? null;
  const findingHost = finding.target ? canonicalizeTarget(finding.target)?.host : null;
  if (findingHost && targetHost && findingHost !== targetHost) {
    throw errors.validation(
      `Reproduction URL host ${targetHost} does not match the finding target host ${findingHost}; media of another asset is never bound to this finding`,
    );
  }

  return withMediaLane(async () => {
    // Dedup + attempt cap + retention headroom BEFORE launching anything.
    const entries = await loadMediaIndex(userId, chatId);
    const mine = entries.filter((e) => e.findingId === finding.id
      || (finding.fingerprint && e.fingerprint === finding.fingerprint));
    if (!force) {
      const dupe = mine.find((e) => e.dedupKey === dedupKey && e.outcome === 'reproduced');
      if (dupe) {
        const read = await readMedia(userId, chatId, dupe.id).catch(() => null);
        if (read?.ok) {
          return {
            ok: true, deduped: true, manifest: read.manifest, ref: mediaRef(read.manifest),
            presentation: mediaPresentation(read.manifest, finding),
            note: 'Identical reproduction already recorded for this finding; returning the existing bound media instead of re-recording.',
          };
        }
      }
    }
    // force bypasses dedup only — never the attempt cap (Cycle 27:
    // a model looping force=true must not burn browser/storage).
    if (mine.length >= MEDIA_CAPS.attemptsPerFinding) {
      throw errors.validation(
        `This finding already has ${mine.length} recordings (cap ${MEDIA_CAPS.attemptsPerFinding}); review them in the Library instead of recording again`,
      );
    }
    const huntBytes = entries.reduce((sum, e) => sum + (e.bytes ?? 0), 0);
    const evictable = entries.filter((e) => !isProtectedEntry(e))
      .reduce((sum, e) => sum + (e.bytes ?? 0), 0);
    if (entries.length >= MEDIA_RETENTION.maxRecordingsPerHunt && evictable === 0) {
      throw errors.fileTooLarge('Media storage for this hunt is full of bound reproduced recordings; refusing to evict proof');
    }
    if (huntBytes - evictable + MEDIA_CAPS.perFindingBytes > MEDIA_RETENTION.maxBytesPerHunt
      && huntBytes + MEDIA_CAPS.perFindingBytes > MEDIA_RETENTION.maxBytesPerHunt) {
      throw errors.fileTooLarge('Media storage for this hunt is full of protected recordings; refusing to grow without bound');
    }
    await assertQuota(userId, MEDIA_CAPS.perFindingBytes);

    const mediaId = newId('med');
    const dir = mediaAbs(userId, chatId, mediaId);
    const videoDir = path.join(dir, 'video-tmp');
    await getStore().ensureDir(videoDir);
    const startedAt = now ? new Date(now) : new Date();
    const t0 = Date.now();
    const screenshots = [];
    const timeline = [];
    let screenshotTruncated = false;
    const captureShot = async (page, kind, label) => {
      if (screenshots.length >= MEDIA_CAPS.maxScreenshots && kind === 'step') {
        screenshotTruncated = true;
        return null;
      }
      let buf = null;
      try {
        buf = await page.screenshot({ type: 'png' });
        if (buf && buf.length > MEDIA_CAPS.maxScreenshotBytes) {
          const jpeg = await page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => null);
          if (jpeg && jpeg.length < buf.length) buf = jpeg;
        }
      } catch {
        return null; // hook failure recorded by caller timeline, not fatal
      }
      if (!buf?.length || buf.length > MEDIA_CAPS.maxScreenshotBytes) {
        screenshotTruncated = true;
        return null;
      }
      const hash = sha256(buf);
      const dupe = screenshots.find((s) => s.sha256 === hash);
      const atMs = Date.now() - t0;
      if (dupe) return { file: dupe.file, atMs, deduped: true };
      const ext = buf[0] === 0xff && buf[1] === 0xd8 ? 'jpg' : 'png';
      const file = `${kind}-${String(screenshots.length + 1).padStart(2, '0')}.${ext}`;
      await getStore().writeBuffer(path.join(dir, file), buf);
      const shot = {
        file, kind, label: clean(label, 160), atMs,
        sha256: hash, bytes: buf.length,
        urlPattern: canonicalizeTarget(page.url?.() ?? '')?.key ?? null,
      };
      screenshots.push(shot);
      return { file, atMs };
    };

    let expectResult = null;
    const finalCheck = async (page, { url: finalUrl, status, text }) => {
      const checks = {};
      if (expect?.textContains) checks.text = String(text ?? '').includes(String(expect.textContains));
      if (expect?.urlContains) checks.url = String(finalUrl ?? '').includes(String(expect.urlContains));
      if (expect?.status != null) checks.status = status === expect.status;
      if (expect?.selector) {
        checks.selector = Boolean(await page.$(String(expect.selector)).catch(() => null));
      }
      const provided = Object.keys(checks).length > 0;
      expectResult = { provided, matched: provided && Object.values(checks).every(Boolean), checks };
      return expectResult;
    };

    const hooks = {
      onStart: async (page, arg) => {
        const shot = await captureShot(page, 'start', 'Start state');
        timeline.push({
          index: -1, atMs: Date.now() - t0, action: 'open', ok: true,
          label: `Open ${clean(redactUrl(url), 160)}`,
          urlPattern: canonicalizeTarget(arg?.url ?? url)?.key ?? null,
          screenshot: shot?.file ?? null,
        });
      },
      afterStep: async (page, { step, index, url: stepUrl }) => {
        const shot = await captureShot(page, 'step', sanitizeStepLabel(step, index));
        timeline.push({
          index, atMs: Date.now() - t0, action: clean(step?.action, 24), ok: true,
          label: sanitizeStepLabel(step, index),
          urlPattern: canonicalizeTarget(stepUrl ?? '')?.key ?? null,
          screenshot: shot?.file ?? null,
        });
      },
      onEnd: async (page, arg) => {
        const kind = expectResult?.matched ? 'proof' : 'end';
        const shot = await captureShot(page, kind, kind === 'proof' ? 'Proof state' : 'End state');
        timeline.push({
          index: stepList.length, atMs: Date.now() - t0, action: kind, ok: true,
          label: kind === 'proof' ? 'Proof state (expected bug state visible)' : 'End state',
          urlPattern: canonicalizeTarget(arg?.url ?? '')?.key ?? null,
          screenshot: shot?.file ?? null,
        });
      },
    };

    const runner = sessionRunner ?? defaultSessionRunner;
    let result;
    try {
      result = await runner({
        url, steps: stepList, checkScope, headers,
        videoDir, hooks, finalCheck,
        viewport: { ...MEDIA_CAPS.viewport },
        timeoutMs: Math.max(5000, Math.min(Number(timeoutMs) || MEDIA_CAPS.maxDurationMs, MEDIA_CAPS.maxDurationMs)),
      });
    } catch (err) {
      result = { ok: false, error: clean(err?.message ?? err, 400), steps: [] };
    }
    const endedAt = new Date();
    const durationMs = Date.now() - t0;

    if (result?.note && /not installed|unavailable/i.test(result.note) && !screenshots.length) {
      await getStore().remove(dir).catch(() => {});
      return {
        ok: false, code: 'browser-unavailable',
        note: `${result.note} No media was captured or fabricated; the report will label media as not captured.`,
      };
    }

    // Timeline completeness: a failed step never reached afterStep.
    const doneIndexes = new Set(timeline.filter((t) => t.index >= 0 && t.index < stepList.length).map((t) => t.index));
    if (!result?.ok && stepList.length && doneIndexes.size < stepList.length) {
      const failedIndex = Math.min(...stepList.map((_, i) => i).filter((i) => !doneIndexes.has(i)));
      timeline.push({
        index: failedIndex, atMs: durationMs, action: clean(stepList[failedIndex]?.action, 24),
        ok: false, label: sanitizeStepLabel(stepList[failedIndex], failedIndex),
        urlPattern: canonicalizeTarget(result?.url ?? '')?.key ?? null,
        screenshot: null, error: clean(result?.error, 300) || null,
      });
      timeline.sort((a, b) => a.index - b.index || a.atMs - b.atMs);
    }

    const wall = detectWall({ url: result?.url, text: result?.text, actor });
    let outcome;
    let outcomeReason = null;
    if (result?.ok && expectResult?.matched && !wall) outcome = 'reproduced';
    else if (result?.ok && !expectResult?.provided) {
      outcome = 'completed-no-expectation';
      outcomeReason = 'script completed but no code-checked expectation was supplied, so this is not proof the bug showed';
    } else if (!result?.ok && (screenshots.length > 1 || result?.videoPath)) {
      outcome = 'partial';
      outcomeReason = clean(result?.error, 300) || 'session ended early; partial media retained and labelled partial';
    } else {
      outcome = 'failed-attempt';
      outcomeReason = wall
        ? `blocked by ${wall} during reproduction`
        : result?.ok
          ? 'expected proof state was not reached'
          : clean(result?.error, 300) || 'reproduction session failed';
    }
    if (wall && outcome === 'reproduced') { outcome = 'failed-attempt'; outcomeReason = `blocked by ${wall}`; }

    // Recording ladder.
    let recording = { file: null, captureMethod: 'frame-sequence', sha256: null, bytes: 0, format: null, note: null };
    const runFf = ffmpegRunner ?? ((args) => runFfmpeg(args));
    const hasFfmpeg = await ffmpegAvailable(ffmpegRunner ? runFf : null).catch(() => false);
    if (result?.videoPath) {
      const stat = await fsp.stat(result.videoPath).catch(() => null);
      if (stat?.isFile() && stat.size > 0) {
        let src = result.videoPath;
        let bytes = stat.size;
        if (bytes > MEDIA_CAPS.perFindingBytes && hasFfmpeg) {
          const shrunk = path.join(dir, 'recording-shrunk.webm');
          const enc = await runFf(['-y', '-i', src, '-vf', `fps=${MEDIA_CAPS.fpsCap},scale=960:-2`,
            '-c:v', 'libvpx', '-b:v', '500k', '-deadline', 'realtime', '-cpu-used', '5', '-an', shrunk]);
          const shrunkStat = enc.ok ? await fsp.stat(shrunk).catch(() => null) : null;
          if (shrunkStat?.isFile() && shrunkStat.size > 0 && shrunkStat.size < bytes) {
            src = shrunk; bytes = shrunkStat.size;
          }
        }
        if (bytes <= MEDIA_CAPS.perFindingBytes) {
          const dest = path.join(dir, 'recording.webm');
          await fsp.rename(src, dest).catch(async () => {
            await fsp.copyFile(src, dest);
          });
          const buf = await fsp.readFile(dest);
          recording = {
            file: 'recording.webm', captureMethod: 'playwright-recordVideo',
            sha256: sha256(buf), bytes: buf.length, format: 'webm',
            durationMs, note: result.partial ? 'partial recording (session ended early)' : null,
          };
        } else {
          recording.note = `continuous recording was ${bytes} bytes, over the ${MEDIA_CAPS.perFindingBytes}-byte per-finding cap, and could not be shrunk; discarded, screenshots retained`;
        }
      } else {
        recording.note = 'browser reported a video path but no readable video file was produced';
      }
    }
    if (!recording.file && screenshots.length >= 2 && hasFfmpeg) {
      // Frame-sequence encode: honest slideshow of key-step frames with
      // real inter-step durations, never labelled continuous video.
      const listFile = path.join(dir, 'frames.txt');
      const lines = [];
      screenshots.forEach((shot, i) => {
        const next = screenshots[i + 1];
        const dur = next ? Math.max(0.5, Math.min((next.atMs - shot.atMs) / 1000, 15)) : 2;
        lines.push(`file '${path.join(dir, shot.file).replace(/'/g, "'\\''")}'`, `duration ${dur.toFixed(2)}`);
      });
      lines.push(`file '${path.join(dir, screenshots[screenshots.length - 1].file).replace(/'/g, "'\\''")}'`);
      await fsp.writeFile(listFile, lines.join('\n'));
      const out = path.join(dir, 'recording-frames.webm');
      const enc = await runFf(['-y', '-f', 'concat', '-safe', '0', '-i', listFile,
        '-vf', `fps=${MEDIA_CAPS.fpsCap},scale=${MEDIA_CAPS.viewport.width}:${MEDIA_CAPS.viewport.height}:force_original_aspect_ratio=decrease,pad=${MEDIA_CAPS.viewport.width}:${MEDIA_CAPS.viewport.height}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`,
        '-c:v', 'libvpx', '-b:v', '800k', '-deadline', 'realtime', '-cpu-used', '5', '-an', out]);
      await fsp.rm(listFile, { force: true }).catch(() => {});
      const stat = enc.ok ? await fsp.stat(out).catch(() => null) : null;
      if (stat?.isFile() && stat.size > 0 && stat.size <= MEDIA_CAPS.perFindingBytes) {
        const buf = await fsp.readFile(out);
        recording = {
          file: 'recording-frames.webm', captureMethod: 'frame-sequence-ffmpeg',
          sha256: sha256(buf), bytes: buf.length, format: 'webm', durationMs,
          note: 'encoded from key-step frames with real step durations; not a continuous screen recording',
        };
      } else if (stat?.isFile()) {
        await fsp.rm(out, { force: true }).catch(() => {});
        recording.note = 'frame-sequence encode exceeded the per-finding cap; discarded, frames retained';
      }
    }
    if (!recording.file && !recording.note) {
      recording.note = hasFfmpeg
        ? 'no continuous recording was produced; key-step frames retained'
        : 'no continuous recording was produced and ffmpeg is not installed; key-step frames retained (frame sequence, not video)';
    }
    await getStore().remove(videoDir).catch(() => {});

    // Per-finding cap: shed intermediate screenshots before the proof.
    let totalBytes = screenshots.reduce((sum, s) => sum + s.bytes, 0) + (recording.bytes ?? 0);
    if (totalBytes > MEDIA_CAPS.perFindingBytes) {
      for (const shot of [...screenshots]) {
        if (totalBytes <= MEDIA_CAPS.perFindingBytes) break;
        if (['start', 'proof', 'end'].includes(shot.kind)) continue;
        await fsp.rm(path.join(dir, shot.file), { force: true }).catch(() => {});
        totalBytes -= shot.bytes;
        shot.droppedForCap = true;
      }
    }
    const keptShots = screenshots.filter((s) => !s.droppedForCap);
    totalBytes = keptShots.reduce((sum, s) => sum + s.bytes, 0) + (recording.bytes ?? 0);

    const cls = verificationClass(finding);
    const manifest = {
      version: 1,
      id: mediaId,
      chatId: String(chatId),
      findingId: finding.id,
      fingerprint: finding.fingerprint ?? null,
      boundEvidenceId: finding.blindCheck?.boundEvidenceId ?? null,
      blindOutcomeAtCapture: finding.blindCheck?.outcome ?? null,
      verificationClassAtCapture: cls,
      actor: actor ? clean(actor, 16) : null,
      target: redactUrl(url),
      targetPattern: canonicalizeTarget(url)?.key ?? null,
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      durationMs,
      outcome,
      outcomeReason,
      wall,
      expect: expect ? {
        provided: true,
        matched: expectResult?.matched === true,
        checks: expectResult?.checks ?? {},
        textHash: expect.textContains ? hashValue(String(expect.textContains)) : null,
        selector: expect.selector ? clean(expect.selector, 120) : null,
        urlContains: expect.urlContains ? clean(expect.urlContains, 120) : null,
        status: expect.status ?? null,
      } : { provided: false, matched: false, checks: {} },
      steps: timeline,
      screenshots: keptShots,
      recording,
      network: (result?.network ?? []).slice(0, 50).map((n) => ({
        method: clean(n.method, 10), urlPattern: canonicalizeTarget(n.url)?.key ?? clean(redactUrl(n.url), 200),
        status: Number.isFinite(n.status) ? n.status : null,
      })),
      provenance: {
        tool: 'record_reproduction',
        scopeChecked: typeof checkScope === 'function',
        maskedSensitiveFields: true,
        viewport: { ...MEDIA_CAPS.viewport },
        hookErrors: result?.hookErrors ?? [],
        stepsTruncated, screenshotTruncated,
      },
      privacyNote: PRIVACY_NOTE,
      dedupKey,
      bound: outcome === 'reproduced' && cls === 'evidence-verified',
      totalBytes,
    };
    manifest.manifestHash = hashValue(manifest);
    await getStore().writeJsonFile(path.join(dir, 'manifest.json'), manifest);
    // manifest.totalBytes (hashed) counts artefacts; the index/quota
    // additionally account the manifest file itself.
    const manifestBytes = await fsp.stat(path.join(dir, 'manifest.json'))
      .then((st) => st.size).catch(() => 0);
    const accountedBytes = totalBytes + manifestBytes;
    await withMediaIndex(userId, chatId, async (entriesNow) => {
      // The index rebuild may already have discovered this manifest on
      // disk; replace, never duplicate.
      const existingIdx = entriesNow.findIndex((e) => e.id === mediaId);
      const entry = { ...indexEntryOf(manifest), bytes: accountedBytes };
      if (existingIdx === -1) entriesNow.push(entry);
      else entriesNow[existingIdx] = entry;
    });
    noteQuotaDelta(userId, accountedBytes);
    await cleanupHuntMedia(userId, chatId, { protectId: mediaId }).catch(() => null);

    // Library: share recording/manifest/screenshots (owner-only signed
    // downloads via files.js; names carry ids only).
    const library = [];
    try {
      const { shareWorkspaceFile } = await import('./files.js');
      const short = `${String(finding.id).slice(-6)}-${mediaId.slice(-6)}`;
      const share = async (file, name, mimeType) => {
        const shared = await shareWorkspaceFile(
          userId, `${mediaDirRel(chatId)}/${mediaId}/${file}`, { name, mimeType, chatId },
        ).catch(() => null);
        if (shared) library.push({ file, libraryId: shared.id, name });
      };
      if (recording.file) await share(recording.file, `reproduction-${short}.webm`, 'video/webm');
      await share('manifest.json', `reproduction-${short}-manifest.json`, 'application/json');
      for (const shot of keptShots) {
        await share(shot.file, `reproduction-${short}-${shot.file}`,
          shot.file.endsWith('.jpg') ? 'image/jpeg' : 'image/png');
      }
    } catch { /* Library sharing is additive; media on disk is the truth */ }

    const presentation = mediaPresentation(manifest, finding);
    return {
      ok: true,
      manifest,
      ref: mediaRef(manifest),
      presentation,
      library,
      note: presentation === 'elite'
        ? 'Elite report media captured and bound to this evidence-verified finding (recording + key-step screenshots in the Library).'
        : outcome === 'reproduced'
          ? `Reproduction recorded, but the finding is ${cls} (not evidence-verified), so this media is labelled not-verified and is not proof until the blind pair passes.`
          : `Media captured but labelled ${outcome}: ${outcomeReason ?? 'reproduction did not reach the proof state'}. It is never presented as proof.`,
    };
  });
}
