/*
  Pure row builders for the hunt list (ChatsContext). GET /chats pages,
  live chat_created/chat_updated events and create/rename answers used
  to land in the shared list raw: a null row or an object title crashed
  the sidebar and command palette (displayChatTitle passes non-strings
  through to React), a path-like id became ROUTES.chat(id) navigation
  to somewhere else, duplicate ids rendered two rows for one hunt, and
  a truthy string running fabricated the live dot. Rows now coerce at
  the edge with the backend toChat caps (title 200, preview 120, real
  dates or null): only a safe-segment id keeps its row — a hunt row is
  a link, so no safe id means no row — duplicates keep the first, and
  only exact true is running. Valid rows keep their exact shape.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,80}$/;
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}/;
const MAX_CHATS = 1000;

const safeId = (v) => (typeof v === 'string' && SAFE_SEGMENT.test(v) ? v : '');
const text = (v, max) => capText(typeof v === 'string' ? v : '', max);

function dateOrNull(value) {
  if (typeof value !== 'string' || !ISO_PREFIX.test(value)) return null;
  return Number.isNaN(new Date(value).getTime()) ? null : capText(value, 40);
}

export function chatRow(value) {
  const chat = obj(value);
  if (!chat) return null;
  const id = safeId(chat.id);
  if (!id) return null;
  const row = {
    id,
    title: text(chat.title, 200),
    preview: text(chat.preview, 120),
    createdAt: dateOrNull(chat.createdAt),
    updatedAt: dateOrNull(chat.updatedAt),
  };
  // Client-side live state only; the API row carries neither field.
  if (chat.status === 'running' || chat.status === 'idle') row.status = chat.status;
  if (chat.running === true) row.running = true;
  else if (chat.running === false) row.running = false;
  return row;
}

export function chatRows(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const rows = [];
  for (const value of list) {
    const row = chatRow(value);
    if (!row || seen.has(row.id)) continue;
    seen.add(row.id);
    rows.push(row);
    if (rows.length >= MAX_CHATS) break;
  }
  return rows;
}

/** Insert or move-to-top one hunt; a junk hunt leaves the list as-is. */
export function upsertChat(list, value) {
  const rows = chatRows(list);
  const row = chatRow(value);
  if (!row) return rows;
  return [row, ...rows.filter((r) => r.id !== row.id)].slice(0, MAX_CHATS);
}

/**
 * A chat_updated payload carries no live status: merge it over the row
 * we have so a rename/touch never clears the running dot, move to top.
 */
export function mergeChatUpdate(list, value) {
  const rows = chatRows(list);
  const row = chatRow(value);
  if (!row) return rows;
  const existing = rows.find((r) => r.id === row.id);
  const merged = existing ? { ...existing, ...row } : row;
  if (existing && row.status === undefined && existing.status !== undefined) merged.status = existing.status;
  if (existing && row.running === undefined && existing.running !== undefined) merged.running = existing.running;
  return [merged, ...rows.filter((r) => r.id !== row.id)].slice(0, MAX_CHATS);
}

export function withChatStatus(list, chatId, running) {
  const id = safeId(chatId);
  const rows = chatRows(list);
  if (!id) return rows;
  const live = running === true;
  return rows.map((r) => (r.id === id ? { ...r, running: live, status: live ? 'running' : 'idle' } : r));
}

export function withoutChat(list, chatId) {
  const id = safeId(chatId);
  const rows = chatRows(list);
  return id ? rows.filter((r) => r.id !== id) : rows;
}

/** Rename answer: only the same hunt's row may replace the cached one. */
export function replaceChat(list, chatId, value) {
  const rows = chatRows(list);
  const row = chatRow(value);
  if (!row || row.id !== safeId(chatId)) return rows;
  return rows.map((r) => (r.id === row.id ? { ...r, ...row, status: r.status, running: r.running } : r))
    .map((r) => {
      const out = { ...r };
      if (out.status === undefined) delete out.status;
      if (out.running === undefined) delete out.running;
      return out;
    });
}
