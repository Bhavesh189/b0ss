/**
 * Money and tokens: model prices, token packs and free allowance.
 *
 * - Model prices (USD per 1M tokens) are only used to estimate what B0SS
 *   spends at the AI provider, so the platform budget and the Admin "Usage"
 *   tab can show real money. Override with AI_PRICE_TABLE (JSON).
 * - Token packs are what users buy (manual UPI, see services/payments.js): "pay ₹X, get Y tokens".
 *   The amounts below are placeholders; set the real ones with TOKEN_PACKS (JSON).
 * - Users spend raw tokens (prompt + completion) from their balance.
 */
import { config } from './env.js';

// USD per 1M tokens: [input, output, cachedInput?]. Public list prices, checked Dec 2026.
// When cachedInput is missing, cached prompt tokens are priced at the full input rate
// (never under-counts). Longer keys win over shorter prefixes (see findPrice).
const DEFAULT_PRICES = {
  // Meta Model API (dev.meta.ai). Reasoning tokens are part of completion_tokens.
  'muse-spark-1.3': [1.25, 4.25, 0.15],
  'muse-spark-1.1': [1.25, 4.25, 0.15],
  // Contributor tier: same checkpoint, cheap, BUT Meta trains on prompts and
  // replies. Never use it for user data (see config/env.js check).
  'muse-spark-1.3-contributor': [0.1, 0.2],
  'muse-spark-1.1-contributor': [0.1, 0.2],
  'gemini-4-neon': [3.0, 15.0],
  'gemini-4-hydrogen': [1.5, 7.5],
  'gemini-4-argon': [4.0, 20.0],
  'gemini-4-carbon': [4.0, 20.0],
  'gemini-3.8-flash': [0.75, 3.75],
  'gemini-3.7-flash': [0.75, 3.75],
  'gemini-3.6-flash': [0.75, 3.75],
  'gemini-3.5-flash': [1.5, 9.0],
  'gemini-3.5-flash-lite': [0.3, 2.5],
  'gemini-3.1-flash-lite': [0.25, 1.5],
  'gemini-3.1-pro': [2.0, 12.0],
  'gemini-2.5-flash': [0.3, 2.5],
};
// Unknown models are priced on the expensive side so the budget never under-counts.
const UNKNOWN_MODEL_PRICE = [3.0, 15.0];
// Real list prices are single/double digits per 1M; anything past this
// in AI_PRICE_TABLE is a typo, not a price.
const MAX_PRICE_PER_M = 10_000;

function parseJson(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function priceTable() {
  // Null-prototype: a model id of "constructor"/"__proto__" must price as
  // unknown, never resolve through Object.prototype and throw on destructure.
  return Object.assign(Object.create(null), DEFAULT_PRICES, parseJson(config.AI_PRICE_TABLE, {}));
}

/** Normalises a model id: "meta/muse-spark-1.3:low" -> "muse-spark-1.3". */
function baseModel(model) {
  return String(model ?? '').toLowerCase().replace(/^.*\//, '').replace(/:.*$/, '');
}

/**
 * Price row for a model: { key, input, output, cachedInput, known }.
 * Exact match first, then the LONGEST matching prefix, so
 * "muse-spark-1.3-contributor" never gets the standard price or vice versa.
 */
export function findPrice(model) {
  const table = priceTable();
  const id = baseModel(model);
  // Env rows must be sane money: a negative price would bill below
  // zero and an absurd one (1e308) makes every cost Infinity, so
  // either reads as unknown and prices on the expensive side.
  const usable = (k) => Array.isArray(table[k]) && table[k].length >= 2
    && table[k].every((v) => Number.isFinite(v) && v >= 0 && v <= MAX_PRICE_PER_M);
  const key = usable(id) ? id : Object.keys(table).filter((k) => usable(k) && id.startsWith(k)).sort((a, b) => b.length - a.length)[0] ?? null;
  const [input, output, cached] = key ? table[key] : UNKNOWN_MODEL_PRICE;
  return { key, input, output, cachedInput: Number.isFinite(cached) ? cached : input, known: Boolean(key) };
}

/**
 * Cost in USD for one call, from the provider's own token counts.
 * `cachedTokens` is the part of `promptTokens` served from the prompt cache.
 * Reasoning tokens are already inside `completionTokens` (OpenAI convention,
 * also how the Meta Model API reports them), so they are not added again.
 */
export function costUsd(model, promptTokens, completionTokens, cachedTokens = 0) {
  const price = findPrice(model);
  const count = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  const prompt = count(promptTokens);
  const cached = Math.min(prompt, count(cachedTokens));
  return ((prompt - cached) * price.input + cached * price.cachedInput + count(completionTokens) * price.output) / 1_000_000;
}

/**
 * Reads an OpenAI-style `usage` object into plain numbers.
 * Returns null when the provider sent no usage at all (the call is then
 * marked "usage not reported" and never guessed).
 * If a provider reports reasoning tokens OUTSIDE completion_tokens (detected
 * when total_tokens covers prompt + completion + reasoning), they are added
 * to the billed output.
 */
export function readUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
  const prompt = n(usage.prompt_tokens ?? usage.input_tokens);
  let completion = n(usage.completion_tokens ?? usage.output_tokens);
  const cached = Math.min(prompt, n(usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens ?? usage.cached_tokens));
  const reasoning = n(usage.completion_tokens_details?.reasoning_tokens ?? usage.output_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens);
  const total = n(usage.total_tokens);
  const reasoningSeparate = reasoning > 0 && total > 0 && total >= prompt + completion + reasoning;
  if (reasoningSeparate) completion += reasoning;
  if (!prompt && !completion && !total) return null;
  return { promptTokens: prompt, cachedTokens: cached, completionTokens: completion, reasoningTokens: reasoning, reasoningSeparate };
}

/** True for model ids where the provider trains on the traffic. */
export function isTrainingTierModel(model) {
  return /-contributor\b/.test(baseModel(model));
}

// Token packs (INR, amounts in paise). Priced so every pack makes money even if
// all traffic were output tokens: Meta Muse Spark is $1.25 / 1M input and
// $4.25 / 1M output, so the worst case is about ₹375 per 1M tokens, while the
// packs below sell 1M tokens for ₹444 (Elite) to ₹500 (Pro). Real hunts are
// mostly input tokens, so the actual margin is much larger.
// Override with TOKEN_PACKS on the server if prices change.
const DEFAULT_PACKS = [
  { id: 'starter', name: 'Starter', tokens: 200_000, price: 9900 },
  { id: 'hunter', name: 'Hunter', tokens: 1_000_000, price: 49900, badge: 'Popular' },
  { id: 'pro', name: 'Pro', tokens: 3_000_000, price: 149900 },
  { id: 'elite', name: 'Elite', tokens: 9_000_000, price: 399900, badge: 'Best value' },
];

/**
 * Packs as the API returns them. TOKEN_PACKS = [{id,name,tokens,price,badge?}] with price in minor units.
 * Env JSON is operator-typed, so a typo must fail closed, never sell:
 * tokens/price cap at the same bounds payments.js enforces on stored
 * money rows (a pack past them would grant an unbounded balance or
 * wedge review), duplicate ids keep the first (the one buy lookup
 * finds, so the shown pack is the sold pack), the list is bounded,
 * name/badge are real text or fall back, and the currency is
 * validated like payments walletCurrency() — a junk currency here
 * would create orders topupValue refuses after the user has paid.
 */
const MAX_PACK_TOKENS = 1_000_000_000;
const MAX_PACK_PRICE_MINOR = 1_000_000_000;
const MAX_PACKS = 20;

export function tokenPacks() {
  const raw = parseJson(config.TOKEN_PACKS, null);
  const list = Array.isArray(raw) && raw.length ? raw : DEFAULT_PACKS;
  const currencyRaw = typeof config.WALLET_CURRENCY === 'string'
    ? config.WALLET_CURRENCY.trim().toUpperCase() : '';
  const currency = /^[A-Z]{3}$/.test(currencyRaw) ? currencyRaw : 'INR';
  const text = (v, cap) => (typeof v === 'string' ? v.trim().slice(0, cap) : '');
  const seen = new Set();
  const packs = [];
  for (const p of list) {
    if (packs.length >= MAX_PACKS) break;
    if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(p.id)) continue;
    if (seen.has(p.id)) continue;
    if (!Number.isSafeInteger(p.tokens) || p.tokens < 1 || p.tokens > MAX_PACK_TOKENS) continue;
    if (!Number.isSafeInteger(p.price) || p.price < 1 || p.price > MAX_PACK_PRICE_MINOR) continue;
    seen.add(p.id);
    const badge = text(p.badge, 30);
    packs.push({
      id: p.id,
      name: text(p.name, 40) || p.id,
      tokens: p.tokens,
      price: { amount: p.price, currency },
      ...(badge ? { badge } : {}),
    });
  }
  return packs;
}
