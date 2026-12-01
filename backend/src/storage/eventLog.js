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

function files(userId, chatId) {
  const dir = huntDir(userId, chatId);
  return { dir, log: path.join(dir, 'events.jsonl'), seq: path.join(dir, 'events.seq') };
}

/** Appends one event and returns it with its `seq` and timestamp. */
export async function appendEvent(userId, chatId, type, data, meta = {}) {
  const s = getStore();
  const f = files(userId, chatId);
  return s.withLock(f.log, async () => {
    const last = Number(await fsp.readFile(f.seq, 'utf8').catch(() => '0')) || 0;
    const event = { seq: last + 1, type, data, at: new Date().toISOString(), ...meta };
    await s.appendLine(f.log, event);
    await fsp.writeFile(f.seq, String(event.seq));
    return event;
  });
}

export async function readEvents(userId, chatId, afterSeq = 0) {
  const events = await getStore().readLines(files(userId, chatId).log);
  return events.filter((e) => e.seq > afterSeq);
}

export async function lastSeq(userId, chatId) {
  return Number(await fsp.readFile(files(userId, chatId).seq, 'utf8').catch(() => '0')) || 0;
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
