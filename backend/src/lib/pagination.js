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
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw errors.validation('limit must be a positive integer', { field: 'limit' });
  return Math.min(n, LIMITS.maxPageSize);
}

export function encodeCursor(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function decodeCursor(cursor) {
  if (!cursor) return null;
  try {
    return JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
  } catch {
    throw errors.validation('Invalid cursor', { field: 'cursor' });
  }
}

/**
 * Pages an already sorted array. `keyOf(item)` must be unique and follow the sort,
 * e.g. `${updatedAt}|${id}` for newest-first lists.
 */
export function pageArray(sorted, { cursor, limit, keyOf, compare }) {
  const after = decodeCursor(cursor);
  let start = 0;
  if (after) {
    start = sorted.findIndex((item) => compare(keyOf(item), after) > 0);
    if (start === -1) start = sorted.length;
  }
  const items = sorted.slice(start, start + limit);
  const hasMore = start + limit < sorted.length;
  return { items, nextCursor: hasMore ? encodeCursor(keyOf(items[items.length - 1])) : null };
}

/** Comparator for "newest first" keys of the form `${isoDate}|${id}`. */
export const newestFirst = (a, b) => (a < b ? 1 : a > b ? -1 : 0);
export const oldestFirst = (a, b) => (a > b ? 1 : a < b ? -1 : 0);
