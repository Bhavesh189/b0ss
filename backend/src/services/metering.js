/**
 * Spending control: who used how many AI tokens, and whether they may use more.
 *
 * Every LLM call made for a user runs inside a metering context (set by the job
 * worker, the voice call and the chat route). `chatCompletions` asks
 * `assertWithinBudget` before calling the provider and `recordUsage` after,
 * with the real token counts the provider reported.
 *
 * How a user's tokens are spent:
 *   0. the one free message (messageGate.js): its turn runs with `free: true`
 *      in the metering context and is capped by FREE_MESSAGE_TOKEN_BUDGET;
 *   1. the free monthly allowance (FREE_MONTHLY_TOKENS, 0 by default), then
 *   2. the purchased balance (User.credits = tokens bought with token packs).
 * Abuse guards on top: lifetime free-token caps for unpaid users (abuse.js)
 * and a platform-wide monthly USD budget. There is NO daily cap (Bhavesh,
 * 2026-12-07): anyone with a bought or admin-granted balance may use their
 * whole balance; spend safety stays via per-hunt spend caps and the balance
 * itself. Admin accounts (Google-verified ADMIN_EMAILS) skip every limit;
 * their usage is still recorded for the Admin usage view.
 *
 * Accuracy: money and token totals use ONLY the provider's `usage` numbers.
 * A call without usage is stored with usageReported: false and zero cost;
 * its rough estimate (estimatedTokens) only protects the user's balance.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import mongoose from 'mongoose';
import { config } from '../config/env.js';
import { costUsd, findPrice } from '../config/pricing.js';
import { AppError } from '../lib/errors.js';
import { isAdminUser } from '../lib/controlToken.js';
import { rechargeRequiredError } from './messageGate.js';
import { isTestMode } from './platformState.js';
import { logger } from '../lib/logger.js';
import { neutraliseCsvFormula } from '../lib/csv.js';
import { User } from '../db/models/account.js';
import { UsageEvent, UsageCounter } from '../db/models/billing.js';
import { Job } from '../db/models/ops.js';

const als = new AsyncLocalStorage();

/** Runs fn with a metering context ({ userId, chatId?, jobId?, kind? }). */
export function runMetered(ctx, fn) {
  return als.run({ ...(als.getStore() ?? {}), ...ctx }, fn);
}

export function currentMeter() {
  return als.getStore() ?? null;
}

// ---- periods -----------------------------------------------------------------

export function dayKey(d = new Date()) {
  return `d:${d.toISOString().slice(0, 10)}`;
}
export function monthKey(d = new Date()) {
  return `m:${d.toISOString().slice(0, 7)}`;
}

function oid(id) {
  return id ? new mongoose.Types.ObjectId(String(id)) : null;
}


export const budgetErrors = {
  noTokens: () =>
    new AppError(402, 'budget_exceeded', "You're out of tokens. Buy a token pack to keep hunting.", { reason: 'no_tokens', action: 'buy_tokens' }),
  platform: () =>
    new AppError(402, 'budget_exceeded', 'B0SS has reached its AI spending limit for this month. Please try again later.', { reason: 'platform_budget' }),
};

async function counter(userId, period) {
  return UsageCounter.findOne({ userId: oid(userId), period }).lean();
}

/** Free tokens left this month for a user. */
export async function monthlyFreeLeft(userId) {
  return freeRemaining(userId);
}

async function freeRemaining(userId) {
  const m = await counter(userId, monthKey());
  return Math.max(0, config.FREE_MONTHLY_TOKENS - (m?.freeTokens ?? 0));
}

/** Lifetime FREE tokens this user has spent (provider-reported). Paid tokens never count. */
export async function freeTokensUsedAllTime(userId) {
  const m = await counter(userId, 'all');
  return m?.freeTokens ?? 0;
}

const dbReady = () => mongoose.connection.readyState === 1;

export async function assertWithinBudget(userId, { free = currentMeter()?.free ?? false } = {}) {
  if (!dbReady()) return; // no database (unit tests / boot): nothing to check against
  const user = userId
    ? await User.findById(userId, { email: 1, credits: 1, isGuest: 1, googleSub: 1, googleEmail: 1, rechargedAt: 1, balanceMinor: 1, language: 1, freeMessagesUsed: 1, blockedAt: 1, blockedReason: 1 }).lean()
    : null;
  // Admins are never limited (not even by the platform budget).
  if (user && isAdminUser(user)) return;
  // A blocked account spends nothing (the gate normally stops it first; this
  // covers voice turns and scheduled runs that don't go through the gate).
  if (user?.blockedAt) {
    const { blockedError } = await import('./abuse.js');
    throw blockedError(user);
  }
  if (config.PLATFORM_MONTHLY_BUDGET_USD > 0) {
    const platform = await counter(null, monthKey());
    if ((platform?.costUsd ?? 0) >= config.PLATFORM_MONTHLY_BUDGET_USD) throw budgetErrors.platform();
  }
  if (!user) return;
  // No daily cap (Bhavesh, 2026-12-07): a bought or admin-granted balance
  // may be used in full, in one day or one hunt. Spend safety stays via the
  // per-hunt spend caps and the balance itself.
  // The one free message: its own small cap is enforced by the agent loop.
  if (free) return;
  // Test mode: the test messages are all a non-admin gets; a balance opens nothing.
  if (isTestMode()) throw rechargeRequiredError(user);
  // Lifetime free-token cap for unpaid users (production only — in test mode
  // the message count is the limit, or one ~16K hunt message would end a
  // guest's whole test allowance). Paid users (credits > 0) are not capped.
  if ((user.credits ?? 0) <= 0) {
    const { assertTokenCap } = await import('./abuse.js');
    await assertTokenCap(user);
  }
  const available = (await freeRemaining(userId)) + Math.max(0, user.credits ?? 0);
  if (available <= 0) throw rechargeRequiredError(user);
}

async function bump(userId, period, inc) {
  await UsageCounter.updateOne({ userId: oid(userId), period }, { $inc: inc }, { upsert: true });
}

/**
 * Records one AI call and takes the tokens from the free allowance first, then
 * from the purchased balance. Never throws: a metering hiccup must not lose a reply.
 */
export const SPEND_ROLES = ['planner', 'manager', 'workers', 'verify', 'other'];
export const normalizeSpendRole = (role) => (SPEND_ROLES.includes(role) ? role : null);

export async function recordUsage({
  userId = null, chatId = null, jobId = null, kind = 'other', role = null, model = '', route = 'direct',
  promptTokens = 0, completionTokens = 0, cachedTokens = 0, reasoningTokens = 0,
  usageReported = true, estimatedTokens = 0, free = false,
}) {
  if (!dbReady()) return null;
  try {
    // A non-finite or absurd count from a provider payload must not poison
    // the deduction below: Infinity in the pipeline update throws, and the
    // catch would then lose the whole record (no charge, no event).
    const count = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(50_000_000, Math.max(0, Math.round(n))) : 0;
    };
    const p = count(promptTokens);
    const c = count(completionTokens);
    const cached = Math.min(p, count(cachedTokens));
    const reasoning = count(reasoningTokens);
    const tokens = p + c;
    // Price at the time of the call, stored on the event (prices can change later).
    const price = findPrice(model);
    const usd = usageReported ? costUsd(model, p, c, cached) : 0;
    // What the user's balance is charged: real tokens, or the estimate when the
    // provider sent no usage (a missing field must not make a call free).
    const billable = usageReported ? tokens : count(estimatedTokens);
    let freeTokens = 0;
    let paidTokens = 0;
    if (userId) {
      const user = await User.findById(userId, { email: 1, isGuest: 1, googleSub: 1, googleEmail: 1 }).lean();
      const admin = isAdminUser(user);
      freeTokens = free ? billable : Math.min(billable, await freeRemaining(userId));
      paidTokens = admin ? 0 : billable - freeTokens;
      // Floor at zero: one call bigger than the balance (or parallel
      // workers passing the pre-check) must not drive credits negative
      // and silently eat the next top-up.
      // updatePipeline is required by Mongoose for an array update; without
      // it this threw on EVERY paid call and the catch below silently lost
      // the charge, the counters and the event (free allowance never drained).
      if (paidTokens > 0) await User.updateOne({ _id: userId }, [{ $set: { credits: { $max: [0, { $subtract: [{ $ifNull: ['$credits', 0] }, paidTokens] }] } } }], { updatePipeline: true });
      const inc = { tokens, freeTokens, costUsd: usd, calls: 1 };
      await Promise.all([bump(userId, dayKey(), inc), bump(userId, monthKey(), inc), bump(userId, 'all', inc)]);
    }
    const platformInc = { tokens, costUsd: usd, calls: 1 };
    await Promise.all([bump(null, monthKey(), platformInc), bump(null, dayKey(), platformInc), bump(null, 'all', platformInc)]);
    await UsageEvent.create({
      userId: oid(userId), chatId, jobId: jobId ? String(jobId) : null, kind, role: normalizeSpendRole(role), model, route,
      promptTokens: p, completionTokens: c, cachedTokens: cached, reasoningTokens: reasoning, tokens,
      costUsd: usd, freeTokens, paidTokens, usageReported: Boolean(usageReported), estimatedTokens: usageReported ? 0 : billable,
      price: { input: price.input, cachedInput: price.cachedInput, output: price.output, known: price.known },
    });
    return { tokens, freeTokens, paidTokens, costUsd: usd };
  } catch (err) {
    logger.warn({ err: err.message }, 'usage metering failed');
    return null;
  }
}

// ---- reads for the UI ----------------------------------------------------------

/** What Settings → Usage and the "See usage" view show for one user. */
export async function getTokenUsage(userId, { days = 30 } = {}) {
  const user = await User.findById(userId, { email: 1, credits: 1, isGuest: 1, googleSub: 1, googleEmail: 1 }).lean();
  const month = await counter(userId, monthKey());
  const today = await counter(userId, dayKey());
  const freeUsed = month?.freeTokens ?? 0;
  const freeLeft = Math.max(0, config.FREE_MONTHLY_TOKENS - freeUsed);
  const balance = Math.max(0, user?.credits ?? 0);
  const usedThisMonth = month?.tokens ?? 0;
  const available = freeLeft + balance;
  // Percent of what this user had this month (used + still available).
  const pool = usedThisMonth + available;
  const percentUsed = pool > 0 ? Math.min(100, Math.round((usedThisMonth / pool) * 1000) / 10) : 0;

  // Lifetime free-token cap (round 18, Admin → Platform): what applies to this
  // user and how much of it is left. Admins and paid users have no cap, and
  // test mode keeps its message-count limit instead, so all three report null.
  const { tokenCapFor } = await import('./abuse.js');
  const { perMessageTokenCap } = await import('./platformState.js');
  const lifetimeCap = isTestMode() ? null : tokenCapFor(user);
  const lifetimeUsed = lifetimeCap === null ? 0 : await freeTokensUsedAllTime(userId);
  const caps = {
    lifetime: lifetimeCap === null ? null : { cap: lifetimeCap, used: lifetimeUsed, remaining: Math.max(0, lifetimeCap - lifetimeUsed) },
    perMessage: lifetimeCap === null ? null : perMessageTokenCap(),
  };

  const since = new Date(Date.now() - days * 24 * 3600 * 1000);
  const monthStart = new Date(`${monthKey().slice(2)}-01T00:00:00.000Z`);
  const uid = oid(userId);
  const [daily, hunts, monthCost] = await Promise.all([
    UsageEvent.aggregate([
      { $match: { userId: uid, createdAt: { $gte: since } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, tokens: { $sum: '$tokens' }, costUsd: { $sum: '$costUsd' } } },
      { $sort: { _id: 1 } },
    ]),
    UsageEvent.aggregate([
      { $match: { userId: uid, chatId: { $ne: null }, createdAt: { $gte: since } } },
      { $group: { _id: '$chatId', tokens: { $sum: '$tokens' }, costUsd: { $sum: '$costUsd' }, lastAt: { $max: '$createdAt' } } },
      { $sort: { lastAt: -1 } },
      { $limit: 10 },
    ]),
    // Cost this month, from the provider-priced events (not the counters, so
    // it matches the daily/hunt breakdowns exactly).
    UsageEvent.aggregate([
      { $match: { userId: uid, createdAt: { $gte: monthStart } } },
      { $group: { _id: null, costUsd: { $sum: '$costUsd' } } },
    ]),
  ]);
  return {
    period: { month: monthKey().slice(2) },
    balance,
    free: { monthly: config.FREE_MONTHLY_TOKENS, used: freeUsed, remaining: freeLeft },
    usedThisMonth,
    usedToday: today?.tokens ?? 0,
    costThisMonth: round(monthCost[0]?.costUsd ?? 0),
    available,
    percentUsed,
    caps,
    unlimited: isAdminUser(user),
    daily: fillDays(daily, days),
    hunts: hunts.map((h) => ({ chatId: h._id, tokens: h.tokens, costUsd: round(h.costUsd ?? 0), lastAt: h.lastAt.toISOString() })),
  };
}

function fillDays(rows, days) {
  const map = new Map(rows.map((r) => [r._id, r]));
  const out = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(Date.now() - i * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const row = map.get(d);
    out.push({ date: d, tokens: row?.tokens ?? 0, costUsd: round(row?.costUsd ?? 0) });
  }
  return out;
}

/**
 * Per-hunt spend (non-stop hunts, Bhavesh 2026-12-03): tokens and $ for one
 * turn job plus its sub-agents, from the provider's own usage events.
 * The usage rows are written by recordUsage right after each AI call, so a
 * hunt that just ended may lag by a moment; the caller falls back to the
 * turn's own counted tokens when the events total is still 0.
 */
export async function huntSpendForJob(job) {
  if (!dbReady()) return { tokens: 0, costUsd: 0, calls: 0, promptTokens: 0, completionTokens: 0 };
  const ids = [String(job._id)];
  // Sub-agents of this hunt (one level; nesting is capped at depth 2).
  const children = await Job.find({ parentJobId: job._id }, { _id: 1 }).lean().catch(() => []);
  for (const c of children) ids.push(String(c._id));
  const rows = await UsageEvent.aggregate([
    { $match: { jobId: { $in: ids } } },
    { $group: { _id: null, tokens: { $sum: '$tokens' }, costUsd: { $sum: '$costUsd' }, calls: { $sum: 1 }, promptTokens: { $sum: '$promptTokens' }, completionTokens: { $sum: '$completionTokens' } } },
  ]);
  const r = rows[0] ?? { tokens: 0, costUsd: 0, calls: 0, promptTokens: 0, completionTokens: 0 };
  return { tokens: r.tokens, costUsd: round(r.costUsd), calls: r.calls, promptTokens: r.promptTokens, completionTokens: r.completionTokens };
}

/** Spend for one chat: the latest hunt (turn job + sub-agents) and the all-time total. */
export async function chatSpend(userId, chatId) {
  if (!dbReady()) return { current: null, total: { tokens: 0, costUsd: 0, calls: 0 } };
  const latest = await Job.findOne({ userId, chatId, kind: 'turn' }).sort({ createdAt: -1 }).lean();
  const totalRows = await UsageEvent.aggregate([
    { $match: { userId: oid(userId), chatId: String(chatId) } },
    { $group: { _id: null, tokens: { $sum: '$tokens' }, costUsd: { $sum: '$costUsd' }, calls: { $sum: 1 } } },
  ]);
  const t = totalRows[0] ?? { tokens: 0, costUsd: 0, calls: 0 };
  return {
    current: latest ? { ...(await huntSpendForJob(latest)), jobId: String(latest._id), status: latest.status } : null,
    total: { tokens: t.tokens, costUsd: round(t.costUsd), calls: t.calls },
  };
}

/**
 * Spend by role for one hunt (Cycle 12): planner / manager / workers /
 * verify / other. Every usage event is counted exactly once — tagged
 * rows use their role; legacy rows derive it from the job that made the
 * call (verify-lane worker -> verify, other sub-agent AND the parent
 * turn -> workers, anything else -> other; manager is semantic review). Worker spend that
 * rolled up to the parent payload is NOT counted again here.
 */
export async function spendByRoleForChat(userId, chatId) {
  const { spendByRoleSummary } = await import('./huntObservability.js');
  if (!dbReady()) return spendByRoleSummary([]);
  const rows = await UsageEvent.aggregate([
    { $match: { userId: oid(userId), chatId: String(chatId) } },
    { $group: { _id: { role: '$role', kind: '$kind', jobId: '$jobId' }, tokens: { $sum: '$tokens' }, costUsd: { $sum: '$costUsd' }, calls: { $sum: 1 } } },
  ]).catch(() => []);
  const untaggedJobIds = [...new Set(rows
    .filter((r) => !normalizeSpendRole(r._id?.role) && r._id?.jobId)
    .map((r) => String(r._id.jobId)))];
  const jobs = untaggedJobIds.length
    ? await Job.find({ _id: { $in: untaggedJobIds } }, { kind: 1, 'payload.worker': 1, 'payload.intentId': 1 }).lean().catch(() => [])
    : [];
  const jobById = new Map(jobs.map((j) => [String(j._id), j]));
  const mapped = rows.map((r) => {
    let role = normalizeSpendRole(r._id?.role);
    if (!role) {
      const job = r._id?.jobId ? jobById.get(String(r._id.jobId)) : null;
      const lane = job?.payload?.worker?.lane;
      if (job?.kind === 'subagent' || r._id?.kind === 'subagent') role = lane === 'verify' ? 'verify' : 'workers';
      // Parent turn executes hunting work — workers, not manager (the
      // manager is deterministic code; only semantic review spends as
      // manager, tagged explicitly). Cycle 16 attribution fix.
      else if (job?.kind === 'turn' || r._id?.kind === 'turn') role = 'workers';
      else role = 'other';
    }
    return { role, tokens: r.tokens, costUsd: r.costUsd, calls: r.calls };
  });
  return spendByRoleSummary(mapped);
}

/** Admin "Usage" tab: spend, revenue and top spenders. */
export async function getAdminUsage({ days = 30 } = {}) {
  const { Topup } = await import('../db/models/ops.js');
  const since = new Date(Date.now() - days * 24 * 3600 * 1000);
  const monthStart = new Date(`${monthKey().slice(2)}-01T00:00:00.000Z`);
  const [platformMonth, perDay, perModel, topUsers, revenueMonth, revenueByDay, packsSold, perRoute] = await Promise.all([
    counter(null, monthKey()),
    UsageEvent.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, tokens: { $sum: '$tokens' }, costUsd: { $sum: '$costUsd' } } },
      { $sort: { _id: 1 } },
    ]),
    UsageEvent.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: '$model', ...USAGE_SUMS } },
      { $sort: { costUsd: -1 } },
    ]),
    UsageEvent.aggregate([
      { $match: { createdAt: { $gte: since }, userId: { $ne: null } } },
      { $group: { _id: '$userId', tokens: { $sum: '$tokens' }, costUsd: { $sum: '$costUsd' } } },
      { $sort: { tokens: -1 } },
      { $limit: 10 },
    ]),
    Topup.aggregate([
      { $match: { status: 'succeeded', updatedAt: { $gte: monthStart } } },
      { $group: { _id: '$amount.currency', amount: { $sum: '$amount.amount' }, tokens: { $sum: '$credits' }, count: { $sum: 1 } } },
    ]),
    Topup.aggregate([
      { $match: { status: 'succeeded', updatedAt: { $gte: since } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$updatedAt' } }, amount: { $sum: '$amount.amount' } } },
      { $sort: { _id: 1 } },
    ]),
    Topup.aggregate([
      { $match: { status: 'succeeded', updatedAt: { $gte: since } } },
      { $group: { _id: '$packId', count: { $sum: 1 }, amount: { $sum: '$amount.amount' } } },
      { $sort: { count: -1 } },
    ]),
    UsageEvent.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: { $ifNull: ['$route', 'direct'] }, calls: { $sum: 1 }, tokens: { $sum: '$tokens' } } },
    ]),
  ]);
  const { relayInfo, relayStatus } = await import('./llm.js');
  await relayStatus().catch(() => {});
  const routeCalls = Object.fromEntries(perRoute.map((r) => [r._id, r]));
  const totalCalls = perRoute.reduce((n, r) => n + r.calls, 0);
  const [perUserRaw, totals, profit] = await Promise.all([usagePerUser({ since }), usageTotals(), profitSummary({ since })]);
  // Per user: what they paid (approved packs, INR) against what their AI calls cost.
  const perUser = perUserRaw.map((u) => {
    const paidMinor = profit.paidByUser.get(u.userId) ?? 0;
    const costInr = round(u.costUsd * profit.inrPerUsd);
    return { ...u, revenueMinor: paidMinor, costInr, profitInr: round(paidMinor / 100 - costInr) };
  });
  const users = await User.find({ _id: { $in: topUsers.map((u) => u._id) } }, { name: 1, email: 1, isGuest: 1, credits: 1 }).lean();
  const byId = new Map(users.map((u) => [String(u._id), u]));
  const spentUsd = platformMonth?.costUsd ?? 0;
  const budget = config.PLATFORM_MONTHLY_BUDGET_USD;
  const revDays = new Map(revenueByDay.map((r) => [r._id, r.amount]));
  const dayMap = new Map(perDay.map((r) => [r._id, r]));
  const series = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(Date.now() - i * 24 * 3600 * 1000).toISOString().slice(0, 10);
    series.push({ date: d, tokens: dayMap.get(d)?.tokens ?? 0, costUsd: round(dayMap.get(d)?.costUsd ?? 0), revenueMinor: revDays.get(d) ?? 0 });
  }
  return {
    month: monthKey().slice(2),
    spend: { usd: round(spentUsd), tokens: platformMonth?.tokens ?? 0, calls: platformMonth?.calls ?? 0 },
    budget: { usd: budget || null, remainingUsd: budget ? round(Math.max(0, budget - spentUsd)) : null, percentUsed: budget ? Math.min(100, Math.round((spentUsd / budget) * 1000) / 10) : null },
    revenue: {
      thisMonth: revenueMonth.map((r) => ({ currency: r._id, amount: r.amount, tokensSold: r.tokens, purchases: r.count })),
      packs: packsSold.map((p) => ({ packId: p._id, purchases: p.count, amount: p.amount })),
    },
    daily: series,
    routing: {
      relay: relayInfo(),
      relayCalls: routeCalls.relay?.calls ?? 0,
      directCalls: routeCalls.direct?.calls ?? 0,
      relayPercent: totalCalls ? Math.round(((routeCalls.relay?.calls ?? 0) / totalCalls) * 1000) / 10 : null,
    },
    models: perModel.map((m) => ({ model: m._id || 'unknown', ...usageRow(m) })),
    // Exact per-user figures (provider-reported tokens only) and today / month / all-time totals.
    totals,
    // Money in vs money out, in rupees: approved UPI top-ups vs provider cost.
    profit: profit.summary,
    users: perUser,
    accuracy: {
      source: 'provider_usage',
      note: 'Estimated from the token counts the AI provider reported. The provider billing page (dev.meta.ai) is the final word.',
    },
    topUsers: topUsers.map((u) => {
      const doc = byId.get(String(u._id));
      return { userId: String(u._id), name: doc?.name ?? 'Deleted user', email: doc?.isGuest ? null : doc?.email ?? null, tokens: u.tokens, costUsd: round(u.costUsd), balance: Math.max(0, doc?.credits ?? 0) };
    }),
  };
}

const round = (n) => Math.round(n * 10000) / 10000;

// Sums every Admin usage row needs. Only reported calls carry tokens and cost.
const USAGE_SUMS = {
  calls: { $sum: 1 },
  unreportedCalls: { $sum: { $cond: [{ $eq: ['$usageReported', false] }, 1, 0] } },
  promptTokens: { $sum: '$promptTokens' },
  cachedTokens: { $sum: { $ifNull: ['$cachedTokens', 0] } },
  completionTokens: { $sum: '$completionTokens' },
  reasoningTokens: { $sum: { $ifNull: ['$reasoningTokens', 0] } },
  tokens: { $sum: '$tokens' },
  costUsd: { $sum: '$costUsd' },
  lastAt: { $max: '$createdAt' },
};

function usageRow(g) {
  return {
    calls: g.calls ?? 0,
    unreportedCalls: g.unreportedCalls ?? 0,
    promptTokens: g.promptTokens ?? 0,
    cachedTokens: g.cachedTokens ?? 0,
    completionTokens: g.completionTokens ?? 0,
    reasoningTokens: g.reasoningTokens ?? 0,
    tokens: g.tokens ?? 0,
    costUsd: round(g.costUsd ?? 0),
    lastAt: g.lastAt ? new Date(g.lastAt).toISOString() : null,
  };
}

/** Per-user AI usage since a date (admins included), most expensive first. */
export async function usagePerUser({ since = null, limit = 500 } = {}) {
  const match = { userId: { $ne: null }, ...(since ? { createdAt: { $gte: since } } : {}) };
  const rows = await UsageEvent.aggregate([
    { $match: match },
    { $group: { _id: '$userId', ...USAGE_SUMS } },
    { $sort: { costUsd: -1, tokens: -1 } },
    { $limit: limit },
  ]);
  const users = await User.find({ _id: { $in: rows.map((r) => r._id) } }, { name: 1, email: 1, isGuest: 1, googleSub: 1, googleEmail: 1, credits: 1 }).lean();
  const byId = new Map(users.map((u) => [String(u._id), u]));
  return rows.map((r) => {
    const u = byId.get(String(r._id));
    return {
      userId: String(r._id),
      name: u?.name ?? 'Deleted user',
      email: u ? (u.isGuest ? null : u.googleEmail || u.email) : null,
      isGuest: Boolean(u?.isGuest),
      isAdmin: isAdminUser(u),
      balance: Math.max(0, u?.credits ?? 0),
      ...usageRow(r),
    };
  });
}

/**
 * Revenue (approved top-ups, INR) against AI cost (provider USD converted at
 * the current USD->INR rate) for this month, the selected window and all time.
 * Admin and free usage still cost money, so they count on the cost side.
 */
async function profitSummary({ since }) {
  const { Topup } = await import('../db/models/ops.js');
  const { fxRates } = await import('./fx.js');
  const usdPerInr = fxRates()?.rates?.USD || 0.0118;
  const inrPerUsd = 1 / usdPerInr;
  const monthStart = new Date(`${monthKey().slice(2)}-01T00:00:00.000Z`);
  const paid = (from) => Topup.aggregate([
    { $match: { status: 'succeeded', 'amount.currency': 'INR', ...(from ? { updatedAt: { $gte: from } } : {}) } },
    { $group: { _id: null, amount: { $sum: '$amount.amount' } } },
  ]);
  const cost = (from) => UsageEvent.aggregate([
    { $match: from ? { createdAt: { $gte: from } } : {} },
    { $group: { _id: null, usd: { $sum: '$costUsd' } } },
  ]);
  const [pMonth, pWindow, pAll, cMonth, cWindow, byUser, allTime] = await Promise.all([
    paid(monthStart), paid(since), paid(null), cost(monthStart), cost(since),
    Topup.aggregate([{ $match: { status: 'succeeded', 'amount.currency': 'INR' } }, { $group: { _id: '$userId', amount: { $sum: '$amount.amount' } } }]),
    counter(null, 'all'),
  ]);
  const row = (paidMinor, costUsd) => {
    const revenueInr = round((paidMinor ?? 0) / 100);
    const costInr = round((costUsd ?? 0) * inrPerUsd);
    return { revenueInr, costInr, profitInr: round(revenueInr - costInr), marginPercent: revenueInr > 0 ? Math.round(((revenueInr - costInr) / revenueInr) * 1000) / 10 : null };
  };
  return {
    inrPerUsd,
    paidByUser: new Map(byUser.map((r) => [String(r._id), r.amount])),
    summary: {
      inrPerUsd: round(inrPerUsd),
      month: row(pMonth[0]?.amount, cMonth[0]?.usd),
      window: row(pWindow[0]?.amount, cWindow[0]?.usd),
      allTime: row(pAll[0]?.amount, allTime?.costUsd ?? 0),
      note: 'Cost converted from USD at the current rate. Revenue counts approved UPI top-ups only.',
    },
  };
}

/** Today / this month / all time, from the running counters (O(1), survive event expiry). */
async function usageTotals() {
  const [today, month, all, unreported] = await Promise.all([
    counter(null, dayKey()),
    counter(null, monthKey()),
    counter(null, 'all'),
    UsageEvent.countDocuments({ usageReported: false }),
  ]);
  const pick = (c) => ({ tokens: c?.tokens ?? 0, costUsd: round(c?.costUsd ?? 0), calls: c?.calls ?? 0 });
  return { today: pick(today), month: pick(month), allTime: pick(all), unreportedCalls: unreported };
}

/** CSV of per-user usage for the Admin export button. */
export async function adminUsageCsv({ days = 30 } = {}) {
  const since = days ? new Date(Date.now() - days * 24 * 3600 * 1000) : null;
  const rows = await usagePerUser({ since, limit: 10_000 });
  const head = ['user_id', 'name', 'email', 'admin', 'calls', 'usage_not_reported_calls', 'prompt_tokens', 'cached_tokens', 'completion_tokens', 'reasoning_tokens', 'total_tokens', 'cost_usd', 'balance_tokens', 'last_call_at'];
  const cell = (v) => {
    const t = neutraliseCsvFormula(v === null || v === undefined ? '' : String(v));
    return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const lines = rows.map((r) => [r.userId, r.name, r.email, r.isAdmin ? 'yes' : 'no', r.calls, r.unreportedCalls, r.promptTokens, r.cachedTokens, r.completionTokens, r.reasoningTokens, r.tokens, r.costUsd.toFixed(r.costUsd < 1 ? 4 : 2), r.balance, r.lastAt].map(cell).join(','));
  return [head.join(','), ...lines].join('\n') + '\n';
}
