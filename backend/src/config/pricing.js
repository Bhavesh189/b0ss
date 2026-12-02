/**
 * Money and tokens: model prices, token packs and free allowance.
 *
 * - Model prices (USD per 1M tokens) are only used to estimate what B0SS
 *   spends at the AI provider, so the platform budget and the Admin "Usage"
 *   tab can show real money. Override with AI_PRICE_TABLE (JSON).
 * - Token packs are what users buy with Stripe: "pay ₹X, get Y tokens".
 *   The amounts below are placeholders; set the real ones with TOKEN_PACKS (JSON).
 * - Users spend raw tokens (prompt + completion) from their balance.
 */
import { config } from './env.js';

// USD per 1M tokens: [input, output]. Public list prices, checked Dec 2026.
const DEFAULT_PRICES = {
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

function parseJson(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function priceTable() {
  return { ...DEFAULT_PRICES, ...parseJson(config.AI_PRICE_TABLE, {}) };
}

/** Estimated provider cost in USD for one call. */
export function costUsd(model, promptTokens, completionTokens) {
  const table = priceTable();
  const key = Object.keys(table).find((k) => String(model ?? '').toLowerCase().startsWith(k)) ?? null;
  const [inP, outP] = key ? table[key] : UNKNOWN_MODEL_PRICE;
  return (promptTokens * inP + completionTokens * outP) / 1_000_000;
}

// Placeholder packs (INR, amounts in paise). Bhavesh sets the final prices via TOKEN_PACKS.
const DEFAULT_PACKS = [
  { id: 'starter', name: 'Starter', tokens: 250_000, price: 9900 },
  { id: 'hunter', name: 'Hunter', tokens: 1_500_000, price: 49900, badge: 'Popular' },
  { id: 'pro', name: 'Pro', tokens: 5_000_000, price: 149900 },
  { id: 'elite', name: 'Elite', tokens: 15_000_000, price: 399900, badge: 'Best value' },
];

/** Packs as the API returns them. TOKEN_PACKS = [{id,name,tokens,price,badge?}] with price in minor units. */
export function tokenPacks() {
  const raw = parseJson(config.TOKEN_PACKS, null);
  const list = Array.isArray(raw) && raw.length ? raw : DEFAULT_PACKS;
  return list
    .filter((p) => p && /^[a-z0-9_-]{1,40}$/.test(String(p.id)) && Number.isInteger(p.tokens) && p.tokens > 0 && Number.isInteger(p.price) && p.price > 0)
    .map((p) => ({
      id: String(p.id),
      name: String(p.name ?? p.id).slice(0, 40),
      tokens: p.tokens,
      price: { amount: p.price, currency: config.WALLET_CURRENCY },
      ...(p.badge ? { badge: String(p.badge).slice(0, 30) } : {}),
    }));
}
