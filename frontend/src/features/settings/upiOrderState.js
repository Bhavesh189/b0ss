/*
  Pure view builder for the UPI pay dialog's order (the create-topup
  payload). This is a money screen: the payload can be partial or
  from an older build, so an object upiId/paymentId must never crash
  React, a path-like topupId must never reach the submit route, a
  junk or already-finished status must never pose as a payable
  order, and the QR/app link must pay the exact UPI id and amount
  the screen shows — a tampered link to another payee or amount is
  dropped and the plain UPI id stays as the way to pay. Caps mirror
  the backend purchase mapper (payments.js).
*/

import { safeUpiUrl } from '../../utils/url.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

// POST /wallet/topups/:topupId/submit only accepts an ObjectId hex.
const TOPUP_ID = /^[a-f0-9]{24}$/;
// Same ref shape the backend purchase mapper accepts (PAY-XXXXXX).
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const UPI_ID = /^[^\s@]{1,64}@[^\s@]{1,64}$/;
const CURRENCY = /^[A-Z]{3}$/;
const STATUSES = new Set(['awaiting_payment', 'pending_review', 'succeeded', 'rejected', 'pending', 'failed']);
const MAX_TOKENS = 1_000_000_000;
const MAX_AMOUNT_MINOR = 1_000_000_000;

function boundedInt(value, max) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(Math.trunc(value), max))
    : 0;
}

function amountOrNull(value) {
  const money = obj(value);
  if (!money || typeof money.amount !== 'number' || !Number.isFinite(money.amount)) return null;
  const amount = Math.trunc(money.amount);
  const currency = typeof money.currency === 'string' ? money.currency.trim().toUpperCase() : '';
  if (amount < 1 || amount > MAX_AMOUNT_MINOR || !CURRENCY.test(currency)) return null;
  return { amount, currency };
}

function safeRef(value) {
  return typeof value === 'string' && SAFE_REF.test(value.trim()) ? value.trim() : '';
}

/**
 * The QR / "Open UPI app" link, only when it pays exactly what the
 * screen shows: same payee as the displayed UPI id and same amount.
 * Anything unverifiable returns null (pay by the plain id instead).
 */
function matchingUpiLink(value, upiId, amount) {
  const link = safeUpiUrl(value);
  if (!link || !upiId || !amount) return null;
  try {
    const url = new URL(link);
    if (url.searchParams.get('pa') !== upiId) return null;
    const linkAmount = url.searchParams.get('am');
    if (linkAmount === null || Math.round(Number(linkAmount) * 100) !== amount.amount) return null;
    return link;
  } catch {
    return null;
  }
}

export function upiOrderView(order) {
  const raw = obj(order);
  if (!raw) return null;
  const status = STATUSES.has(raw.status) ? raw.status : 'unknown';
  const payable = status === 'awaiting_payment';
  const topupId = typeof raw.topupId === 'string' && TOPUP_ID.test(raw.topupId) ? raw.topupId : '';
  const upiId = typeof raw.upiId === 'string' && UPI_ID.test(raw.upiId.trim()) ? raw.upiId.trim() : '';
  const amount = amountOrNull(raw.amount);
  return {
    topupId,
    status,
    payable,
    submitted: status === 'pending_review',
    canSubmit: payable && Boolean(topupId),
    tokens: boundedInt(raw.tokens, MAX_TOKENS),
    amount,
    upiId,
    ref: safeRef(raw.paymentId) || safeRef(raw.orderRef),
    // A finished or torn order never shows a payable QR.
    upiLink: payable ? matchingUpiLink(raw.upiLink, upiId, amount) : null,
  };
}

/** The typed UTR, whitespace removed; non-string input is empty. */
export function cleanUtr(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, '').slice(0, 16) : '';
}
