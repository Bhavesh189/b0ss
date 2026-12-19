/*
  Pure view builders for Admin -> Platform (GET /admin/platform) and
  Admin -> Health (GET /admin/health). The payloads can be partial or
  from an older build, so junk must never crash the tabs, reach React
  as a child, or fabricate state: a string "false" owner/active never
  poses as Owner or Signed in, limits outside the backend ranges fall
  back to the defaults instead of posing as set, duplicate or
  path-like admin emails never render a second Remove button, object
  name/grantedBy/message never renders, and health junk reads as
  unknown rather than Running/Connected. Valid payloads pass exact.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const list = (v) => (Array.isArray(v) ? v : []);

// Backend limits (platformState.js / routes/admin.js): message limits
// 1..1000 / 0..1000, token caps 0..100M, accounts per device 1..100,
// admin email validAdminEmail (<= 254), name maxlength 60, health
// recentErrors ring cap 10 with messages sliced to 300.
const MAX_MESSAGE_LIMIT = 1000;
const MAX_TOKEN_CAP = 100_000_000;
const MAX_ACCOUNTS_PER_DEVICE = 100;
// No backend cap on granted admins; bound the render only.
const MAX_ADMINS = 500;
const MAX_ERRORS = 10;
const MAX_BYTES = 1e18;
const MAX_COUNT = 1_000_000_000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const AI_STATES = new Set(['reachable', 'error', 'unreachable', 'not_configured', 'unknown']);

const textOrNull = (v, max) => (typeof v === 'string' && v.trim() ? capText(v.trim(), max) : null);

function dateOrNull(v) {
  return typeof v === 'string' && v && !Number.isNaN(new Date(v).getTime()) ? v : null;
}

function intIn(v, min, max, fallback) {
  return Number.isInteger(v) && v >= min && v <= max ? v : fallback;
}

function countOrNull(v) {
  return Number.isInteger(v) && v >= 0 && v <= MAX_COUNT ? v : null;
}

function bytesOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_BYTES ? v : null;
}

function secondsOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_COUNT ? v : null;
}

export function platformStateView(raw) {
  const data = obj(raw);
  if (!data) return null;

  const admins = [];
  const seen = new Set();
  for (const value of list(data.admins)) {
    if (admins.length >= MAX_ADMINS) break;
    const item = obj(value);
    if (!item || typeof item.email !== 'string') continue;
    // Backend stores granted/owner emails trimmed and lower-cased;
    // anything else (path-like, blank, over-long) gets no row and
    // therefore no Remove button into the revoke route.
    const email = item.email.trim().toLowerCase();
    if (email.length > 254 || !EMAIL_RE.test(email) || seen.has(email)) continue;
    seen.add(email);
    admins.push({
      email,
      name: textOrNull(item.name, 60),
      active: item.active === true,
      owner: item.owner === true,
      grantedBy: textOrNull(item.grantedBy, 254),
      grantedAt: dateOrNull(item.grantedAt),
    });
  }

  return {
    mode: data.mode === 'production' ? 'production' : 'test',
    testMessageLimit: intIn(data.testMessageLimit, 1, MAX_MESSAGE_LIMIT, 10),
    freeMessageLimit: intIn(data.freeMessageLimit, 0, MAX_MESSAGE_LIMIT, 5),
    guestTokenCap: intIn(data.guestTokenCap, 0, MAX_TOKEN_CAP, 20000),
    freeTokenCap: intIn(data.freeTokenCap, 0, MAX_TOKEN_CAP, 50000),
    perMessageTokenCap: intIn(data.perMessageTokenCap, 0, MAX_TOKEN_CAP, 25000),
    maxAccountsPerDevice: intIn(data.maxAccountsPerDevice, 1, MAX_ACCOUNTS_PER_DEVICE, 3),
    modeChangedAt: dateOrNull(data.modeChangedAt),
    modeChangedBy: textOrNull(data.modeChangedBy, 254),
    admins,
  };
}

export function healthView(raw) {
  const data = obj(raw);
  if (!data) return null;

  const api = obj(data.api);
  const ai = obj(data.ai);
  const host = obj(data.host);
  const container = obj(data.container);
  const disk = obj(data.disk);
  const queue = obj(data.queue);
  const restarts = obj(data.restarts);

  const recentErrors = [];
  for (const value of list(data.recentErrors)) {
    if (recentErrors.length >= MAX_ERRORS) break;
    const item = obj(value);
    const message = textOrNull(item?.message, 300);
    if (!message) continue;
    recentErrors.push({ at: dateOrNull(item.at), message });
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
          // Older payloads omit these when not configured; keep the
          // keys absent rather than inventing nulls.
          ...(ai.httpStatus !== undefined ? { httpStatus: intIn(ai.httpStatus, 100, 599, null) } : {}),
          ...(ai.ms !== undefined
            ? { ms: typeof ai.ms === 'number' && Number.isFinite(ai.ms) && ai.ms >= 0 ? Math.min(ai.ms, MAX_COUNT) : null }
            : {}),
        }
      : null,
    host: host
      ? {
          cpus: intIn(host.cpus, 1, 100_000, null),
          // os.loadavg() is three numbers; junk entries drop.
          load: list(host.load)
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
    disk: disk ? { totalBytes: bytesOrNull(disk.totalBytes), freeBytes: bytesOrNull(disk.freeBytes) } : null,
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
    recentErrors,
  };
}
