/**
 * Durable, replayable event log for a hunt.
 *
 * Every event the agent emits (user_message, status, delta, tool, approval,
 * done, error, job) is appended to hunts/<chatId>/events.jsonl with an
 * increasing `seq`. That is what makes hunts survive a closed browser tab:
 *  - the worker writes events, whoever is listening reads them;
 *  - a client that reconnects asks for `?after=<seq>` and catches up;
 *  - it works across processes (API and worker) with no message broker.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getStore, huntDir } from './userData.js';

/** Bounded retention (Cycle 17): a long hunt's delta events cannot
 * grow events.jsonl without limit on the 1 GB VM. Past the byte cap
 * the log is rewritten keeping the newest events (seq preserved, so
 * live tail/reconnect after a recent seq is unaffected). */
export const EVENT_LOG_MAX_BYTES = 16 * 1024 * 1024;
export const EVENT_LOG_KEEP_EVENTS = 20000;

function files(userId, chatId) {
  const dir = huntDir(userId, chatId);
  return { dir, log: path.join(dir, 'events.jsonl'), seq: path.join(dir, 'events.seq') };
}

/** Appends one event and returns it with its `seq` and timestamp. */
async function lastSeqLocked(s, f) {
  const raw = await fsp.readFile(f.seq, 'utf8').catch(() => '');
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed > 0) return parsed;
  // Seq file missing/torn (crash mid-write used to reset seq to 1 and
  // duplicate every sequence number): recover from the log tail.
  const tail = await s.readLines(f.log, { maxBytes: 1_000_000 });
  return tail.reduce((max, e) => Math.max(max, Number(e?.seq) || 0), 0);
}

export async function appendEvent(userId, chatId, type, data, meta = {}, {
  maxBytes = EVENT_LOG_MAX_BYTES, keepEvents = EVENT_LOG_KEEP_EVENTS,
} = {}) {
  const s = getStore();
  const f = files(userId, chatId);
  return s.withLock(f.log, async () => {
    const last = await lastSeqLocked(s, f);
    const event = { seq: last + 1, type, data, at: new Date().toISOString(), ...meta };
    await s.appendLine(f.log, event);
    // Atomic seq write (tmp+fsync+rename): a crash leaves old or new.
    await s.writeBuffer(f.seq, Buffer.from(String(event.seq), 'utf8'));
    const size = await fsp.stat(f.log).then((st) => st.size).catch(() => 0);
    if (size > maxBytes) {
      const events = await s.readLines(f.log, { maxBytes: maxBytes * 2 });
      const kept = events.slice(-Math.max(1, keepEvents));
      if (kept.length < events.length) {
        await s.writeBuffer(
          f.log,
          Buffer.from(kept.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8'),
        );
      }
    }
    return event;
  });
}

/**
 * A resume cursor can never sit ahead of the log: a stale client (seq
 * from another chat, a reset log) or a huge digit string that Number()
 * turned into Infinity would replay nothing and then swallow every
 * live event too, because tail dedupe compares real seqs against the
 * future cursor. Clamp to the latest seq, like the user-events stream.
 * Junk/negative cursors restart from the beginning.
 */
export function clampAfterSeq(afterSeq, latestSeq) {
  const latest = Number.isInteger(latestSeq) && latestSeq > 0 ? latestSeq : 0;
  const after = Number(afterSeq);
  if (Number.isNaN(after) || after <= 0) return 0;
  if (!Number.isFinite(after) || after > latest) return latest;
  return Math.floor(after);
}

export async function readEvents(userId, chatId, afterSeq = 0) {
  const events = await getStore().readLines(files(userId, chatId).log);
  // A torn row that parsed to null/a primitive must not throw here and
  // blank the whole replay/timeline; only real event objects pass.
  return events.filter((e) => e && typeof e === 'object' && e.seq > afterSeq);
}

export async function lastSeq(userId, chatId) {
  const f = files(userId, chatId);
  const parsed = Number(await fsp.readFile(f.seq, 'utf8').catch(() => ''));
  if (Number.isInteger(parsed) && parsed > 0) return parsed;
  const tail = await getStore().readLines(f.log, { maxBytes: 1_000_000 }).catch(() => []);
  return tail.reduce((max, e) => Math.max(max, Number(e?.seq) || 0), 0);
}

/**
 * Follows the log like `tail -f`: calls `onEvent` for every event after
 * `afterSeq`, then keeps polling for new ones until `stop()` is called.
 * Polling (instead of fs.watch) is boring but reliable on every filesystem.
 */
export function tailEvents(userId, chatId, afterSeq, onEvent, { intervalMs = 150 } = {}) {
  const { log } = files(userId, chatId);
  let offset = 0;
  let buffered = '';
  let lastDelivered = afterSeq;
  let stopped = false;
  let timer = null;

  async function poll() {
    if (stopped) return;
    try {
      const stat = await fsp.stat(log).catch(() => null);
      // Trim rewrites the log smaller: offset past EOF would freeze the
      // stream until it regrows past the old size. Restart from 0;
      // lastDelivered seq dedupe prevents replays.
      if (stat && stat.size < offset) { offset = 0; buffered = ''; }
      if (stat && stat.size > offset) {
        const handle = await fsp.open(log, 'r');
        const length = stat.size - offset;
        const buf = Buffer.alloc(length);
        await handle.read(buf, 0, length, offset);
        await handle.close();
        offset = stat.size;
        buffered += buf.toString('utf8');
        const lines = buffered.split('\n');
        buffered = lines.pop() ?? '';
        for (const line of lines) {
          if (!line) continue;
          let event;
          try {
            event = JSON.parse(line);
          } catch {
            continue;
          }
          if (event.seq > lastDelivered) {
            lastDelivered = event.seq;
            if (!stopped) await onEvent(event);
          }
        }
      }
    } catch {
      /* transient read error: try again next tick */
    }
    if (!stopped) timer = setTimeout(poll, intervalMs);
  }

  poll();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

export function eventLogExists(userId, chatId) {
  return fs.existsSync(files(userId, chatId).log);
}
