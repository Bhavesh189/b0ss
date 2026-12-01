/**
 * Connectors, wallet and data controls.
 *
 * Connectors: OAuth providers become "available" once their client id/secret
 * are set in env; tokens are encrypted at rest. HackerOne/Bugcrowd are
 * `kind: armory` and route to Armory instead.
 *
 * Wallet: top-up only. The balance changes ONLY after the payment gateway
 * confirms the payment through its webhook, with the signature verified.
 * Never credit from anything the client sends.
 *
 * Data: export (async job, signed download), memory import, reset.
 */
import crypto from 'node:crypto';
import { config } from '../config/env.js';
import { errors } from '../lib/errors.js';
import { id, encryptJson, decryptJson, randomToken } from '../lib/crypto.js';
import { pageArray, newestFirst, parseLimit } from '../lib/pagination.js';
import { ConnectorToken, OAuthState } from '../db/models/secrets.js';
import { WalletTransaction, Topup } from '../db/models/ops.js';
import { User } from '../db/models/account.js';
import { ArmoryCredential, ArmoryProgram, ArmoryReport } from '../db/models/secrets.js';
import { PermissionGrant } from '../db/models/account.js';
import { Job } from '../db/models/ops.js';
import { userData, getStore, wipeUserStorage } from '../storage/userData.js';
import { enqueueJob } from './jobs.js';
import { signedUrl } from '../lib/crypto.js';
import { logger } from '../lib/logger.js';

// ---------------------------------------------------------------------------
// Connectors
// ---------------------------------------------------------------------------

const CONNECTOR_DEFS = [
  { id: 'hackerone', name: 'HackerOne', category: 'Bug bounty', kind: 'armory', availability: 'available', description: 'Read your programs, scope and reports.' },
  { id: 'bugcrowd', name: 'Bugcrowd', category: 'Bug bounty', kind: 'armory', availability: 'available', description: 'Read your engagements, scope and submissions.' },
  { id: 'github', name: 'GitHub', category: 'Developer', kind: 'oauth', availability: config.GITHUB_CLIENT_ID ? 'available' : 'coming_soon', description: 'Read repositories and open issues from hunts.' },
  { id: 'gmail', name: 'Gmail', category: 'Productivity', kind: 'oauth', availability: config.GOOGLE_CLIENT_ID ? 'available' : 'coming_soon', description: 'Read and draft email from hunts.' },
  { id: 'google_calendar', name: 'Google Calendar', category: 'Productivity', kind: 'oauth', availability: config.GOOGLE_CLIENT_ID ? 'available' : 'coming_soon', description: 'Check your calendar and schedule hunts.' },
  { id: 'google_drive', name: 'Google Drive', category: 'Productivity', kind: 'oauth', availability: config.GOOGLE_CLIENT_ID ? 'available' : 'coming_soon', description: 'Read files from Drive in hunts.' },
  { id: 'slack', name: 'Slack', category: 'Communication', kind: 'oauth', availability: config.SLACK_CLIENT_ID ? 'available' : 'coming_soon', description: 'Send hunt summaries to Slack.' },
  { id: 'notion', name: 'Notion', category: 'Productivity', kind: 'oauth', availability: config.NOTION_CLIENT_ID ? 'available' : 'coming_soon', description: 'Read and write pages from hunts.' },
];

const OAUTH = {
  github: {
    authorize: 'https://github.com/login/oauth/authorize',
    token: 'https://github.com/login/oauth/access_token',
    clientId: () => config.GITHUB_CLIENT_ID,
    secret: () => config.GITHUB_CLIENT_SECRET,
    scopes: ['repo', 'read:user'],
  },
  gmail: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    clientId: () => config.GOOGLE_CLIENT_ID,
    secret: () => config.GOOGLE_CLIENT_SECRET,
    scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'openid', 'email'],
  },
  google_calendar: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    clientId: () => config.GOOGLE_CLIENT_ID,
    secret: () => config.GOOGLE_CLIENT_SECRET,
    scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
  },
  google_drive: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    clientId: () => config.GOOGLE_CLIENT_ID,
    secret: () => config.GOOGLE_CLIENT_SECRET,
    scopes: ['https://www.googleapis.com/auth/drive.readonly'],
  },
  slack: {
    authorize: 'https://slack.com/oauth/v2/authorize',
    token: 'https://slack.com/api/oauth.v2.access',
    clientId: () => config.SLACK_CLIENT_ID,
    secret: () => config.SLACK_CLIENT_SECRET,
    scopes: ['chat:write', 'channels:read'],
  },
  notion: {
    authorize: 'https://api.notion.com/v1/oauth/authorize',
    token: 'https://api.notion.com/v1/oauth/token',
    clientId: () => config.NOTION_CLIENT_ID,
    secret: () => config.NOTION_CLIENT_SECRET,
    scopes: [],
  },
};

export async function listConnectors(userId) {
  const tokens = await ConnectorToken.find({ userId }).lean();
  const armory = await ArmoryCredential.find({ userId }).lean();
  return {
    items: CONNECTOR_DEFS.map((def) => {
      const token = tokens.find((t) => t.connectorId === def.id);
      const arm = armory.find((a) => a.platform === def.id);
      return {
        id: def.id,
        name: def.name,
        category: def.category,
        kind: def.kind,
        availability: def.availability,
        description: def.description,
        status: token ? token.status : arm ? arm.status : 'disconnected',
        account: token?.account ?? arm?.accountHandle ?? null,
        connectedAt: token?.connectedAt?.toISOString() ?? arm?.connectedAt?.toISOString() ?? null,
      };
    }),
  };
}

export async function connectConnector(userId, connectorId, { redirectUri }) {
  const def = CONNECTOR_DEFS.find((c) => c.id === connectorId);
  if (!def) throw errors.notFound('Connector');
  if (def.kind === 'armory') throw errors.conflict('Link this platform in Armory instead', 'not_available');
  if (def.availability === 'coming_soon') throw errors.conflict(`${def.name} is not available yet`, 'not_available');
  const provider = OAUTH[connectorId];
  if (!provider || !provider.clientId()) throw errors.conflict(`${def.name} is not configured on this server`, 'not_available');
  if (!redirectUri || !/^https?:\/\//.test(redirectUri)) throw errors.validation('redirectUri is required', { field: 'redirectUri' });
  const state = randomToken(24);
  await OAuthState.create({ state, userId, connectorId, redirectUri, expiresAt: new Date(Date.now() + 10 * 60 * 1000) });
  const url = new URL(provider.authorize);
  url.searchParams.set('client_id', provider.clientId());
  url.searchParams.set('redirect_uri', `${config.PUBLIC_API_URL}/connectors/${connectorId}/callback`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', state);
  if (provider.scopes.length) url.searchParams.set('scope', provider.scopes.join(' '));
  return { authUrl: url.toString() };
}

export async function handleOAuthCallback(connectorId, { code, state }) {
  const saved = await OAuthState.findOneAndDelete({ state, connectorId, expiresAt: { $gt: new Date() } });
  const fail = (id) => `${saved?.redirectUri ?? '/'}?connector=${connectorId}&status=error`;
  if (!saved || !code) return fail(connectorId);
  const provider = OAUTH[connectorId];
  const res = await fetch(provider.token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ client_id: provider.clientId(), client_secret: provider.secret(), code, redirect_uri: `${config.PUBLIC_API_URL}/connectors/${connectorId}/callback`, grant_type: 'authorization_code' }),
  }).catch(() => null);
  const data = await res?.json().catch(() => null);
  const token = data?.access_token;
  if (!token) return fail(connectorId);
  await ConnectorToken.findOneAndUpdate(
    { userId: saved.userId, connectorId },
    { $set: { ...encryptJson({ accessToken: token, refreshToken: data.refresh_token ?? null }), account: data?.account ?? null, status: 'connected', expiresAt: data.expires_in ? new Date(Date.now() + data.expires_in * 1000) : null, connectedAt: new Date() } },
    { upsert: true },
  );
  return `${saved.redirectUri}?connector=${connectorId}&status=connected`;
}

export async function disconnectConnector(userId, connectorId) {
  await ConnectorToken.deleteOne({ userId, connectorId });
}

// ---------------------------------------------------------------------------
// Wallet
// ---------------------------------------------------------------------------

const PACKS = [
  { id: 'pack_small', credits: 500, price: { amount: 49900, currency: config.WALLET_CURRENCY } },
  { id: 'pack_pro', credits: 2500, price: { amount: 199900, currency: config.WALLET_CURRENCY }, badge: 'Best value' },
  { id: 'pack_mega', credits: 10000, price: { amount: 699900, currency: config.WALLET_CURRENCY } },
];
const MIN_CUSTOM_AMOUNT = 10000; // minor units

export function gatewayConfigured() {
  if (config.RAZORPAY_KEY_ID && config.RAZORPAY_KEY_SECRET) return 'razorpay';
  if (config.STRIPE_SECRET_KEY) return 'stripe';
  return null;
}

export async function getWallet(user) {
  return {
    balance: { amount: user.balanceMinor ?? 0, currency: config.WALLET_CURRENCY },
    credits: user.credits ?? 0,
    paymentsAvailable: Boolean(gatewayConfigured()),
    packs: PACKS,
    minCustomAmount: MIN_CUSTOM_AMOUNT,
  };
}

export async function createTopup(userId, { packId, amount }) {
  const provider = gatewayConfigured();
  if (!provider) throw errors.paymentsUnavailable();
  let credits;
  let price;
  if (packId) {
    const pack = PACKS.find((p) => p.id === packId);
    if (!pack) throw errors.validation('Unknown pack', { field: 'packId' });
    credits = pack.credits;
    price = pack.price;
  } else if (amount !== undefined) {
    if (!Number.isInteger(amount) || amount < MIN_CUSTOM_AMOUNT) throw errors.validation(`Custom amount must be at least ${MIN_CUSTOM_AMOUNT}`, { field: 'amount' });
    credits = Math.floor(amount / 100); // 1 credit per major unit, roughly
    price = { amount, currency: config.WALLET_CURRENCY };
  } else {
    throw errors.validation('packId or amount is required', { field: 'packId' });
  }

  const topup = await Topup.create({ userId, packId: packId ?? null, amount: price, credits, provider, providerOrderId: `pending_${id('top')}`, status: 'pending' });

  if (provider === 'razorpay') {
    const res = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${config.RAZORPAY_KEY_ID}:${config.RAZORPAY_KEY_SECRET}`).toString('base64')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: price.amount, currency: price.currency, receipt: String(topup._id) }),
    });
    const order = await res.json().catch(() => ({}));
    if (!res.ok || !order.id) throw errors.paymentsUnavailable();
    topup.providerOrderId = order.id;
    await topup.save();
    return { topupId: String(topup._id), provider, providerOrderId: order.id, keyId: config.RAZORPAY_KEY_ID };
  }

  // Stripe: create a Checkout Session (form-encoded, no SDK needed).
  const params = new URLSearchParams({
    'payment_method_types[0]': 'card',
    'line_items[0][price_data][currency]': price.currency.toLowerCase(),
    'line_items[0][price_data][product_data][name]': `${credits} B0SS credits`,
    'line_items[0][price_data][unit_amount]': String(price.amount),
    'line_items[0][quantity]': '1',
    mode: 'payment',
    client_reference_id: String(topup._id),
    success_url: `${config.PUBLIC_API_URL.replace(/\/v1\/?$/, '')}/wallet/success?topup=${topup._id}`,
    cancel_url: `${config.PUBLIC_API_URL.replace(/\/v1\/?$/, '')}/wallet/cancelled?topup=${topup._id}`,
  });
  const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params,
  });
  const session = await res.json().catch(() => ({}));
  if (!res.ok || !session.id) throw errors.paymentsUnavailable();
  topup.providerOrderId = session.id;
  await topup.save();
  return { topupId: String(topup._id), provider, checkoutUrl: session.url, providerOrderId: session.id };
}

export async function listTransactions(userId, { cursor, limit }) {
  const items = await WalletTransaction.find({ userId }).sort({ createdAt: -1 }).lean();
  const page = pageArray(items, { cursor, limit: parseLimit(limit), keyOf: (t) => `${t.createdAt.toISOString()}|${t._id}`, compare: newestFirst });
  return {
    items: page.items.map((t) => ({ id: String(t._id), type: t.type, description: t.description, amount: t.amount ?? null, credits: t.credits, status: t.status, createdAt: t.createdAt.toISOString() })),
    nextCursor: page.nextCursor,
  };
}

function verifyRazorpaySignature(rawBody, signature) {
  const expected = crypto.createHmac('sha256', config.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest('hex');
  return signature && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(signature)));
}

function verifyStripeSignature(rawBody, signature) {
  // Stripe: "t=<timestamp>,v1=<hmac over t + '.' + payload>". 5-minute tolerance.
  const parts = Object.fromEntries(String(signature ?? '').split(',').map((p) => p.split('=')));
  if (!parts.t || !parts.v1) return false;
  if (Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) return false;
  const expected = crypto.createHmac('sha256', config.STRIPE_WEBHOOK_SECRET).update(`${parts.t}.${rawBody}`).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
}

/** Credits a topup exactly once, only from a verified gateway webhook. */
export async function handlePaymentWebhook(provider, rawBody, signature) {
  const ok = provider === 'razorpay' ? verifyRazorpaySignature(rawBody, signature) : verifyStripeSignature(rawBody, signature);
  if (!ok) throw errors.forbidden('Invalid webhook signature');
  const event = JSON.parse(rawBody.toString('utf8'));
  const eventId = event.id ?? `${provider}:${Date.now()}`;
  const orderId = provider === 'razorpay' ? event.payload?.payment?.entity?.order_id : event.data?.object?.id;
  const paid = provider === 'razorpay' ? event.event === 'payment.captured' : event.type === 'checkout.session.completed';
  if (!orderId || !paid) return { ignored: true };
  const topup = await Topup.findOne({ provider, providerOrderId: orderId });
  if (!topup || topup.status === 'succeeded') return { ignored: true, duplicate: topup?.status === 'succeeded' };
  if (topup.webhookEventId === eventId) return { ignored: true, duplicate: true };
  topup.status = 'succeeded';
  topup.webhookEventId = eventId;
  await topup.save();
  await User.updateOne({ _id: topup.userId }, { $inc: { credits: topup.credits, balanceMinor: topup.amount.amount } });
  await WalletTransaction.create({ userId: topup.userId, type: 'topup', description: `${topup.credits} credits`, amount: topup.amount, credits: topup.credits, status: 'succeeded', topupId: topup._id });
  return { credited: true, topupId: String(topup._id) };
}

// ---------------------------------------------------------------------------
// Data controls
// ---------------------------------------------------------------------------

export async function requestExport(userId) {
  const job = await enqueueJob(userId, { kind: 'export', title: 'Data export', payload: {} });
  return { exportId: String(job._id), status: 'pending', downloadUrl: null };
}

export async function getExport(userId, exportId) {
  const job = await Job.findOne({ _id: exportId, userId, kind: 'export' });
  if (!job) throw errors.notFound('Export');
  const status = job.status === 'done' ? 'ready' : job.status === 'failed' ? 'failed' : 'pending';
  const downloadUrl = job.result?.downloadUrl ?? null;
  return { exportId: String(job._id), status, downloadUrl };
}

/** Builds the export bundle (runs as a job so big accounts don't block the API). */
export async function runExport(job) {
  const userId = String(job.userId);
  const user = await User.findById(userId).lean();
  const bundle = {
    exportedAt: new Date().toISOString(),
    user: { name: user?.name, email: user?.email },
    chats: await userData(userId).chats.all(),
    goals: await userData(userId).goals.all(),
    feed: await userData(userId).feed.all(),
    spaces: await userData(userId).spaces.all(),
    memories: (await userData(userId).memories.all()).map((m) => ({ content: m.content, source: m.source, createdAt: m.createdAt })),
    tasks: await userData(userId).tasks.all(),
    schedules: await userData(userId).schedules.all(),
    files: (await userData(userId).files.all()).map((f) => ({ name: f.name, kind: f.kind, size: f.size, updatedAt: f.updatedAt })),
  };
  // Messages per hunt (capped so the export stays sane).
  for (const chat of bundle.chats.slice(0, 50)) {
    bundle[`messages:${chat.id}`] = await userData(userId).messages(chat.id).all();
  }
  const key = `exports/export-${Date.now()}.json`;
  const full = getStore().userPath(userId, key);
  await getStore().writeBuffer(full, Buffer.from(JSON.stringify(bundle, null, 2)));
  const downloadUrl = signedUrl(`/exports/${userId}/${encodeURIComponent(key.split('/').pop())}`, 3600);
  return { downloadUrl };
}

export async function importMemory(userId, buffer) {
  let data;
  try {
    data = JSON.parse(buffer.toString('utf8'));
  } catch {
    throw errors.validation('That file is not valid JSON', { field: 'file' });
  }
  const items = Array.isArray(data) ? data : data.memories ?? data.items ?? [];
  if (!Array.isArray(items)) throw errors.validation('Expected a JSON array of memories', { field: 'file' });
  const { embedLocal } = await import('./memory.js');
  let imported = 0;
  const now = new Date().toISOString();
  for (const item of items.slice(0, 500)) {
    const content = typeof item === 'string' ? item : item.content;
    if (!content || typeof content !== 'string') continue;
    await userData(userId).memories.insert({ id: id('mem'), content: content.slice(0, 2000), source: item.source ?? 'import', confidence: 0.5, embedding: embedLocal(content), createdAt: now, updatedAt: now });
    imported += 1;
  }
  return { imported };
}

/** Reset B0SS: wipes hunts, memory, files, Armory, connectors, grants — keeps the account and settings. */
export async function resetData(userId) {
  await wipeUserStorage(userId);
  await Promise.all([
    ArmoryCredential.deleteMany({ userId }),
    ArmoryProgram.deleteMany({ userId }),
    ArmoryReport.deleteMany({ userId }),
    ConnectorToken.deleteMany({ userId }),
    PermissionGrant.deleteMany({ userId }),
    Job.deleteMany({ userId }),
  ]);
  logger.info({ userId }, 'user data reset');
}
