/**
 * Structured hunt logging (Bhavesh, voice 2026-12-03 22:16 IST).
 *
 * One JSONL file per hunt: data/users/<userId>/hunts/<chatId>/hunt.jsonl.
 * Every agent step writes one line: hunt id, step, phase, tool + args
 * (secrets redacted), duration, result summary or error, tokens and $,
 * model, RAM/CPU at that moment, scope-check decisions, and the agent's
 * stated reason for the step. Phase boundaries and the hunt's end are
 * logged too, so Muse can diagnose a bad hunt from the server logs alone.
 *
 * Rotation: the file is capped at 2 MB; when it grows past that, the old
 * file moves to hunt.jsonl.1 (one generation kept) and a fresh one starts,
 * so a long hunt never stresses the 1 GB disk. Logging never throws: a
 * logging failure must not fail a hunt.
 *
 * Nothing here contains message text from other users, and no secrets:
 * args go through the same redaction as the tool-call audit log.
 */
import os from 'node:os';
import { getStore, safeSegment } from '../storage/userData.js';

const MAX_BYTES = 2_000_000;
const MAX_LINES = 500;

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

const redactArgs = (args) =>
  JSON.parse(
    JSON.stringify(args ?? {}, (k, v) =>
      /token|password|secret|credential|api[_-]?key|authorization/i.test(k) ? '[redacted]' : v,
    ),
  );

/** Appends one hunt-log line. Never throws. Args are redacted here, so a caller can never leak a secret into the log by forgetting. */
export async function appendHuntLog(userId, chatId, entry) {
  try {
    const store = getStore();
    const file = huntLogFile(userId, chatId);
    const { stat, rename } = await import('node:fs/promises');
    const size = await stat(file)
      .then((s) => s.size)
      .catch(() => 0);
    if (size > MAX_BYTES) {
      // One rotated generation; a second rotation just overwrites it.
      await rename(file, `${file}.1`).catch(() => {});
    }
    const safe = entry.args ? { ...entry, args: redactArgs(entry.args) } : entry;
    await store.appendLine(file, { ts: new Date().toISOString(), ...safe });
  } catch {
    /* logging must never break a hunt */
  }
}

/** Last `limit` lines of a hunt's log (newest last), for the Admin view. */
export async function readHuntLog(userId, chatId, { limit = MAX_LINES } = {}) {
  const lines = await getStore().readLines(huntLogFile(userId, chatId));
  return lines.slice(-limit);
}
