/*
  Pure page builder for the notifications bell (GET /notifications).
  The payload can be partial or from an older build, and the bell sits
  in the sidebar on every screen — so junk must never crash the shell,
  reach React as a child, reach the router as a path segment, or read
  as a badge count. Only a real, first-seen, safe-segment id keeps its
  mark-read action and only a safe-segment chatId keeps its chat link;
  a row with no real title is not a notice and is dropped. `read`
  counts only as the exact boolean the backend sends, so junk never
  hides an unread notice.
*/

import { capText } from '../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const list = (v) => (Array.isArray(v) ? v : []);

// Runaway-payload brake, not a page size: the bell asks for 20.
const MAX_NOTIFICATIONS = 100;
// Backend ids are prefixed URL-safe tokens (ntf_…, chat_…).
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
// Type lands in a class name; only a plain lowercase token may pass.
const SAFE_TYPE = /^[a-z][a-z0-9_]{0,40}$/;
const FAILED_TYPES = new Set(['hunt_failed', 'report_failed']);
const MAX_UNREAD = 100_000;

const safeId = (v) => (typeof v === 'string' && SAFE_ID.test(v) ? v : '');

function realDate(v) {
  if (typeof v !== 'string' || v.length > 40) return null;
  return Number.isNaN(new Date(v).getTime()) ? null : v;
}

export function notificationPage(data) {
  const page = obj(data) ?? {};
  const seen = new Set();
  const items = [];
  for (const [index, value] of list(page.items).slice(0, MAX_NOTIFICATIONS).entries()) {
    const item = obj(value);
    if (!item) continue;
    const title = capText(typeof item.title === 'string' ? item.title.trim() : '', 300);
    if (!title) continue;
    const id = safeId(item.id);
    // A duplicate id would render two rows marking one notice read.
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    const type = typeof item.type === 'string' && SAFE_TYPE.test(item.type) ? item.type : 'info';
    items.push({
      key: id ? `${id}#${index}` : `row-${index}`,
      id,
      type,
      failed: FAILED_TYPES.has(type),
      title,
      chatId: safeId(item.chatId) || null,
      read: item.read === true,
      createdAt: realDate(item.createdAt),
    });
  }
  const visibleUnread = items.filter((row) => !row.read).length;
  const raw = page.unreadCount;
  const serverCount = typeof raw === 'number' && Number.isFinite(raw) && raw > 0
    ? Math.min(Math.floor(raw), MAX_UNREAD)
    : 0;
  // The server total can exceed the visible page, but a junk or stale
  // count must never hide unread rows that are on screen.
  return { items, unreadCount: Math.max(serverCount, visibleUnread) };
}

/*
  Fold a mark-read back into the loaded page. The badge only drains by
  rows that actually transition unread -> read: unknown, duplicate or
  already-read ids (a double tap, a stale row) must not eat the count
  of notices on later pages. Works on the coerced page but never
  trusts it, so junk state yields a renderable page instead of
  throwing inside setPage after the server already saved.
*/
export function withNotificationsRead(page, ids) {
  const current = notificationPage(page);
  if (ids === 'all') {
    return { items: current.items.map((row) => ({ ...row, read: true })), unreadCount: 0 };
  }
  if (!Array.isArray(ids)) return current;
  const wanted = new Set(ids.map(safeId).filter(Boolean));
  if (wanted.size === 0) return current;
  let transitioned = 0;
  const items = current.items.map((row) => {
    if (row.id && !row.read && wanted.has(row.id)) {
      transitioned += 1;
      return { ...row, read: true };
    }
    return row;
  });
  return { items, unreadCount: Math.max(0, current.unreadCount - transitioned) };
}
