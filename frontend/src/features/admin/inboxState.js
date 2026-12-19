/*
  Pure state for Admin -> Inbox (GET/PATCH /admin/inbox).
  The payload can be partial or from an older build, so junk must never
  crash the tab, reach React as a child, fabricate a type/status label,
  or reach the PATCH route as a path segment. Only a real ObjectId id
  with a known type keeps its actions (canAct); a torn row stays
  readable but inert. Caps mirror the backend schemas (feedback
  message 5000, issue title 200 / description 10000, diagnostics
  userAgent/url/appVersion, rating 1-5, cursor 500).
*/
import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const list = (v) => (Array.isArray(v) ? v : []);

// IDs belong to separate collections. Never update another type's row.
export const inboxKey = (item) =>
  (typeof item?.key === 'string' && item.key ? item.key : `${item?.type}:${item?.id}`);

const TYPES = ['feedback', 'issue', 'abuse'];
const STATUSES = ['open', 'read', 'resolved'];
// PATCH /admin/inbox/:type/:id only accepts ObjectId hex.
const SAFE_ID = /^[a-f0-9]{24}$/i;
// Pages are 30 rows; cap accumulation so Load more cannot grow forever.
const MAX_ITEMS = 1000;

const text = (v, max) => capText(typeof v === 'string' ? v : '', max);
const trimmed = (v, max) => text(typeof v === 'string' ? v.trim() : '', max);

function realDate(v) {
  if (typeof v !== 'string' || v.length > 40) return null;
  return Number.isNaN(new Date(v).getTime()) ? null : v;
}

function count(v) {
  return Number.isInteger(v) && v > 0 ? Math.min(v, 1_000_000_000) : 0;
}

function diagnosticsView(value) {
  // Already-coerced rows carry an entries array; coercion is idempotent.
  const entries = Array.isArray(value)
    ? value.map((entry) => [obj(entry)?.key, obj(entry)?.value])
    : Object.entries(obj(value) ?? {});
  const rows = [];
  for (const [key, entryValue] of entries) {
    if (rows.length >= 10) break;
    const name = trimmed(key, 80);
    if (!name) continue;
    if (typeof entryValue === 'string') rows.push({ key: name, value: text(entryValue, 2000) });
    else if (typeof entryValue === 'number' && Number.isFinite(entryValue)) rows.push({ key: name, value: String(entryValue) });
    else if (typeof entryValue === 'boolean') rows.push({ key: name, value: String(entryValue) });
    // Nested objects/arrays/null are dropped, never "[object Object]".
  }
  return rows.length ? rows : null;
}

function userView(value) {
  const user = obj(value);
  if (!user) return null;
  return {
    id: typeof user.id === 'string' && SAFE_ID.test(user.id) ? user.id : '',
    name: trimmed(user.name, 120),
    email: trimmed(user.email, 254) || null,
    avatarUrl: text(user.avatarUrl, 2048) || null,
  };
}

/** One render-safe inbox row, or null when the type is unknown. */
export function inboxRow(value, fallbackKey = '') {
  const item = obj(value);
  if (!item || !TYPES.includes(item.type)) return null;
  const id = typeof item.id === 'string' && SAFE_ID.test(item.id) ? item.id : '';
  return {
    key: id ? `${item.type}:${id}` : fallbackKey || (typeof item.key === 'string' && item.key ? item.key : `${item.type}:torn`),
    id,
    type: item.type,
    // Legacy tickets without a status count as open (backend rule);
    // a junk status reads as open too, never as a raw label.
    status: STATUSES.includes(item.status) ? item.status : 'open',
    createdAt: realDate(item.createdAt),
    updatedAt: realDate(item.updatedAt),
    user: userView(item.user),
    title: trimmed(item.title, 200) || null,
    message: text(item.message, 10000),
    rating: Number.isInteger(item.rating) && item.rating >= 1 && item.rating <= 5 ? item.rating : null,
    diagnostics: diagnosticsView(item.diagnostics),
    reason: item.reason === 'device_abuse' || item.reason === 'admin' ? item.reason : null,
    accountsOnDevice:
      Number.isInteger(item.accountsOnDevice) && item.accountsOnDevice >= 0
        ? Math.min(item.accountsOnDevice, 1_000_000)
        : null,
    canAct: Boolean(id),
  };
}

function countsView(value) {
  const counts = obj(value);
  if (!counts) return null;
  return { open: count(counts.open), read: count(counts.read), resolved: count(counts.resolved) };
}

export function accessDenied(error) {
  return [401, 403].includes(error?.status) || ['unauthorized', 'forbidden'].includes(error?.code);
}

export function appendPage(state, page) {
  const base = obj(state) ?? { items: [], counts: null };
  const payload = obj(page) ?? {};
  const rows = new Map(list(base.items).map((item) => [inboxKey(item), item]));
  let torn = rows.size;
  for (const value of list(payload.items)) {
    while (rows.has(`torn-${torn}`)) torn += 1;
    const row = inboxRow(value, `torn-${torn}`);
    if (!row) continue;
    // A re-fetched row keeps its first copy (and any local status
    // change); a duplicate type+id is one ticket, one row.
    if (!rows.has(row.key)) rows.set(row.key, row);
    torn += 1;
  }
  const cursor = typeof payload.nextCursor === 'string' ? payload.nextCursor : '';
  return {
    items: [...rows.values()].slice(0, MAX_ITEMS),
    nextCursor: cursor && cursor.length <= 500 ? cursor : null,
    counts: countsView(payload.counts) ?? base.counts ?? null,
    loading: false,
    error: null,
  };
}

// PATCH returns a complete item. Keep the loaded pages and their cursor.
export function applyStatus(state, savedValue) {
  const saved = inboxRow(savedValue);
  if (!saved?.canAct || !obj(state)) return state;
  const items = list(state.items);
  const index = items.findIndex((item) => inboxKey(item) === saved.key);
  if (index === -1) return state;
  const previous = items[index].status;
  const next = [...items];
  next[index] = saved;
  let counts = countsView(state.counts);
  if (counts && previous !== saved.status) {
    counts = {
      ...counts,
      [previous]: Math.max(0, counts[previous] - 1),
      [saved.status]: counts[saved.status] + 1,
    };
  }
  return { ...state, items: next, counts };
}

export function matchesMessage(item, query) {
  const text = query.trim().toLowerCase();
  if (!text) return true;
  return [item.user?.name, item.user?.email, item.title, item.message, item.id]
    .some((value) => value != null && String(value).toLowerCase().includes(text));
}
