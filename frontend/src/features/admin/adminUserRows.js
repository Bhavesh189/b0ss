/*
  Pure view builders for Admin -> Users / Activity (GET /admin/users,
  /admin/users/:id, /admin/activity). The payload can be partial or
  from an older build, so junk must never crash the tab, reach React
  as a child, or reach a user route (detail/block/grant/bulk-delete)
  as a path segment. Only a first-seen safe-segment id keeps its
  action; a duplicate id is one account, one row. Type/method/mode
  come from closed sets, so junk never poses as a real account type
  or fabricates a Production mode; a newer backend event type still
  shows as itself when it is a plain token. Only real booleans count
  for blocked, dates are real-or-null, and counts are bounded.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const list = (v) => (Array.isArray(v) ? v : []);

// Backend caps: adminUsers limit <= 100, adminActivity limit <= 200,
// adminUserDetail activity limit <= 500.
const MAX_USERS = 100;
const MAX_ACTIVITY = 200;
const MAX_DETAIL_ACTIVITY = 500;
const MAX_DEVICE_ACCOUNTS = 100;
// No real count approaches this; valid counts pass exact.
const MAX_COUNT = 1_000_000_000;
// Backend ids are ObjectId hex; same safe-segment rule as the other
// admin row modules so a path-like id can never reach a route.
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const TYPES = ['guest', 'google', 'email'];
const METHODS = ['email', 'google', 'guest'];
const EVENT_TYPE = /^[a-z_]{1,40}$/;
// Backend account enum: a torn/unknown reason is null, never an admin block.
const BLOCKED_REASONS = ['device_abuse', 'admin'];

const safeId = (v) => (typeof v === 'string' && SAFE_ID.test(v) ? v : '');
const text = (v, max) => capText(typeof v === 'string' ? v.trim() : '', max);
const textOrNull = (v, max) => text(v, max) || null;

function countOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(Math.floor(value), MAX_COUNT)
    : 0;
}

function countOrNull(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? Math.min(value, MAX_COUNT)
    : null;
}

function realDate(v) {
  if (typeof v !== 'string' || v.length > 40) return null;
  return Number.isNaN(new Date(v).getTime()) ? null : v;
}

function userRow(value, index, seen) {
  const item = obj(value);
  if (!item) return null;
  const id = safeId(item.id);
  // A duplicate id would render two rows opening one account.
  if (id && seen.has(id)) return null;
  if (id) seen.add(id);
  return {
    key: id ? `${id}#${index}` : `row-${index}`,
    id,
    canOpen: Boolean(id),
    // Backend name maxlength is 60; emails cap at 254.
    name: text(item.name, 60),
    email: textOrNull(item.email, 254),
    googleEmail: textOrNull(item.googleEmail, 254),
    avatarUrl: textOrNull(item.avatarUrl, 2048),
    type: TYPES.includes(item.type) ? item.type : 'unknown',
    createdAt: realDate(item.createdAt),
    lastLoginAt: realDate(item.lastLoginAt),
    lastActiveAt: realDate(item.lastActiveAt),
    loginCount: countOrZero(item.loginCount),
    messageCount: countOrZero(item.messageCount),
    huntCount: countOrZero(item.huntCount),
    credits: countOrZero(item.credits),
    blocked: item.blocked === true,
    blockedReason: BLOCKED_REASONS.includes(item.blockedReason) ? item.blockedReason : null,
    blockedAt: realDate(item.blockedAt),
    blockedBy: textOrNull(item.blockedBy, 254),
    accountsOnDevice: countOrNull(item.accountsOnDevice),
  };
}

// Only the meta describeEvent reads, each field junk-safe: keys must be
// a real list of strings (a string crashed on .join), mode is a closed
// set (junk used to read as Production).
function eventMeta(value) {
  const meta = obj(value);
  if (!meta) return null;
  const out = {};
  if (meta.via === 'voice') out.via = 'voice';
  const outcome = textOrNull(meta.outcome, 40);
  if (outcome) out.outcome = outcome;
  if (Array.isArray(meta.keys)) {
    const keys = meta.keys.filter((k) => typeof k === 'string' && k.trim()).slice(0, 20)
      .map((k) => text(k, 40));
    if (keys.length) out.keys = keys;
  }
  const email = textOrNull(meta.email, 254);
  if (email) out.email = email;
  if (meta.mode === 'test' || meta.mode === 'production') out.mode = meta.mode;
  return Object.keys(out).length ? out : null;
}

function eventRow(value, index, seen) {
  const item = obj(value);
  if (!item) return null;
  const id = safeId(item.id);
  if (id && seen.has(id)) return null;
  if (id) seen.add(id);
  return {
    key: id ? `${id}#${index}` : `row-${index}`,
    id,
    userName: textOrNull(item.userName, 60),
    type: typeof item.type === 'string' && EVENT_TYPE.test(item.type) ? item.type : 'unknown',
    method: METHODS.includes(item.method) ? item.method : null,
    // Backend device label maxlength is 60.
    device: textOrNull(item.device, 60),
    meta: eventMeta(item.meta),
    at: realDate(item.at),
  };
}

function rows(value, max, rowOf) {
  const seen = new Set();
  const out = [];
  for (const [index, entry] of list(value).slice(0, max).entries()) {
    const row = rowOf(entry, index, seen);
    if (row) out.push(row);
  }
  return out;
}

// Pager numbers are real and in range: page clamps into 1..pages.
function pageOf(data, items) {
  const pages = Math.max(1, countOrZero(data.pages) || 1);
  return {
    items,
    page: Math.min(pages, Math.max(1, countOrZero(data.page) || 1)),
    pages,
    total: countOrZero(data.total),
  };
}

export function adminUsersPage(data) {
  const page = obj(data);
  if (!page) return null;
  return pageOf(page, rows(page.items, MAX_USERS, userRow));
}

export function adminActivityPage(data) {
  const page = obj(data);
  if (!page) return null;
  return pageOf(page, rows(page.items, MAX_ACTIVITY, eventRow));
}

function deviceRow(value, index, seen) {
  const item = obj(value);
  if (!item) return null;
  const id = safeId(item.id);
  // A duplicate id would put one account in the bulk-remove set twice.
  if (id && seen.has(id)) return null;
  if (id) seen.add(id);
  return {
    key: id ? `${id}#${index}` : `row-${index}`,
    id,
    canSelect: Boolean(id),
    name: text(item.name, 60),
    email: textOrNull(item.email, 254),
    createdAt: realDate(item.createdAt),
    blocked: item.blocked === true,
  };
}

export function adminUserDetail(data) {
  const detail = obj(data);
  // No real user object = no block/grant actions to offer.
  if (!detail || !obj(detail.user)) return null;
  return {
    user: userRow(detail.user, 0, new Set()),
    activity: rows(detail.activity, MAX_DETAIL_ACTIVITY, eventRow),
    deviceAccounts: rows(detail.deviceAccounts, MAX_DEVICE_ACCOUNTS, deviceRow),
  };
}

/**
 * The blocked banner sentence for one coerced user row. Only a real
 * 'admin' reason may say an admin did it and only a known reason may
 * name its actor; a torn row (blocked, reason null/unknown) reads as
 * plain "Blocked" with no invented actor and no dangling date separator.
 * dateLabel is the caller's formatted blockedAt ('' when there is none).
 */
export function blockedNotice(user, dateLabel) {
  const u = obj(user);
  if (!u || u.blocked !== true) return null;
  const reason = BLOCKED_REASONS.includes(u.blockedReason) ? u.blockedReason : null;
  let head = 'Blocked';
  if (reason === 'device_abuse') head = 'Blocked automatically — too many accounts from one device';
  else if (reason === 'admin') head = 'Blocked by an admin';
  const by = reason ? textOrNull(u.blockedBy, 254) : null;
  if (by) head += ` (${by})`;
  const when = realDate(u.blockedAt) && typeof dateLabel === 'string' ? dateLabel.trim() : '';
  if (when) head += ` · ${when}`;
  return `${head}. The user sees a notice in chat and a restore request is in the Inbox.`;
}
