/**
 * Read-only server health for Admin -> Health (the Oracle VM).
 *
 * Nothing here can stop or restart anything: the server runs non-stop. It
 * only reads: process + container memory, host RAM and swap (/proc/meminfo),
 * disk, database, whether the AI provider answers, the hunt queue, how often
 * the API restarted, and the last few error lines (already secret-redacted).
 */
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config/env.js';
import { mongoose } from '../db/mongo.js';
import { onErrorLine } from '../lib/logger.js';

const STARTED_AT = Date.now();
const MAX_ERRORS = 10;
const recentErrors = [];

/** Called by the logger for every error line (text is redacted there first). */
export function rememberError(message) {
  // Only real text is kept: an object never reads "[object Object]" in
  // Admin -> Health, and a throwing toString never breaks logging.
  if (typeof message !== 'string' || !message.trim()) return;
  recentErrors.push({ at: new Date().toISOString(), message: message.slice(0, 300) });
  if (recentErrors.length > MAX_ERRORS) recentErrors.shift();
}

onErrorLine(rememberError);

const bootsFile = () => path.join(config.DATA_DIR, 'system', 'boots.json');

/** One line per API start, kept on the data volume (so container restarts are counted). */
export async function recordBoot() {
  try {
    await fs.mkdir(path.dirname(bootsFile()), { recursive: true });
    const boots = await readBoots();
    boots.push(new Date().toISOString());
    await fs.writeFile(bootsFile(), JSON.stringify(boots.slice(-50)));
  } catch {
    // health bookkeeping must never stop the server from starting
  }
}

async function readBoots() {
  try {
    const list = JSON.parse(await fs.readFile(bootsFile(), 'utf8'));
    // Only real boot timestamps, ring-capped like recordBoot writes: a
    // torn/hand-edited file never fabricates restarts or a last start.
    return (Array.isArray(list) ? list : [])
      .filter((t) => typeof t === 'string' && !Number.isNaN(Date.parse(t)))
      .slice(-50);
  } catch {
    return [];
  }
}

async function readFile(p) {
  return fs.readFile(p, 'utf8').then((v) => v.trim()).catch(() => null);
}

/** Container memory limit/usage (cgroup v2, then v1); null when unknown or unlimited. */
async function containerMemory() {
  const max = (await readFile('/sys/fs/cgroup/memory.max')) ?? (await readFile('/sys/fs/cgroup/memory/memory.limit_in_bytes'));
  const cur = (await readFile('/sys/fs/cgroup/memory.current')) ?? (await readFile('/sys/fs/cgroup/memory/memory.usage_in_bytes'));
  const num = (v) => (v && /^\d+$/.test(v) ? Number(v) : null);
  const limit = num(max);
  return { limitBytes: limit && limit < 2 ** 50 ? limit : null, usedBytes: num(cur) };
}

/** Host RAM + swap. /proc/meminfo is the host's view even inside a container. */
async function hostMemory() {
  const info = await readFile('/proc/meminfo');
  const kb = (key) => {
    const m = info?.match(new RegExp(`^${key}:\\s+(\\d+)`, 'm'));
    return m ? Number(m[1]) * 1024 : null;
  };
  return {
    totalBytes: kb('MemTotal') ?? os.totalmem(),
    availableBytes: kb('MemAvailable') ?? os.freemem(),
    swapTotalBytes: kb('SwapTotal'),
    swapFreeBytes: kb('SwapFree'),
  };
}

async function disk(dir) {
  try {
    const s = await fs.statfs(dir);
    return { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize };
  } catch {
    return null;
  }
}

// The AI check calls the provider's model list (no tokens used), at most once a minute.
let aiCache = { at: 0, value: null };
async function aiReachable() {
  if (!config.aiConfigured) return { state: 'not_configured' };
  if (Date.now() - aiCache.at < 60_000 && aiCache.value) return aiCache.value;
  const base = String(config.AI_BASE_URL || '').replace(/\/+$/, '');
  let value;
  if (!base) value = { state: 'unknown' };
  else {
    const started = Date.now();
    try {
      const res = await fetch(`${base}/models`, { headers: { Authorization: `Bearer ${config.AI_API_KEY}` }, signal: AbortSignal.timeout(5000) });
      await res.body?.cancel?.().catch(() => {}); // status-only probe; body never read
      value = { state: res.status < 500 ? 'reachable' : 'error', httpStatus: res.status, ms: Date.now() - started };
    } catch {
      value = { state: 'unreachable', ms: Date.now() - started };
    }
  }
  aiCache = { at: Date.now(), value };
  return value;
}

// Junk-safe coercion at the health boundary: the frontend coerces
// before render (admin/adminPlatformState.js healthView), but queue
// counts, the boots file, remembered errors and container/host byte
// parsing (a huge cgroup/meminfo number reads Infinity) reached
// clients raw. Same caps/closed sets here; junk reads as unknown
// (null), never Running/Connected/down; valid payloads pass exact.
const MAX_BYTES = 1e18;
const MAX_COUNT = 1_000_000_000;
const AI_STATES = new Set(['reachable', 'error', 'unreachable', 'not_configured', 'unknown']);
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const textOrNull = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const dateOrNull = (v) => (typeof v === 'string' && v && !Number.isNaN(new Date(v).getTime()) ? v : null);
const intIn = (v, min, max, fallback) => (Number.isInteger(v) && v >= min && v <= max ? v : fallback);
const countOrNull = (v) => intIn(v, 0, MAX_COUNT, null);
const bytesOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_BYTES ? v : null);
const secondsOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_COUNT ? v : null);

export function toPublicHealth(raw) {
  const data = obj(raw) ?? {};
  const api = obj(data.api);
  const ai = obj(data.ai);
  const host = obj(data.host);
  const container = obj(data.container);
  const diskInfo = obj(data.disk);
  const queue = obj(data.queue);
  const restarts = obj(data.restarts);

  const errors = [];
  for (const value of Array.isArray(data.recentErrors) ? data.recentErrors : []) {
    if (errors.length >= MAX_ERRORS) break;
    const item = obj(value);
    const message = textOrNull(item?.message, 300);
    if (!message) continue;
    errors.push({ at: dateOrNull(item.at), message });
  }

  return {
    checkedAt: dateOrNull(data.checkedAt),
    api: api
      ? {
          ok: api.ok === true,
          uptimeSec: secondsOrNull(api.uptimeSec),
          node: textOrNull(api.node, 30),
          rssBytes: bytesOrNull(api.rssBytes),
          heapUsedBytes: bytesOrNull(api.heapUsedBytes),
        }
      : null,
    db: data.db === 'up' || data.db === 'down' ? data.db : null,
    ai: ai
      ? {
          state: AI_STATES.has(ai.state) ? ai.state : null,
          // Not-configured payloads omit these; keep the keys absent
          // rather than inventing nulls.
          ...(ai.httpStatus !== undefined ? { httpStatus: intIn(ai.httpStatus, 100, 599, null) } : {}),
          ...(ai.ms !== undefined
            ? { ms: typeof ai.ms === 'number' && Number.isFinite(ai.ms) && ai.ms >= 0 ? Math.min(ai.ms, MAX_COUNT) : null }
            : {}),
        }
      : null,
    host: host
      ? {
          cpus: intIn(host.cpus, 1, 100_000, null),
          load: (Array.isArray(host.load) ? host.load : [])
            .filter((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1_000_000)
            .slice(0, 3),
          uptimeSec: secondsOrNull(host.uptimeSec),
          totalBytes: bytesOrNull(host.totalBytes),
          availableBytes: bytesOrNull(host.availableBytes),
          swapTotalBytes: bytesOrNull(host.swapTotalBytes),
          swapFreeBytes: bytesOrNull(host.swapFreeBytes),
        }
      : null,
    container: container
      ? { limitBytes: bytesOrNull(container.limitBytes), usedBytes: bytesOrNull(container.usedBytes) }
      : null,
    disk: diskInfo ? { totalBytes: bytesOrNull(diskInfo.totalBytes), freeBytes: bytesOrNull(diskInfo.freeBytes) } : null,
    queue: queue
      ? {
          huntsRunning: countOrNull(queue.huntsRunning),
          huntsQueued: countOrNull(queue.huntsQueued),
          huntsFailed24h: countOrNull(queue.huntsFailed24h),
          maxConcurrentHunts: countOrNull(queue.maxConcurrentHunts),
        }
      : null,
    restarts: restarts
      ? { last24h: countOrNull(restarts.last24h), lastStartAt: dateOrNull(restarts.lastStartAt) }
      : null,
    recentErrors: errors,
  };
}

export async function serverHealth({ queue = null } = {}) {
  const mem = process.memoryUsage();
  const [container, host, diskInfo, ai, boots] = await Promise.all([containerMemory(), hostMemory(), disk(config.DATA_DIR), aiReachable(), readBoots()]);
  const dayAgo = Date.now() - 86_400_000;
  return toPublicHealth({
    checkedAt: new Date().toISOString(),
    api: { ok: true, uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000), node: process.version, rssBytes: mem.rss, heapUsedBytes: mem.heapUsed },
    db: mongoose.connection.readyState === 1 ? 'up' : 'down',
    ai,
    host: { cpus: os.cpus().length, load: os.loadavg().map((n) => Math.round(n * 100) / 100), uptimeSec: Math.round(os.uptime()), ...host },
    container,
    disk: diskInfo,
    queue,
    restarts: { last24h: Math.max(0, boots.filter((t) => Date.parse(t) >= dayAgo).length - 1), lastStartAt: boots.at(-1) ?? null },
    recentErrors: [...recentErrors].reverse(),
  });
}
