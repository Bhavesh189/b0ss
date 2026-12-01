/**
 * Goals, Feed and Spaces — small per-user collections in storage.
 */
import { errors } from '../lib/errors.js';
import { id } from '../lib/crypto.js';
import { pageArray, newestFirst, parseLimit } from '../lib/pagination.js';
import { userData } from '../storage/userData.js';

// ---- goals ---------------------------------------------------------------

function toGoal(g) {
  return {
    id: g.id,
    title: g.title,
    status: g.status,
    progress: g.progress,
    nextStep: g.nextStep ?? '',
    dueDate: g.dueDate ?? null,
    createdAt: g.createdAt,
  };
}

export async function listGoals(userId) {
  const items = await userData(userId).goals.all();
  items.sort((a, b) => newestFirst(a.createdAt, b.createdAt));
  return { items: items.map(toGoal) };
}

export async function createGoal(userId, { title, nextStep, dueDate }) {
  const now = new Date().toISOString();
  const goal = { id: id('goal'), title, nextStep: nextStep ?? '', dueDate: dueDate ?? null, status: 'on-track', progress: 0, createdAt: now, updatedAt: now };
  await userData(userId).goals.insert(goal);
  return toGoal(goal);
}

export async function updateGoal(userId, goalId, changes) {
  const goal = await userData(userId).goals.patch(goalId, { ...changes, updatedAt: new Date().toISOString() });
  if (!goal) throw errors.notFound('Goal');
  return toGoal(goal);
}

export async function deleteGoal(userId, goalId) {
  if (!(await userData(userId).goals.remove(goalId))) throw errors.notFound('Goal');
}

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
