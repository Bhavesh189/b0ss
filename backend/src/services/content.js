/**
 * Goals, Feed and Spaces — small per-user collections in storage.
 */
import { errors } from '../lib/errors.js';
import { id } from '../lib/crypto.js';
import { pageArray, newestFirst, parseLimit, isoOrNull, cursorDateKey } from '../lib/pagination.js';
import { userData } from '../storage/userData.js';

// ---- goals ---------------------------------------------------------------
// Goals moved to services/goals.js (agent-created goals with their own runs).
export { listGoals, createGoal, updateGoal, deleteGoal, completeGoal } from './goals.js';

// ---- feed ----------------------------------------------------------------

const strCap = (v, cap) => (typeof v === 'string' ? v.slice(0, cap) : '');

function toPost(p) {
  return {
    id: p.id,
    tag: strCap(p.tag, 80) || 'For your hunts',
    title: strCap(p.title, 200),
    body: strCap(p.body, 50000),
    readMinutes: Number.isFinite(p.readMinutes) ? Math.max(1, Math.floor(p.readMinutes)) : 1,
    publishedAt: isoOrNull(p.publishedAt),
  };
}

export async function listFeed(userId, { cursor, limit }) {
  const items = await userData(userId).feed.all();
  const key = (p) => cursorDateKey(p.publishedAt, p.id); // junk date pages last, never pins
  items.sort((a, b) => newestFirst(key(a), key(b)));
  const page = pageArray(items, { cursor, limit: parseLimit(limit), keyOf: key, compare: newestFirst });
  return { items: page.items.map(toPost), nextCursor: page.nextCursor };
}

/** Written by the agent (feed_post tool / scheduled digests), never seeded. */
export async function addFeedPost(userId, { tag, title, body }) {
  const words = String(body).split(/\s+/).filter(Boolean).length;
  const post = { id: id('post'), tag: tag || 'For your hunts', title, body, readMinutes: Math.max(1, Math.round(words / 200)), publishedAt: new Date().toISOString() };
  await userData(userId).feed.insert(post);
  return toPost(post);
}

// ---- spaces --------------------------------------------------------------

const ACCENTS = ['#ff7a59', '#4f8cff', '#22c55e', '#a855f7', '#f59e0b', '#ec4899', '#14b8a6'];

function toSpace(s) {
  return {
    id: s.id,
    name: strCap(s.name, 80),
    description: strCap(s.description, 500),
    accent: ACCENTS.includes(s.accent) ? s.accent : ACCENTS[0],
    url: typeof s.url === 'string' ? s.url.slice(0, 2000) : null,
    createdAt: isoOrNull(s.createdAt),
  };
}

export async function listSpaces(userId) {
  const items = (await userData(userId).spaces.all()).map(toSpace);
  // Junk createdAt sorts last (epoch sentinel), never pins on top.
  items.sort((a, b) => newestFirst(cursorDateKey(a.createdAt, a.id), cursorDateKey(b.createdAt, b.id)));
  return { items };
}

export async function createSpace(userId, { name, description }) {
  const existing = await userData(userId).spaces.all();
  const space = { id: id('space'), name, description: description ?? '', accent: ACCENTS[existing.length % ACCENTS.length], url: null, createdAt: new Date().toISOString() };
  await userData(userId).spaces.insert(space);
  return toSpace(space);
}
