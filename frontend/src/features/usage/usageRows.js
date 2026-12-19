/*
  Pure view builders for token usage (Usage page + Settings → Usage).
  The payload can be partial or from an older build: a null `free`,
  non-array daily/hunts, a null day/hunt row, an object hunt title or
  a NaN/250 percent must render as zeros / an empty list, never crash
  the screen, print NaN%, or build a /chat route from a junk id.
  Only real finite numbers count; `unlimited` only when really true.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const list = (v) => (Array.isArray(v) ? v : []);
const text = (v, max = 200) => capText(typeof v === 'string' ? v : '', max);

const MAX_DAYS = 92;
const MAX_HUNTS = 100;
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,80}$/;
const DAY_PREFIX = /^\d{4}-\d{2}-\d{2}$/;
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}/;

function countOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function moneyOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function percentOrZero(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

// A chart day only counts with a real calendar date; junk rows drop
// out instead of labelling the axis with garbage.
function dayOrNull(value) {
  if (typeof value !== 'string' || !DAY_PREFIX.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) return null;
  return value;
}

function dateOrNull(value) {
  if (typeof value !== 'string' || !ISO_PREFIX.test(value)) return null;
  return Number.isNaN(new Date(value).getTime()) ? null : capText(value, 40);
}

export function dailyRows(data) {
  const seen = new Set();
  const rows = [];
  for (const value of list(data)) {
    if (rows.length >= MAX_DAYS) break;
    const day = obj(value);
    const date = day ? dayOrNull(day.date) : null;
    if (!date) continue;
    let key = date;
    while (seen.has(key)) key = `${key}-x`;
    seen.add(key);
    rows.push({ key, date, tokens: countOrZero(day.tokens), costUsd: moneyOrZero(day.costUsd) });
  }
  return rows;
}

export function huntRows(data) {
  const rows = list(data).slice(0, MAX_HUNTS);
  // Reserve every usable raw id up front so a synthetic key can never
  // shadow a later real one.
  const reserved = new Set();
  for (const value of rows) {
    const id = obj(value)?.chatId;
    if (typeof id === 'string' && SAFE_SEGMENT.test(id)) reserved.add(id);
  }
  const seen = new Set();
  return rows.map((value, index) => {
    const hunt = obj(value) || {};
    const rawId = typeof hunt.chatId === 'string' && SAFE_SEGMENT.test(hunt.chatId) ? hunt.chatId : '';
    // Only the first row with a real id links to that chat; a duplicate
    // or junk id renders as plain text, never a broken/wrong route.
    const chatId = rawId && !seen.has(rawId) ? rawId : '';
    let key = chatId || `row-${index}`;
    while (seen.has(key) || (!chatId && reserved.has(key))) key = `${key}-x`;
    seen.add(key);
    return {
      key,
      chatId,
      title: text(hunt.title),
      lastAt: dateOrNull(hunt.lastAt),
      tokens: countOrZero(hunt.tokens),
      costUsd: moneyOrZero(hunt.costUsd),
    };
  }).filter((row, index) => obj(rows[index]) !== null);
}

export function usageView(tokens) {
  const raw = obj(tokens);
  if (!raw) return null;
  const free = obj(raw.free) || {};
  const lifetime = obj(obj(raw.caps)?.lifetime);
  const cap = lifetime ? countOrZero(lifetime.cap) : 0;
  return {
    percentUsed: percentOrZero(raw.percentUsed),
    usedThisMonth: countOrZero(raw.usedThisMonth),
    available: countOrZero(raw.available),
    balance: countOrZero(raw.balance),
    costThisMonth: moneyOrZero(raw.costThisMonth),
    unlimited: raw.unlimited === true,
    free: { remaining: countOrZero(free.remaining), monthly: countOrZero(free.monthly) },
    capsLifetime: cap > 0 ? { used: countOrZero(lifetime.used), cap } : null,
    daily: dailyRows(raw.daily),
    hunts: huntRows(raw.hunts),
  };
}

// One settings meter: junk used reads 0, a junk/zero limit reads as
// unlimited (no bar), percent always inside 0-100 for aria + width.
export function meterView(used, limit) {
  const usedCount = countOrZero(used);
  const limitCount = countOrZero(limit);
  return {
    used: usedCount,
    limit: limitCount > 0 ? limitCount : null,
    percent: limitCount > 0 ? Math.min(100, Math.round((usedCount / limitCount) * 100)) : 0,
  };
}

export function usagePanelView(data) {
  const raw = obj(data);
  if (!raw) return null;
  const hunts = obj(raw.hunts) || {};
  const messages = obj(raw.messages) || {};
  const storage = obj(raw.storage) || {};
  return {
    tokens: usageView(raw.tokens),
    hunts: meterView(hunts.used, hunts.limit),
    messages: meterView(messages.used, messages.limit),
    storage: meterView(storage.usedBytes, storage.limitBytes),
  };
}
