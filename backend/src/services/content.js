/**
 * Goals, Feed and Spaces — small per-user collections in storage.
 */
import { errors } from '../lib/errors.js';
import { id } from '../lib/crypto.js';
import { pageArray, newestFirst, parseLimit } from '../lib/pagination.js';
import { userData } from '../storage/userData.js';

// ---- goals ---------------------------------------------------------------
// Goals moved to services/goals.js (agent-created goals with their own runs).
export { listGoals, createGoal, updateGoal, deleteGoal, completeGoal } from './goals.js';

// ---- feed ----------------------------------------------------------------

function toPost(p) {
  return { id: p.id, tag: p.tag, title: p.title, body: p.body, readMinutes: p.readMinutes, publishedAt: p.publishedAt };
}

export async function listFeed(userId, { cursor, limit }) {
  const items = await userData(userId).feed.all();
  const key = (p) => `${p.publishedAt}|${p.id}`;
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
  return { id: s.id, name: s.name, description: s.description, accent: s.accent, url: s.url ?? null, createdAt: s.createdAt };
}

export async function listSpaces(userId) {
  const items = await userData(userId).spaces.all();
  items.sort((a, b) => newestFirst(a.createdAt, b.createdAt));
  return { items: items.map(toSpace) };
}

export async function createSpace(userId, { name, description }) {
  const existing = await userData(userId).spaces.all();
  const space = { id: id('space'), name, description: description ?? '', accent: ACCENTS[existing.length % ACCENTS.length], url: null, createdAt: new Date().toISOString() };
  await userData(userId).spaces.insert(space);
  return toSpace(space);
}
