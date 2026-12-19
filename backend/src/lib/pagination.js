/**
 * Cursor pagination helpers.
 *
 * Cursors are opaque to the client. We encode an offset-free position
 * (a sort key + id) in base64url so pages stay stable while new items arrive.
 */
import { LIMITS } from '../config/limits.js';
import { errors } from './errors.js';

export function parseLimit(raw, fallback = LIMITS.defaultPageSize) {
  if (raw === undefined || raw === '') return fallback;
  // Query values arrive as strings; Number() alone would also accept
  // '0x10', '1e2', true and ['5'] — none of which is a page size a
  // client meant to send. Only a plain decimal integer counts.
  const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (!/^\d+$/.test(text)) throw errors.validation('limit must be a positive integer', { field: 'limit' });
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < 1) throw errors.validation('limit must be a positive integer', { field: 'limit' });
  return Math.min(n, LIMITS.maxPageSize);
}

/**
 * Strict limit for non-paged capped lists (hunt log, authz/logic views)
 * whose cap differs from the page-size cap. Same plain-decimal rule as
 * parseLimit: '1e2', '2.5', '-5' and ' 5 ' are validation errors, never
 * silently coerced counts. Values above `max` clamp to `max`.
 */
export function parseBoundedLimit(raw, { fallback, max } = {}) {
  if (raw === undefined || raw === '') return fallback;
  const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw : '';
  if (!/^\d+$/.test(text)) throw errors.validation('limit must be a positive integer', { field: 'limit' });
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < 1) throw errors.validation('limit must be a positive integer', { field: 'limit' });
  return Math.min(n, max);
}

export function encodeCursor(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

const MAX_CURSOR_CHARS = 1024;

export function decodeCursor(cursor) {
  if (!cursor) return null;
  // A real cursor is a short sort key / position object. Anything huge
  // or non-string is tampered input, not a page position — reject it
  // instead of decoding megabytes or coercing objects into comparisons
  // that silently return the first page (or an empty one).
  if (typeof cursor !== 'string' || cursor.length > MAX_CURSOR_CHARS) {
    throw errors.validation('Invalid cursor', { field: 'cursor' });
  }
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw errors.validation('Invalid cursor', { field: 'cursor' });
  }
}

/** Cursor that must decode to a non-negative integer position (or null). */
export function decodeIndexCursor(cursor) {
  const value = decodeCursor(cursor);
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw errors.validation('Invalid cursor', { field: 'cursor' });
  return value;
}

/**
 * Pages an already sorted array. `keyOf(item)` must be unique and follow the sort,
 * e.g. `${updatedAt}|${id}` for newest-first lists.
 */
export function pageArray(sorted, { cursor, limit, keyOf, compare }) {
  const after = decodeCursor(cursor);
  if (after !== null && (typeof after !== 'string' || !after)) {
    throw errors.validation('Invalid cursor', { field: 'cursor' });
  }
  if (!Number.isSafeInteger(limit) || limit < 1) throw errors.validation('limit must be a positive integer', { field: 'limit' });
  let start = 0;
  if (after) {
    start = sorted.findIndex((item) => compare(keyOf(item), after) > 0);
    if (start === -1) start = sorted.length;
  }
  const items = sorted.slice(start, start + limit);
  const hasMore = start + limit < sorted.length;
  return { items, nextCursor: hasMore ? encodeCursor(keyOf(items[items.length - 1])) : null };
}

/**
 * A stored timestamp only counts when it is a real ISO date string.
 * Junk (object, number, "zzzz") stringified into a sort key sorts ahead
 * of every real date ("[object Object]|id" > "2026-…|id") and pins the
 * row on top forever; as the epoch sentinel it pages last instead
 * (an empty date would not: "|id" also sorts ahead of "2026-…|id").
 */
export function isoOrNull(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}([T ].*)?$/.test(value)) return null;
  return Number.isNaN(Date.parse(value)) ? null : value;
}

/** Sort/cursor key `${isoDate}|${id}`; junk dates use the epoch sentinel. */
export function cursorDateKey(value, id) {
  return `${isoOrNull(value) ?? '0000-01-01T00:00:00.000Z'}|${id}`;
}

/** Comparator for "newest first" keys of the form `${isoDate}|${id}`. */
export const newestFirst = (a, b) => (a < b ? 1 : a > b ? -1 : 0);
export const oldestFirst = (a, b) => (a > b ? 1 : a < b ? -1 : 0);
