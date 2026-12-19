/*
  Pure page builder for Admin -> Payments (GET /admin/payments).
  This is the money screen: Approve credits real tokens. The payload
  can be partial or from an older build, so junk must never crash the
  tab, reach React as a child, reach the approve/reject route as a
  path segment, or read as a status the admin can act on. Only a
  first-seen safe-segment id on an exact pending_review row keeps its
  Approve/Reject actions; a duplicate id is one payment, one row.
  Counts are bounded real numbers or null (hidden), never a junk
  value posing as the pending badge.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const list = (v) => (Array.isArray(v) ? v : []);

// Runaway-payload brake, not a page size: the tab asks for 30.
const MAX_PAYMENTS = 200;
// Backend ids are ObjectId hex; keep the same safe-segment rule as the
// other row modules so a path-like id can never reach a route.
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
// Payment IDs (PAY-…) and UTRs (digits) are plain tokens.
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// Cursors are base64url (backend lib/pagination, max 1024 chars).
const SAFE_CURSOR = /^[A-Za-z0-9_-]{1,1024}$/;
const MAX_COUNT = 1_000_000;

const STATUS_LABEL = Object.assign(Object.create(null), {
  pending_review: 'Pending',
  succeeded: 'Approved',
  rejected: 'Rejected',
});

const safeId = (v) => (typeof v === 'string' && SAFE_ID.test(v) ? v : '');
const text = (v, max) => capText(typeof v === 'string' ? v.trim() : '', max);
const ref = (v) => (typeof v === 'string' && SAFE_REF.test(v.trim()) ? v.trim() : '');

function realDate(v) {
  if (typeof v !== 'string' || v.length > 40) return null;
  return Number.isNaN(new Date(v).getTime()) ? null : v;
}

function money(v) {
  const m = obj(v);
  if (!m || typeof m.amount !== 'number' || !Number.isFinite(m.amount) || m.amount < 0) return null;
  const currency = typeof m.currency === 'string' ? m.currency.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(currency)) return null;
  return { amount: Math.trunc(m.amount), currency };
}

function count(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0
    ? Math.min(Math.floor(v), MAX_COUNT)
    : null;
}

function userRow(v) {
  const u = obj(v);
  if (!u) return null;
  return {
    id: safeId(u.id),
    name: text(u.name, 120),
    email: text(u.email, 254),
    // Avatar re-checks with safeAvatarUrl; here only the shape is kept.
    avatarUrl: typeof u.avatarUrl === 'string' && u.avatarUrl.length <= 2048 ? u.avatarUrl : null,
  };
}

function paymentRow(value, index, seen) {
  const item = obj(value);
  if (!item) return null;
  const id = safeId(item.id);
  // A duplicate id would render two rows deciding one payment.
  if (id && seen.has(id)) return null;
  if (id) seen.add(id);
  const status = typeof item.status === 'string' && STATUS_LABEL[item.status] ? item.status : 'unknown';
  return {
    key: id ? `${id}#${index}` : `row-${index}`,
    id,
    status,
    label: STATUS_LABEL[status] ?? 'Unknown',
    // Approve credits tokens: exact pending status AND a usable id.
    canDecide: status === 'pending_review' && Boolean(id),
    paymentId: ref(item.paymentId) || ref(item.orderRef),
    utr: ref(item.utr),
    amount: money(item.amount),
    tokens: typeof item.tokens === 'number' && Number.isFinite(item.tokens) && item.tokens > 0
      ? Math.floor(item.tokens)
      : 0,
    packName: text(item.packName, 80),
    submittedAt: realDate(item.submittedAt),
    reviewedBy: text(item.reviewedBy, 120),
    reviewedAt: realDate(item.reviewedAt),
    user: userRow(item.user),
  };
}

export function paymentPage(data) {
  const page = obj(data) ?? {};
  const seen = new Set();
  const items = [];
  for (const [index, value] of list(page.items).slice(0, MAX_PAYMENTS).entries()) {
    const row = paymentRow(value, index, seen);
    if (row) items.push(row);
  }
  const counts = obj(page.counts);
  return {
    items,
    nextCursor: typeof page.nextCursor === 'string' && SAFE_CURSOR.test(page.nextCursor) ? page.nextCursor : null,
    counts: counts
      ? { pending: count(counts.pending), approved: count(counts.approved), rejected: count(counts.rejected) }
      : null,
  };
}

/*
  Fold a "Load more" page into the rows already on screen. Pages can
  overlap when a new payment lands between loads, so ids already
  shown are dropped instead of rendering a second decidable row.
  Never trusts the cached rows either: junk state yields just the
  new page instead of throwing inside setState.
*/
export function appendPaymentPage(currentItems, data) {
  const page = paymentPage(data);
  const seen = new Set();
  const kept = [];
  for (const value of list(currentItems).slice(0, MAX_PAYMENTS)) {
    const row = obj(value);
    if (!row || typeof row.key !== 'string' || typeof row.status !== 'string') continue;
    const id = safeId(row.id);
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    kept.push(row);
  }
  const fresh = page.items.filter((row) => !row.id || !seen.has(row.id));
  return { items: [...kept, ...fresh], nextCursor: page.nextCursor, counts: page.counts };
}
