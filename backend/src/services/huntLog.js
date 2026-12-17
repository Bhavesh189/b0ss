/**
 * Structured hunt logging (Bhavesh, voice 2026-12-03 22:16 IST; Cycle 12
 * observability kinds + sanitisation + viewer rules).
 *
 * One JSONL file per hunt: data/users/<userId>/hunts/<chatId>/hunt.jsonl.
 * Every agent step writes one line: hunt id, step, phase, tool + args
 * (secrets redacted), duration, result summary or error, tokens and $,
 * model, RAM/CPU at that moment, scope-check decisions, and the agent's
 * stated reason for the step. Phase boundaries and the hunt's end are
 * logged too, so Muse can diagnose a bad hunt from the server logs alone.
 *
 * Cycle 12 adds the supervisor/plan lifecycle kinds (plan-epoch,
 * intent-created/assigned/reviewed/requeued/dropped, worker-spawned/
 * retired, stall-recovery, budget-pause, hunt-control, hunt-entry) so a
 * hunt's plan story is reconstructable from the log alone, plus:
 *  - write-time sanitisation: every string is secret-redacted (server
 *    secrets + token shapes), secret-named keys are masked at any depth,
 *    newlines/control chars are flattened (a model/target string can
 *    never forge a second JSONL line), strings/arrays/objects/entry
 *    bytes are capped — log injection and log-volume attacks die here;
 *  - rotation/trimming sized for the 1 GB VM: 2 MB live file + one
 *    rotated generation, entry byte cap, and trimHuntLog() to shrink a
 *    file back under a byte/line budget keeping the newest lines;
 *  - viewer rules: the hunt's owner sees kinds/ids/codes/counts only
 *    (no free-text fields — model/target text never leaks back through
 *    the log API), an admin sees redacted, truncated free text for
 *    diagnosis but never args/secrets. Neither view ever contains
 *    another user's data: the file is per-user by construction and the
 *    routes check ownership/admin before reading.
 *
 * Logging never throws: a logging failure must not fail a hunt.
 */
import os from 'node:os';
import { getStore, safeSegment } from '../storage/userData.js';
import { redactSecrets, redactUrlString } from '../lib/redact.js';

export const HUNT_LOG_MAX_BYTES = 2_000_000;
export const HUNT_LOG_MAX_LINES = 500;
export const HUNT_LOG_ENTRY_MAX_BYTES = 8192;

/** Cycle 12 supervisor/plan lifecycle kinds (additive; older kinds stay). */
export const PLAN_LOG_KINDS = Object.freeze([
  'plan-epoch',
  'intent-created', 'intent-assigned', 'intent-reviewed',
  'intent-requeued', 'intent-dropped',
  'worker-spawned', 'worker-retired',
  'stall-recovery', 'budget-pause',
  'hunt-control', 'hunt-entry', 'hunt-options',
  // Cycle 24: governor deferrals/backoffs + prompt section accounting.
  'governor-event', 'context-cost',
]);

const SECRET_KEY = /token|password|passwd|secret|credential|api[_-]?key|authorization|cookie|session|private[_-]?key/i;
// Numeric usage counts (tokens, promptTokens, tokenSlice, budgetCapTokens)
// are observability, not credentials — only string token values mask.
const isSecretKey = (key, value) => SECRET_KEY.test(key)
  && !(typeof value === 'number' && Number.isFinite(value) && /tokens|tokenSlice/i.test(key));
// Free-text fields: model/target/user-controlled prose. Kept (redacted +
// truncated) in the file + admin view; stripped from the owner view.
const FREE_TEXT_KEYS = new Set([
  'reason', 'detail', 'title', 'hypothesis', 'summary', 'error', 'message',
  'spawnReason', 'briefDelta', 'next', 'target', 'asset', 'host', 'label',
  'name', 'text', 'content', 'args', 'discarded', 'requeue',
]);

export function huntLogFile(userId, chatId) {
  return getStore().userPath(userId, `hunts/${safeSegment(chatId)}/hunt.jsonl`);
}

/** RAM + load at this moment (cheap reads, no extra dependency). */
export function machineSnapshot() {
  return {
    ramFreeMb: Math.round(os.freemem() / 1048576),
    ramTotalMb: Math.round(os.totalmem() / 1048576),
    load1: Number(os.loadavg()[0].toFixed(2)),
  };
}

const flatten = (s, max) => redactSecrets(String(s)
  // URLs inside free text: query secrets AND path secrets
  // (/reset/<token>) are masked before the line reaches disk.
  .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => redactUrlString(url)))
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u001f\u007f]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, max);

/**
 * Deep-sanitise one log value: secret keys masked, strings redacted +
 * flattened + capped, arrays/objects bounded, non-finite numbers and
 * exotic types dropped to null. Pure; exported for tests.
 */
export function sanitizeLogValue(value, depth = 0) {
  if (value == null) return value ?? null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return flatten(value, depth === 0 ? 500 : 300);
  if (Array.isArray(value)) {
    if (depth > 4) return '[truncated]';
    return value.slice(0, 40).map((v) => sanitizeLogValue(v, depth + 1));
  }
  if (typeof value === 'object') {
    if (depth > 4) return '[truncated]';
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 60)) {
      const key = flatten(k, 80);
      if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      out[key] = isSecretKey(key, v) ? '[redacted]' : sanitizeLogValue(v, depth + 1);
    }
    return out;
  }
  return null;
}

/** One whole entry, sanitised and byte-capped. Pure; exported for tests. */
export function sanitizeHuntLogEntry(entry) {
  const src = entry && typeof entry === 'object' ? entry : {};
  const kind = flatten(src.kind ?? 'event', 60).replace(/[^a-z0-9-]/gi, '-').toLowerCase() || 'event';
  const safe = { kind };
  for (const [k, v] of Object.entries(src)) {
    if (k === 'kind' || k === 'ts') continue;
    const key = flatten(k, 80);
    if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    safe[key] = isSecretKey(key, v) ? '[redacted]' : sanitizeLogValue(v);
  }
  // Byte cap: shrink the largest free-text/array fields until it fits, so
  // one supervisor tick can never write a megabyte line on the 1 GB VM.
  let bytes = Buffer.byteLength(JSON.stringify(safe));
  if (bytes > HUNT_LOG_ENTRY_MAX_BYTES) {
    for (const key of Object.keys(safe).sort((a, b) =>
      JSON.stringify(safe[b] ?? '').length - JSON.stringify(safe[a] ?? '').length)) {
      if (bytes <= HUNT_LOG_ENTRY_MAX_BYTES) break;
      if (key === 'kind') continue;
      const before = JSON.stringify(safe[key] ?? '').length;
      safe[key] = Array.isArray(safe[key])
        ? safe[key].slice(0, 5)
        : typeof safe[key] === 'object' && safe[key] !== null
          ? '[truncated]'
          : flatten(String(safe[key] ?? ''), 120);
      bytes -= before - JSON.stringify(safe[key] ?? '').length;
    }
    safe.truncated = true;
  }
  return safe;
}

/**
 * Viewer projection. 'user' (the hunt owner): structured fields only —
 * kinds, ids, codes, verdicts, counts, timestamps; every free-text field
 * (model/target prose, args, reasons, hosts) is stripped so nothing
 * target-controlled leaks back through the API. 'admin': redacted,
 * truncated free text for diagnosis, but args are always dropped and
 * secret-named keys stay masked. Pure; exported for tests.
 */
export function huntLogForViewer(entries, viewer = 'user') {
  const admin = viewer === 'admin';
  return (Array.isArray(entries) ? entries : []).map((entry) => {
    const safe = sanitizeHuntLogEntry(entry ?? {});
    const out = { ts: typeof entry?.ts === 'string' ? entry.ts.slice(0, 40) : null, ...safe };
    for (const key of Object.keys(out)) {
      if (key === 'args') { delete out[key]; continue; }
      if (!admin && FREE_TEXT_KEYS.has(key)) delete out[key];
      if (!admin && out[key] && typeof out[key] === 'object') {
        // Nested objects keep only scalar structured fields for the owner.
        const walk = (v, d = 0) => {
          if (v == null || typeof v !== 'object') return v;
          if (Array.isArray(v)) return v.slice(0, 20).map((x) => walk(x, d + 1));
          if (d > 3) return '[truncated]';
          const o = {};
          for (const [k, x] of Object.entries(v)) {
            if (FREE_TEXT_KEYS.has(k) || k === 'args') continue;
            o[k] = walk(x, d + 1);
          }
          return o;
        };
        out[key] = walk(out[key]);
      }
    }
    return out;
  });
}

/**
 * Rotate + append are serialised under the log file's lock (Cycle 17):
 * parallel workers used to race rotation — one renamed the live file
 * while another appended into the renamed generation (lines lost from
 * the live log) or two rotations overwrote each other's .1. The lock
 * is short (one stat + one append); contention queues FIFO in-process.
 * A short timeout keeps logging from ever stalling a hunt tick: on
 * storage_busy the entry is dropped (null) rather than blocking.
 */
const LOG_LOCK_OPTS = { staleMs: 15000, timeoutMs: 5000 };
const appendCounts = new Map(); // file -> appends since last trim check

async function rotateIfNeededLocked(file, incomingBytes = 0) {
  const { stat, rename } = await import('node:fs/promises');
  const size = await stat(file).then((s) => s.size).catch(() => 0);
  if (size > 0 && size + incomingBytes > HUNT_LOG_MAX_BYTES) {
    // One rotated generation; a second rotation just overwrites it.
    await rename(file, `${file}.1`).catch(() => {});
    return true;
  }
  return false;
}

async function appendEntriesLocked(userId, chatId, entries) {
  const file = huntLogFile(userId, chatId);
  const lines = entries.map((entry) => ({ ts: new Date().toISOString(), ...sanitizeHuntLogEntry(entry) }));
  const bytes = lines.reduce((sum, l) => sum + Buffer.byteLength(JSON.stringify(l)) + 1, 0);
  await rotateIfNeededLocked(file, bytes);
  await getStore().appendLines(file, lines);
  // Trim is no longer dead code: every 500 appends the live file is
  // trimmed back under its byte/line budget inside the same lock, so
  // a long supervisor hunt cannot outgrow the rotation bound if
  // rotation ever fails (e.g. rename refused).
  const count = (appendCounts.get(file) ?? 0) + lines.length;
  if (count >= 500) {
    appendCounts.set(file, 0);
    await trimHuntLogLocked(userId, chatId, {}).catch(() => {});
  } else {
    appendCounts.set(file, count);
    // Bounded (1 GB VM): forgetting a count only delays a trim check.
    if (appendCounts.size > 5000) {
      for (const k of appendCounts.keys()) {
        if (appendCounts.size <= 4000) break;
        if (k !== file) appendCounts.delete(k);
      }
    }
  }
  return lines;
}

/** Appends one hunt-log line. Never throws. Sanitised here, so a caller can never leak a secret or forge a line by forgetting. */
export async function appendHuntLog(userId, chatId, entry) {
  try {
    const file = huntLogFile(userId, chatId);
    const [line] = await getStore().withLock(
      file, () => appendEntriesLocked(userId, chatId, [entry]), LOG_LOCK_OPTS,
    );
    return line ?? null;
  } catch {
    /* logging must never break a hunt */
    return null;
  }
}

/** Append several entries (one tick's lifecycle events) under ONE lock
 * acquisition and one write. Never throws. */
export async function appendHuntLogs(userId, chatId, entries) {
  const list = Array.isArray(entries) ? entries.slice(0, 120) : [];
  if (!list.length) return [];
  try {
    const file = huntLogFile(userId, chatId);
    return await getStore().withLock(
      file, () => appendEntriesLocked(userId, chatId, list), LOG_LOCK_OPTS,
    );
  } catch {
    return list.map(() => null);
  }
}

/** Last `limit` lines of a hunt's log (newest last). */
export async function readHuntLog(userId, chatId, { limit = HUNT_LOG_MAX_LINES } = {}) {
  const lines = await getStore().readLines(huntLogFile(userId, chatId));
  const n = Math.max(1, Math.min(9999, Math.round(Number(limit) || HUNT_LOG_MAX_LINES)));
  return lines.slice(-n);
}

/**
 * Shrink a hunt log back under a byte + line budget, keeping the newest
 * lines (supervisor volume guard for long hunts on the 1 GB disk).
 * Returns { before, after, removed } line counts. Never throws.
 * Runs under the same lock as appends (no trim/append race) and writes
 * via the store's atomic tmp+fsync+rename (unique tmp, crash-safe) —
 * the old fixed `${file}.trim` tmp could collide across processes.
 */
async function trimHuntLogLocked(userId, chatId, {
  maxBytes = HUNT_LOG_MAX_BYTES, maxLines = 2000,
} = {}) {
  const file = huntLogFile(userId, chatId);
  const lines = await getStore().readLines(file, { maxBytes: Math.max(maxBytes * 2, 1_000_000) });
  let kept = lines.slice(-Math.max(1, maxLines));
  let bytes = kept.reduce((sum, l) => sum + Buffer.byteLength(JSON.stringify(l)) + 1, 0);
  while (kept.length > 1 && bytes > maxBytes) {
    bytes -= Buffer.byteLength(JSON.stringify(kept[0])) + 1;
    kept = kept.slice(1);
  }
  if (kept.length === lines.length) return { before: lines.length, after: kept.length, removed: 0 };
  const text = kept
    .map((l) => JSON.stringify({ ts: typeof l?.ts === 'string' ? l.ts.slice(0, 40) : null, ...sanitizeHuntLogEntry(l) }))
    .join('\n') + (kept.length ? '\n' : '');
  await getStore().writeBuffer(file, Buffer.from(text, 'utf8'));
  return { before: lines.length, after: kept.length, removed: lines.length - kept.length };
}

export async function trimHuntLog(userId, chatId, opts = {}) {
  try {
    const file = huntLogFile(userId, chatId);
    return await getStore().withLock(
      file, () => trimHuntLogLocked(userId, chatId, opts), LOG_LOCK_OPTS,
    );
  } catch {
    return { before: 0, after: 0, removed: 0 };
  }
}
