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
  recentErrors.push({ at: new Date().toISOString(), message: String(message ?? '').slice(0, 300) });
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
    return Array.isArray(list) ? list : [];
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

export async function serverHealth({ queue = null } = {}) {
  const mem = process.memoryUsage();
  const [container, host, diskInfo, ai, boots] = await Promise.all([containerMemory(), hostMemory(), disk(config.DATA_DIR), aiReachable(), readBoots()]);
  const dayAgo = Date.now() - 86_400_000;
  return {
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
  };
}
