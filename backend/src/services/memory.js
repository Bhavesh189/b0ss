/**
 * Long-term memory and per-user tasks.
 *
 * Memory is how B0SS becomes personal: durable facts, preferences, decisions
 * and project state, each with a source (the hunt/message it came from), a
 * timestamp and a confidence. The agent retrieves relevant memories before
 * every reply and checks them before acting, so it never contradicts or
 * redoes earlier work.
 *
 * Embeddings: the provider's embedding model when configured, otherwise a
 * deterministic local hash embedder (bag-of-words over 256 buckets) with
 * cosine similarity. The local one is good enough for short factual memories
 * and keeps memory working with no provider at all.
 */
import { id } from '../lib/crypto.js';
import { errors } from '../lib/errors.js';
import { pageArray, newestFirst, parseLimit } from '../lib/pagination.js';
import { userData } from '../storage/userData.js';
import { chatCompletions, pickModel, llmConfigured } from './llm.js';
import { currentMeter } from './metering.js';
import { logger } from '../lib/logger.js';

export const EMBED_DIM = 256;

// ---- local hash embedding -------------------------------------------------

export function embedLocal(text) {
  const vec = new Array(EMBED_DIM).fill(0);
  for (const word of String(text).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2)) {
    let h = 2166136261;
    for (const ch of word) {
      h ^= ch.charCodeAt(0);
      h = Math.imul(h, 16777619);
    }
    vec[Math.abs(h) % EMBED_DIM] += 1;
  }
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
  return vec.map((v) => v / norm);
}

function cosine(a, b) {
  if (!a?.length || !b?.length || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i] * b[i];
  return dot; // vectors are normalised
}

// ---- public shapes ----------------------------------------------------------

export function toMemory(m) {
  return { id: m.id, content: m.content, source: m.source ?? null, createdAt: m.createdAt, updatedAt: m.updatedAt };
}

export async function listMemories(userId, { q, cursor, limit }) {
  let items = (await userData(userId).memories.all()).filter((m) => !m.superseded);
  if (q) {
    const needle = String(q).toLowerCase();
    items = items.filter((m) => m.content.toLowerCase().includes(needle));
  }
  items.sort((a, b) => newestFirst(`${a.updatedAt}|${a.id}`, `${b.updatedAt}|${b.id}`));
  const page = pageArray(items, { cursor, limit: parseLimit(limit), keyOf: (m) => `${m.updatedAt}|${m.id}`, compare: newestFirst });
  return { items: page.items.map(toMemory), nextCursor: page.nextCursor };
}

export async function updateMemory(userId, memoryId, content) {
  const updated = await userData(userId).memories.patch(memoryId, { content, embedding: embedLocal(content), updatedAt: new Date().toISOString() });
  if (!updated) throw errors.notFound('Memory');
  return toMemory(updated);
}

export async function deleteMemory(userId, memoryId) {
  if (!(await userData(userId).memories.remove(memoryId))) throw errors.notFound('Memory');
}

// ---- retrieval ------------------------------------------------------------

export async function searchMemories(userId, query, limit = 8) {
  const items = (await userData(userId).memories.all()).filter((m) => !m.superseded);
  if (!items.length) return [];
  const qVec = embedLocal(query);
  const terms = String(query).toLowerCase().split(/\s+/).filter((t) => t.length > 2);
  const scored = items.map((m) => {
    const sim = cosine(qVec, m.embedding ?? embedLocal(m.content));
    const words = m.content.toLowerCase().split(/[^a-z0-9]+/);
    // Exact match, or a shared 5-letter prefix ("report" ~ "reports", "prefer" ~ "prefers").
    const keyword =
      terms.reduce((s, t) => {
        if (m.content.toLowerCase().includes(t)) return s + 1;
        if (t.length >= 5 && words.some((w) => w.length >= 5 && (w.startsWith(t.slice(0, 5)) || t.startsWith(w.slice(0, 5))))) return s + 0.7;
        return s;
      }, 0) / Math.max(terms.length, 1);
    return { memory: m, score: sim * 0.7 + keyword * 0.3 };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.filter((s) => s.score > 0.08).slice(0, limit).map((s) => s.memory);
}

// ---- extraction (after a hunt turn, cheap model) ---------------------------

const EXTRACT_SYSTEM = `Extract durable facts about the user from this conversation that are worth remembering long-term: preferences, decisions, project state, constraints, names, tools they use. Ignore one-off questions and anything already stated as a fact below. Reply with a JSON array of short factual sentences (max 12 words each), or [] if there is nothing durable. No other text.`;

/** Pulls new facts out of a turn and stores them (superseding near-duplicates). */
export async function extractMemories(userId, chatId, messages) {
  if (!llmConfigured()) return [];
  const existing = (await userData(userId).memories.all()).filter((m) => !m.superseded);
  const transcript = messages.slice(-12).map((m) => `${m.role}: ${m.content}`).join('\n').slice(0, 6000);
  let facts = [];
  try {
    const res = await chatCompletions({
      model: pickModel('fast'),
      messages: [
        { role: 'system', content: EXTRACT_SYSTEM },
        { role: 'user', content: `Existing memories:\n${existing.map((m) => `- ${m.content}`).join('\n') || '(none)'}\n\nConversation:\n${transcript}` },
      ],
      temperature: 0,
      useCache: true,
      // Billed to the same user/hunt as the turn it follows, labelled "memory"
      // so the admin usage view shows what the after-hunt call costs.
      meter: { ...(currentMeter() ?? {}), userId: currentMeter()?.userId ?? String(userId), chatId: currentMeter()?.chatId ?? chatId ?? null, kind: 'memory' },
    });
    const parsed = JSON.parse(res.content.replace(/```json|```/g, '').trim());
    if (Array.isArray(parsed)) facts = parsed.filter((f) => typeof f === 'string' && f.trim().length > 3).slice(0, 6);
  } catch (err) {
    logger.debug({ err: err.message }, 'memory extraction skipped');
    return [];
  }
  const now = new Date().toISOString();
  const added = [];
  for (const fact of facts) {
    const vec = embedLocal(fact);
    // Supersede rather than duplicate: a near-identical memory is updated in place.
    const near = existing.find((m) => cosine(vec, m.embedding ?? embedLocal(m.content)) > 0.85);
    if (near) {
      await userData(userId).memories.patch(near.id, { content: fact, embedding: vec, updatedAt: now, confidence: Math.min(1, (near.confidence ?? 0.5) + 0.1) });
      continue;
    }
    const item = { id: id('mem'), content: fact, source: chatId, confidence: 0.6, embedding: vec, createdAt: now, updatedAt: now };
    await userData(userId).memories.insert(item);
    existing.push(item);
    added.push(toMemory(item));
  }
  return added;
}

/** Short system-prompt block of the memories relevant to `query`. */
export async function memoryContextBlock(userId, query) {
  const hits = await searchMemories(userId, query, 6);
  if (!hits.length) return '';
  return `Things you remember about this user (from earlier conversations; trust them over guesses):\n${hits.map((m) => `- ${m.content}`).join('\n')}`;
}

// ---- hunt lessons: what worked, per target type (self-tooling) -------------
// An evidence-verified finding teaches the next hunt (legacy self-attestation
// teaches nothing — see verification.js); a failed technique is recorded
// too, so the agent does not repeat a dead end on the same kind of target.
// Lessons are per user, keyed by target type, and consulted in the system
// prompt before a hunt starts. Spend caps and the cost meter are untouched.

/** 'api' for API assets/hosts, else 'web-app' (mobile/app targets later). */
export function targetTypeFor({ assetType = null, host = null } = {}) {
  if (String(assetType ?? '').toLowerCase() === 'api') return 'api';
  const h = String(host ?? '').toLowerCase();
  if (h.startsWith('api.') || h.includes('.api.') || h.endsWith('/api') || h.includes('/api/')) return 'api';
  return 'web-app';
}

export async function recordHuntLesson(userId, { targetType = 'web-app', technique, outcome = 'worked', target = null, detail = '', chatId = null } = {}) {
  if (!technique || !String(technique).trim()) return null;
  const cleanOutcome = ['worked', 'failed', 'partial'].includes(outcome) ? outcome : 'partial';
  const now = new Date().toISOString();
  const lesson = {
    id: id('les'),
    targetType: String(targetType).slice(0, 40),
    technique: String(technique).slice(0, 300),
    outcome: cleanOutcome,
    target: target ? String(target).slice(0, 200) : null,
    detail: String(detail).slice(0, 500),
    source: chatId,
    createdAt: now,
  };
  await userData(userId).huntLessons.insert(lesson);
  return lesson;
}

/** Newest lessons for a target type (worked first, then the rest). */
export async function lessonsForTarget(userId, targetType, limit = 6) {
  const items = await userData(userId).huntLessons.all();
  const mine = items.filter((l) => l.targetType === String(targetType));
  mine.sort((a, b) => {
    const rank = { worked: 0, partial: 1, failed: 2 };
    return rank[a.outcome] - rank[b.outcome] || String(b.createdAt).localeCompare(String(a.createdAt));
  });
  return mine.slice(0, limit);
}

/** Prompt block for a hunt's scope: what worked before on these target types. */
export async function huntLessonsBlock(userId, scope) {
  const types = [...new Set((scope?.assets ?? []).map((a) => targetTypeFor({ assetType: a.assetType, host: a.identifier })))];
  const lines = [];
  for (const type of types) {
    const lessons = await lessonsForTarget(userId, type, 4).catch(() => []);
    if (!lessons.length) continue;
    lines.push(`What worked before on ${type} targets (try these first; do not repeat the failures):`);
    for (const l of lessons) lines.push(`- [${l.outcome}] ${l.technique}${l.detail ? ` — ${l.detail}` : ''}`);
  }
  return lines.length ? lines.join('\n') : '';
}

// ---- tasks ------------------------------------------------------------------

export function toTask(t) {
  return { id: t.id, title: t.title, status: t.status, chatId: t.chatId ?? null, createdAt: t.createdAt, updatedAt: t.updatedAt };
}

export async function listTasks(userId, { status } = {}) {
  let items = await userData(userId).tasks.all();
  if (status) items = items.filter((t) => t.status === status);
  items.sort((a, b) => newestFirst(a.createdAt, b.createdAt));
  return items.map(toTask);
}

export async function createTask(userId, { title, chatId = null }) {
  const now = new Date().toISOString();
  const task = { id: id('task'), title, status: 'open', chatId, createdAt: now, updatedAt: now };
  await userData(userId).tasks.insert(task);
  return toTask(task);
}

export async function updateTask(userId, taskId, changes) {
  const allowed = {};
  if (changes.status && ['open', 'in_progress', 'done', 'blocked'].includes(changes.status)) allowed.status = changes.status;
  if (typeof changes.title === 'string') allowed.title = changes.title.slice(0, 200);
  const updated = await userData(userId).tasks.patch(taskId, { ...allowed, updatedAt: new Date().toISOString() });
  if (!updated) throw errors.notFound('Task');
  return toTask(updated);
}

// ---- the name the user wants to be called (no AI) ---------------------------
// Bhavesh 2026-12-03: "mene bola Infinity bolio muje" and B0SS still said it
// didn't know his name. A name the user TYPES is caught here locally and saved
// as a memory; the agent then always gets it in its prompt. Calls never set it
// (one shaky transcript must not rename anyone).

const NAME_TOKEN = "([A-Za-z][A-Za-z'-]{1,30}|[\\u0900-\\u097F]{2,30})";
const NAME_PATTERNS = [
  new RegExp(`\\b(?:my name is|my name's|call me|you can call me|i am called|i'm called)\\s+${NAME_TOKEN}`, 'i'),
  new RegExp(`\\bmera naam\\s+${NAME_TOKEN}(?:\\s+(?:hai|h)\\b|\\s*$)`, 'i'),
  new RegExp(`\\bnaam\\s+${NAME_TOKEN}\\s+(?:hai|h)\\s+mera\\b`, 'i'),
  new RegExp(`\\bmu(?:jhe|je|jhko|jko|ze)\\s+${NAME_TOKEN}\\s+(?:bol|bolo|bolna|bolio|boliyo|bulao|bulana|kaho|kehna|kah)\\b`, 'i'),
  new RegExp(`\\b${NAME_TOKEN}\\s+(?:bol|bolo|bolna|bolio|boliyo|bulao|bulana|kaho|kehna)\\s+mu(?:jhe|je|jhko|jko|ze)\\b`, 'i'),
  new RegExp(`मेरा नाम\\s+${NAME_TOKEN}`),
  new RegExp(`मुझे\\s+${NAME_TOKEN}\\s+(?:बोलो|बुलाओ|कहो)`),
];
const NOT_A_NAME = new Set(
  'is the a an not what maybe later back now again when if so here there kya kaun koi kuch mera meri tera aap tum main me hai hain nahi bhi to ye yeh wo woh this that it your my bhai yaar boss b0ss please pls है क्या'.split(' '),
);

/** "Infinity" from "mene bola Infinity bolio muje", or null. */
export function nameFromMessage(text) {
  const s = String(text ?? '').slice(0, 400);
  for (const re of NAME_PATTERNS) {
    const m = s.match(re);
    const name = m?.[1]?.replace(/['-]+$/, '');
    if (name && !NOT_A_NAME.has(name.toLowerCase())) return name.charAt(0).toUpperCase() + name.slice(1);
  }
  return null;
}

const CALLED_RE = /^User wants to be called (.+)\.$/;

/** The name the user asked B0SS to use (newest), or null. */
export async function preferredName(userId) {
  const items = (await userData(userId).memories.all()).filter((m) => !m.superseded && CALLED_RE.test(m.content));
  items.sort((a, b) => String(b.updatedAt ?? b.createdAt).localeCompare(String(a.updatedAt ?? a.createdAt)));
  return items[0]?.content.match(CALLED_RE)?.[1] ?? null;
}

/** Saves (or replaces) "User wants to be called X." */
export async function rememberPreferredName(userId, name, chatId = null) {
  const clean = String(name ?? '').replace(/[\r\n."]/g, ' ').trim().slice(0, 40);
  if (!clean) return null;
  const content = `User wants to be called ${clean}.`;
  const now = new Date().toISOString();
  const all = (await userData(userId).memories.all()).filter((m) => !m.superseded && CALLED_RE.test(m.content));
  if (all.length) {
    await userData(userId).memories.patch(all[0].id, { content, embedding: embedLocal(content), updatedAt: now, confidence: 1 });
    for (const old of all.slice(1)) await userData(userId).memories.patch(old.id, { superseded: true, updatedAt: now });
    return content;
  }
  await userData(userId).memories.insert({ id: id('mem'), content, source: chatId, confidence: 1, embedding: embedLocal(content), createdAt: now, updatedAt: now });
  return content;
}

/** Saves one fact the agent was told to remember (the remember tool). */
export async function rememberFact(userId, fact, chatId = null) {
  const content = String(fact ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 300);
  if (content.length < 3) return null;
  const now = new Date().toISOString();
  const vec = embedLocal(content);
  const existing = (await userData(userId).memories.all()).filter((m) => !m.superseded);
  const near = existing.find((m) => cosine(vec, m.embedding ?? embedLocal(m.content)) > 0.85);
  if (near) {
    await userData(userId).memories.patch(near.id, { content, embedding: vec, updatedAt: now, confidence: 1 });
    return toMemory({ ...near, content });
  }
  const item = { id: id('mem'), content, source: chatId, confidence: 0.9, embedding: vec, createdAt: now, updatedAt: now };
  await userData(userId).memories.insert(item);
  return toMemory(item);
}
