/**
 * Token packs and payments ("pay ₹X, get Y tokens").
 *
 * One small provider interface, two real implementations:
 *   - stripe    PRIMARY. Checkout Session (one-time payment) + `Stripe-Signature` webhook
 *   - razorpay  optional backup. Orders API + Checkout popup + `X-Razorpay-Signature` webhook
 *
 * Force one with PAYMENT_PROVIDER=stripe|razorpay. If unset, Stripe is used when
 * it is fully configured; Razorpay is only a fallback when Stripe is not. If neither
 * is configured the wallet says "Payments not set up yet" and Buy is disabled.
 *
 * Tokens are ONLY credited by a signature-verified webhook, exactly once per
 * order, after checking the paid amount matches the pack. The browser's
 * "payment done" redirect/handler is never trusted.
 */
import crypto from 'node:crypto';
import { config } from '../config/env.js';
import { tokenPacks } from '../config/pricing.js';
import { errors } from '../lib/errors.js';
import { id } from '../lib/crypto.js';
import { logger } from '../lib/logger.js';
import { pageArray, newestFirst, parseLimit } from '../lib/pagination.js';
import { WalletTransaction, Topup } from '../db/models/ops.js';
import { User } from '../db/models/account.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const hmacHex = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
const trimSlash = (s) => String(s).replace(/\/$/, '');

// ---------------------------------------------------------------------------
// Providers. Each one: configured(), createCheckout(topup, pack, user),
// verifyWebhook(rawBody, headers) -> bool, parseWebhook(event) -> paid order | null
// ---------------------------------------------------------------------------

const stripe = {
  id: 'stripe',
  signatureHeader: 'stripe-signature',
  configured: () => Boolean(config.STRIPE_SECRET_KEY && config.STRIPE_WEBHOOK_SECRET),

  async createCheckout(topup, pack, userId) {
    const front = trimSlash(config.FRONTEND_URL);
    const params = new URLSearchParams({
      'line_items[0][price_data][currency]': pack.price.currency.toLowerCase(),
      'line_items[0][price_data][product_data][name]': `B0SS ${pack.name}: ${pack.tokens.toLocaleString('en-IN')} tokens`,
      'line_items[0][price_data][unit_amount]': String(pack.price.amount),
      'line_items[0][quantity]': '1',
      mode: 'payment',
      client_reference_id: String(topup._id),
      'metadata[topupId]': String(topup._id),
      'metadata[userId]': String(userId),
      success_url: `${front}/settings/wallet?payment=success`,
      cancel_url: `${front}/settings/wallet?payment=cancelled`,
    });
    const res = await fetch(`${trimSlash(config.STRIPE_API_BASE)}/checkout/sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': String(topup._id) },
      body: params,
    }).catch(() => null);
    const session = res ? await res.json().catch(() => ({})) : {};
    if (!res?.ok || !session.id || !session.url) return null;
    return { providerOrderId: session.id, client: { provider: 'stripe', checkoutUrl: session.url } };
  },

  // "t=<ts>,v1=<hmac(t.payload)>[,v1=…]", 5-minute tolerance.
  verifyWebhook(rawBody, signature) {
    const pairs = String(signature ?? '').split(',').map((p) => p.trim().split('='));
    const t = pairs.find(([k]) => k === 't')?.[1];
    const v1s = pairs.filter(([k]) => k === 'v1').map(([, v]) => v);
    if (!t || !v1s.length || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
    const expected = hmacHex(config.STRIPE_WEBHOOK_SECRET, `${t}.${rawBody}`);
    return v1s.some((v) => safeEqual(expected, v));
  },

  parseWebhook(event) {
    if (!['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type)) return null;
    const s = event.data?.object ?? {};
    if (s.payment_status && s.payment_status !== 'paid') return null; // delayed methods arrive later
    return { orderId: s.id, amount: s.amount_total ?? null, currency: s.currency ?? null };
  },
};

const razorpay = {
  id: 'razorpay',
  signatureHeader: 'x-razorpay-signature',
  configured: () => Boolean(config.RAZORPAY_KEY_ID && config.RAZORPAY_KEY_SECRET && config.RAZORPAY_WEBHOOK_SECRET),

  async createCheckout(topup, pack) {
    const res = await fetch(`${trimSlash(config.RAZORPAY_API_BASE)}/orders`, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${config.RAZORPAY_KEY_ID}:${config.RAZORPAY_KEY_SECRET}`).toString('base64')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: pack.price.amount, currency: pack.price.currency, receipt: String(topup._id), notes: { topupId: String(topup._id), packId: pack.id } }),
    }).catch(() => null);
    const order = res ? await res.json().catch(() => ({})) : {};
    if (!res?.ok || !order.id) return null;
    // The frontend opens Razorpay Checkout with these public values (key_id is not a secret).
    return {
      providerOrderId: order.id,
      client: { provider: 'razorpay', keyId: config.RAZORPAY_KEY_ID, orderId: order.id, amount: pack.price.amount, currency: pack.price.currency, name: 'B0SS', description: `${pack.name}: ${pack.tokens.toLocaleString('en-IN')} tokens` },
    };
  },

  // X-Razorpay-Signature = hex HMAC-SHA256(raw body, webhook secret).
  verifyWebhook(rawBody, signature) {
    if (!signature) return false;
    return safeEqual(hmacHex(config.RAZORPAY_WEBHOOK_SECRET, rawBody), signature);
  },

  parseWebhook(event) {
    if (event.event === 'order.paid') {
      const o = event.payload?.order?.entity ?? {};
      return { orderId: o.id, amount: o.amount_paid ?? o.amount ?? null, currency: o.currency ?? null };
    }
    if (event.event === 'payment.captured') {
      const p = event.payload?.payment?.entity ?? {};
      return { orderId: p.order_id, amount: p.amount ?? null, currency: p.currency ?? null };
    }
    return null;
  },
};

const PROVIDERS = { stripe, razorpay };

/** Auto-pick order when PAYMENT_PROVIDER is unset: Stripe first, Razorpay as fallback. */
export const PROVIDER_ORDER = Object.freeze(['stripe', 'razorpay']);

/** The active provider, or null when payments are not set up. */
export function activeProvider() {
  const wanted = String(config.PAYMENT_PROVIDER ?? '').toLowerCase();
  if (wanted) return PROVIDERS[wanted]?.configured() ? PROVIDERS[wanted] : null;
  return PROVIDER_ORDER.map((key) => PROVIDERS[key]).find((p) => p.configured()) ?? null;
}

export const gatewayConfigured = () => activeProvider()?.id ?? null;

// ---------------------------------------------------------------------------
// Wallet API
// ---------------------------------------------------------------------------

export async function getWallet(user) {
  const tokens = Math.max(0, user.credits ?? 0);
  const provider = gatewayConfigured();
  return {
    tokens,
    credits: tokens, // older field name kept for API compatibility
    balance: { amount: user.balanceMinor ?? 0, currency: config.WALLET_CURRENCY }, // total paid, informational
    paymentsAvailable: Boolean(provider),
    provider,
    packs: tokenPacks().map((p) => ({ ...p, credits: p.tokens })),
    minCustomAmount: null,
  };
}

export async function createTopup(userId, { packId }) {
  const provider = activeProvider();
  if (!provider) throw errors.paymentsUnavailable();
  const pack = tokenPacks().find((p) => p.id === packId);
  if (!pack) throw errors.validation('Unknown pack', { field: 'packId' });

  const topup = await Topup.create({ userId, packId: pack.id, amount: pack.price, credits: pack.tokens, provider: provider.id, providerOrderId: `pending_${id('top')}`, status: 'pending' });
  const out = await provider.createCheckout(topup, pack, userId);
  if (!out) {
    topup.status = 'failed';
    await topup.save();
    throw errors.paymentsUnavailable();
  }
  topup.providerOrderId = out.providerOrderId;
  await topup.save();
  return { topupId: String(topup._id), providerOrderId: out.providerOrderId, ...out.client };
}

/** Status of one of the user's own purchases (the UI polls this after checkout). */
export async function getTopup(userId, topupId) {
  const t = await Topup.findOne({ _id: topupId, userId }).lean().catch(() => null);
  if (!t) throw errors.notFound('Purchase');
  return { id: String(t._id), status: t.status, tokens: t.credits, amount: t.amount, packId: t.packId, provider: t.provider, createdAt: t.createdAt.toISOString() };
}

function packName(packId) {
  return tokenPacks().find((p) => p.id === packId)?.name ?? 'Token pack';
}

export async function listTransactions(userId, { cursor, limit }) {
  const items = await WalletTransaction.find({ userId }).sort({ createdAt: -1 }).lean();
  const page = pageArray(items, { cursor, limit: parseLimit(limit), keyOf: (t) => `${t.createdAt.toISOString()}|${t._id}`, compare: newestFirst });
  return {
    items: page.items.map((t) => ({ id: String(t._id), type: t.type, description: t.description, amount: t.amount ?? null, credits: t.credits, tokens: t.credits, status: t.status, createdAt: t.createdAt.toISOString() })),
    nextCursor: page.nextCursor,
  };
}

/**
 * Gateway webhook. Verifies the signature, then credits the pack's tokens
 * exactly once. Any provider's webhook is accepted if that provider is
 * configured (so switching PAYMENT_PROVIDER never strands a paid order).
 */
export async function handlePaymentWebhook(providerId, rawBody, signature) {
  const provider = PROVIDERS[providerId];
  if (!provider) throw errors.notFound('Unknown payment provider');
  if (!provider.configured()) throw errors.paymentsUnavailable();
  if (!provider.verifyWebhook(rawBody, signature)) throw errors.forbidden('Invalid webhook signature');

  let event;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw errors.validation('Bad webhook body');
  }
  const paid = provider.parseWebhook(event);
  if (!paid?.orderId) return { ignored: true };

  const topup = await Topup.findOne({ provider: provider.id, providerOrderId: paid.orderId });
  if (!topup) return { ignored: true };
  if (paid.amount != null && (paid.amount !== topup.amount.amount || String(paid.currency ?? '').toUpperCase() !== topup.amount.currency.toUpperCase())) {
    logger.warn({ topupId: String(topup._id), provider: provider.id }, 'paid amount does not match pack; not crediting');
    return { ignored: true, mismatch: true };
  }
  // Atomic pending -> succeeded: a replayed or duplicate event can never credit twice.
  const claimed = await Topup.findOneAndUpdate(
    { _id: topup._id, status: { $ne: 'succeeded' } },
    { $set: { status: 'succeeded', webhookEventId: String(event.id ?? `${provider.id}:${paid.orderId}`) } },
    { returnDocument: 'after' },
  );
  if (!claimed) return { ignored: true, duplicate: true };

  await User.updateOne({ _id: topup.userId }, { $inc: { credits: topup.credits, balanceMinor: topup.amount.amount }, $set: { rechargedAt: new Date() } });
  await WalletTransaction.create({
    userId: topup.userId,
    type: 'topup',
    description: `${packName(topup.packId)}: ${topup.credits.toLocaleString('en-IN')} tokens`,
    amount: topup.amount,
    credits: topup.credits,
    status: 'succeeded',
    topupId: topup._id,
  });
  const { notify } = await import('./agentCore.js');
  await notify(String(topup.userId), { type: 'payment', title: `${topup.credits.toLocaleString('en-IN')} tokens added to your wallet` }).catch(() => {});
  return { credited: true, topupId: String(topup._id) };
}
