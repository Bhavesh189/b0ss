/*
  Pure view builders for the token wallet (Settings → Wallet and the
  inline packs inside B0SS's recharge reply). This is a money screen:
  the payload can be partial or from an older build, so a null pack,
  a pack without price, zero tokens (per-token price = Infinity),
  an object name/badge/description, a non-array packs/items, or a
  paymentRegions that is a number/string must never crash the screen,
  offer a pack that cannot really be bought, or read "INDIA" as
  containing region "IN". Only a pack the server could actually sell
  (safe id, real tokens, real price) is shown; a junk transaction
  row renders as zeros / dashes.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const list = (v) => (Array.isArray(v) ? v : []);
const text = (v, max) => capText(typeof v === 'string' ? v : '', max);

const MAX_PACKS = 24;
const MAX_TRANSACTIONS = 100;
// Same shape the server accepts for a pack id (config/pricing.js).
const PACK_ID = /^[a-z0-9_-]{1,40}$/;
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const REGION = /^[A-Z]{2}$/;
const CURRENCY = /^[A-Z]{3}$/;
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}/;

function positiveInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function moneyOrNull(value) {
  const money = obj(value);
  if (!money || typeof money.amount !== 'number' || !Number.isFinite(money.amount)) return null;
  const currency = typeof money.currency === 'string' ? money.currency.trim().toUpperCase() : '';
  return { amount: Math.trunc(money.amount), currency: CURRENCY.test(currency) ? currency : '' };
}

/**
 * Is UPI payment offered in this region? A missing list keeps the old
 * India-only default; a junk list (number, "INDIA", objects) offers
 * nothing instead of throwing on .includes or substring-matching.
 */
export function regionAllowed(paymentRegions, region) {
  if (typeof region !== 'string' || !REGION.test(region)) return false;
  const regions = paymentRegions == null ? ['IN'] : list(paymentRegions);
  return regions.some((value) => value === region);
}

export function packRows(data) {
  const seen = new Set();
  const rows = [];
  for (const value of list(data)) {
    if (rows.length >= MAX_PACKS) break;
    const pack = obj(value);
    if (!pack || typeof pack.id !== 'string' || !PACK_ID.test(pack.id) || seen.has(pack.id)) continue;
    const tokens = positiveInt(pack.tokens);
    const price = moneyOrNull(pack.price);
    // No real tokens or no real price: not a pack anyone can buy, so
    // it never renders a Buy button (or an Infinity per-token rate).
    if (!tokens || !price || price.amount <= 0) continue;
    seen.add(pack.id);
    rows.push({
      id: pack.id,
      key: pack.id,
      name: text(pack.name, 40) || pack.id,
      badge: text(pack.badge, 30),
      tokens,
      price,
      perTokenAmount: Math.round((price.amount / tokens) * 1_000_000),
    });
  }
  return rows;
}

export function transactionRows(data) {
  const rows = list(data).slice(0, MAX_TRANSACTIONS);
  // Reserve every usable raw id up front so a synthetic key can never
  // shadow a later real one.
  const reserved = new Set();
  for (const value of rows) {
    const id = obj(value)?.id;
    if (typeof id === 'string' && SAFE_ID.test(id)) reserved.add(id);
  }
  const seen = new Set();
  const out = [];
  rows.forEach((value, index) => {
    const item = obj(value);
    if (!item) return;
    const rawId = typeof item.id === 'string' && SAFE_ID.test(item.id) ? item.id : '';
    let key = rawId && !seen.has(rawId) ? rawId : `row-${index}`;
    while (seen.has(key) || (key !== rawId && reserved.has(key))) key = `${key}-x`;
    seen.add(key);
    const credits = typeof item.credits === 'number' && Number.isFinite(item.credits) ? Math.trunc(item.credits) : 0;
    const createdAt = typeof item.createdAt === 'string' && ISO_PREFIX.test(item.createdAt)
      && !Number.isNaN(new Date(item.createdAt).getTime())
      ? capText(item.createdAt, 40)
      : null;
    out.push({
      key,
      createdAt,
      description: text(item.description, 200),
      paymentId: text(item.paymentId, 80),
      credits,
      amount: moneyOrNull(item.amount),
    });
  });
  return out;
}

export function walletView(data) {
  const raw = obj(data);
  if (!raw) return null;
  const fx = obj(raw.fx);
  return {
    tokens: positiveInt(raw.tokens) || positiveInt(raw.credits),
    paymentsAvailable: raw.paymentsAvailable === true,
    testClosed: raw.platformMode === 'test' && raw.topupsOpen === false,
    packs: packRows(raw.packs),
    // approxInCurrency reads fx.rates; anything else is no rates.
    fx: fx && obj(fx.rates) ? fx : null,
  };
}
