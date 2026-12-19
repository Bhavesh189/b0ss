/*
  Pure view builder for Admin -> Usage (GET /admin/usage). The payload
  can be partial or from an older build, so junk must never crash the
  tab, reach React as a child, or pose as money: a missing budget /
  revenue / models section reads as empty, object name/email/model
  never renders, string isAdmin never fabricates the Admin tag, and
  NaN/Infinity/negative figures read as zero (profit alone may be
  negative, margin/percent stay bounded). Duplicate ids/dates render
  once. Valid payloads pass through exact.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const list = (v) => (Array.isArray(v) ? v : []);

// Backend limits: daily series is the selected window (<= 90 days),
// per-user rows cap at 500, top spenders at 10.
const MAX_DAILY = 366;
const MAX_USERS = 500;
const MAX_MODELS = 100;
const MAX_TOP_USERS = 50;
const MAX_REVENUE_ROWS = 20;
const MAX_PACKS = 100;
// No real figure approaches these; valid figures pass exact.
const MAX_COUNT = 1_000_000_000_000;
const MAX_MONEY = 1_000_000_000;
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const safeId = (v) => (typeof v === 'string' && SAFE_ID.test(v) ? v : '');
const text = (v, max) => capText(typeof v === 'string' ? v.trim() : '', max);
const textOrNull = (v, max) => text(v, max) || null;

function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(Math.floor(value), MAX_COUNT)
    : 0;
}

function money(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(value, MAX_MONEY)
    : 0;
}

// Profit is the one figure that is honestly negative on a loss.
function signedMoney(value) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(-MAX_MONEY, Math.min(value, MAX_MONEY))
    : 0;
}

function percentOrNull(value, max) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(-max, Math.min(value, max))
    : null;
}

function dedupe(rows, keyOf, max) {
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    if (!row || out.length >= max) continue;
    const key = keyOf(row);
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(row);
  }
  return out;
}

function period(value) {
  const item = obj(value);
  return {
    tokens: count(item?.tokens),
    costUsd: money(item?.costUsd),
    calls: count(item?.calls),
  };
}

function profitRow(value) {
  const item = obj(value);
  return {
    revenueInr: money(item?.revenueInr),
    costInr: money(item?.costInr),
    profitInr: signedMoney(item?.profitInr),
    marginPercent: percentOrNull(item?.marginPercent, 100_000),
  };
}

export function adminUsageView(raw) {
  const data = obj(raw);
  if (!data) return null;

  const budget = obj(data.budget);
  const revenue = obj(data.revenue);
  const totals = obj(data.totals);
  const profit = obj(data.profit);

  return {
    budget: {
      usd: typeof budget?.usd === 'number' && Number.isFinite(budget.usd) && budget.usd > 0
        ? Math.min(budget.usd, MAX_MONEY)
        : null,
      remainingUsd: typeof budget?.remainingUsd === 'number' && Number.isFinite(budget.remainingUsd) && budget.remainingUsd >= 0
        ? Math.min(budget.remainingUsd, MAX_MONEY)
        : null,
      percentUsed: (() => {
        const p = percentOrNull(budget?.percentUsed, 100);
        return p === null ? null : Math.max(0, p);
      })(),
    },
    revenue: {
      thisMonth: dedupe(list(revenue?.thisMonth).map((value) => {
        const item = obj(value);
        if (!item) return null;
        return {
          currency: text(item.currency, 3).toUpperCase(),
          amount: money(item.amount),
          tokensSold: count(item.tokensSold),
          purchases: count(item.purchases),
        };
      }), (r) => r.currency, MAX_REVENUE_ROWS),
      packs: dedupe(list(revenue?.packs).map((value) => {
        const item = obj(value);
        if (!item) return null;
        return {
          packId: text(item.packId, 60),
          purchases: count(item.purchases),
          amount: money(item.amount),
        };
      }), (r) => r.packId, MAX_PACKS),
    },
    daily: dedupe(list(data.daily).map((value) => {
      const item = obj(value);
      if (!item || typeof item.date !== 'string' || !DAY.test(item.date)) return null;
      return {
        date: item.date,
        tokens: count(item.tokens),
        costUsd: money(item.costUsd),
        revenueMinor: money(item.revenueMinor),
      };
    }), (r) => r.date, MAX_DAILY),
    models: dedupe(list(data.models).map((value) => {
      const item = obj(value);
      if (!item) return null;
      return {
        model: text(item.model, 120) || 'unknown',
        calls: count(item.calls),
        // Older payloads carried only total tokens for a model.
        promptTokens: count(item.promptTokens ?? item.tokens),
        cachedTokens: count(item.cachedTokens),
        completionTokens: count(item.completionTokens),
        costUsd: money(item.costUsd),
      };
    }), (r) => r.model, MAX_MODELS),
    totals: totals
      ? {
          today: period(totals.today),
          month: period(totals.month),
          allTime: period(totals.allTime),
          unreportedCalls: count(totals.unreportedCalls),
        }
      : null,
    profit: profit
      ? {
          inrPerUsd: typeof profit.inrPerUsd === 'number' && Number.isFinite(profit.inrPerUsd) && profit.inrPerUsd > 0
            ? Math.min(profit.inrPerUsd, MAX_MONEY)
            : null,
          month: profitRow(profit.month),
          window: profitRow(profit.window),
          allTime: profitRow(profit.allTime),
          note: text(profit.note, 300),
        }
      : null,
    users: dedupe(list(data.users).map((value) => {
      const item = obj(value);
      if (!item) return null;
      return {
        userId: safeId(item.userId),
        // Backend name maxlength is 60; emails cap at 254.
        name: text(item.name, 60),
        email: textOrNull(item.email, 254),
        isAdmin: item.isAdmin === true,
        calls: count(item.calls),
        unreportedCalls: count(item.unreportedCalls),
        promptTokens: count(item.promptTokens),
        cachedTokens: count(item.cachedTokens),
        completionTokens: count(item.completionTokens),
        reasoningTokens: count(item.reasoningTokens),
        costUsd: money(item.costUsd),
        revenueMinor: money(item.revenueMinor),
        profitInr: typeof item.profitInr === 'number' && Number.isFinite(item.profitInr)
          ? Math.max(-MAX_MONEY, Math.min(item.profitInr, MAX_MONEY))
          : null,
      };
    }), (r) => r.userId, MAX_USERS),
    topUsers: dedupe(list(data.topUsers).map((value) => {
      const item = obj(value);
      if (!item) return null;
      return {
        userId: safeId(item.userId),
        name: text(item.name, 60),
        email: textOrNull(item.email, 254),
        tokens: count(item.tokens),
        costUsd: money(item.costUsd),
      };
    }), (r) => r.userId, MAX_TOP_USERS),
  };
}
