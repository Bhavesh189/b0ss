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
import { ConnectorToken, OAuthState, OAuthPending } from '../db/models/secrets.js';
import { WalletTransaction } from '../db/models/ops.js';
import { User } from '../db/models/account.js';
import { ArmoryCredential, ArmoryProgram, ArmoryReport, VaultSecret, PlatformLogin } from '../db/models/secrets.js';
import { PlatformSubmission } from '../db/models/billing.js';
import { PermissionGrant, Settings } from '../db/models/account.js';
import { Job, Schedule } from '../db/models/ops.js';
import { deleteUserEvents } from './userEvents.js';
import { deleteUserRings } from './ringing.js';
import { deleteUserActivity } from './activity.js';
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
  // Gmail needs Google's restricted-scope review before real users can link it,
  // so it stays "Coming soon" even though Google sign-in is configured.
  { id: 'gmail', name: 'Gmail', category: 'Productivity', kind: 'oauth', availability: 'coming_soon', description: 'Read and draft email from hunts.' },
  { id: 'google_calendar', name: 'Google Calendar', category: 'Productivity', kind: 'oauth', availability: config.GOOGLE_CLIENT_ID ? 'available' : 'coming_soon', description: 'Check your calendar and schedule hunts.' },
  { id: 'google_drive', name: 'Google Drive', category: 'Productivity', kind: 'oauth', availability: config.GOOGLE_CLIENT_ID ? 'available' : 'coming_soon', description: 'Read files from Drive in hunts.' },
  { id: 'slack', name: 'Slack', category: 'Communication', kind: 'oauth', availability: config.SLACK_CLIENT_ID ? 'available' : 'coming_soon', description: 'Send hunt summaries to Slack.' },
  { id: 'notion', name: 'Notion', category: 'Productivity', kind: 'oauth', availability: config.NOTION_CLIENT_ID ? 'available' : 'coming_soon', description: 'Read and write pages from hunts.' },
  // Shown as "Coming soon" only: each needs the company's app review first, so
  // there is no connect flow for them yet.
  { id: 'whatsapp', name: 'WhatsApp', category: 'Communication', kind: 'oauth', availability: 'coming_soon', description: 'Get hunt updates and alerts on WhatsApp.' },
  { id: 'linkedin', name: 'LinkedIn', category: 'Social', kind: 'oauth', availability: 'coming_soon', description: 'Share disclosed findings from your profile.' },
  { id: 'instagram', name: 'Instagram', category: 'Social', kind: 'oauth', availability: 'coming_soon', description: 'Post disclosed findings to your account.' },
  { id: 'facebook', name: 'Facebook', category: 'Social', kind: 'oauth', availability: 'coming_soon', description: 'Post disclosed findings to your Page.' },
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
  // Open-redirect guard: only the app's own origins may receive the
  // browser back after consent.
  let redirectOrigin = null;
  try { redirectOrigin = new URL(redirectUri).origin; } catch { /* invalid below */ }
  if (!redirectOrigin || !config.corsOrigins.includes(redirectOrigin)) {
    throw errors.validation('redirectUri must be an app origin', { field: 'redirectUri' });
  }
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
  // Never store directly from the public callback (login CSRF: a consent
  // link started by an attacker would land the victim's token in the
  // attacker's account). Park it pending; the initiating user confirms
  // from their own session and only then is it stored.
  const pendingId = randomToken(24);
  await OAuthPending.create({
    pendingId, userId: saved.userId, connectorId,
    ...encryptJson({ accessToken: token, refreshToken: data.refresh_token ?? null }),
    account: data?.account ?? null,
    tokenExpiresAt: data.expires_in ? new Date(Date.now() + data.expires_in * 1000) : null,
    pendingExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
  });
  return `${saved.redirectUri}?connector=${connectorId}&status=pending&pending=${pendingId}`;
}

export async function confirmConnector(userId, connectorId, { pending }) {
  const parked = await OAuthPending.findOneAndDelete({
    pendingId: String(pending ?? ''), userId, connectorId, pendingExpiresAt: { $gt: new Date() },
  });
  if (!parked) throw errors.notFound('Pending connector link');
  await ConnectorToken.findOneAndUpdate(
    { userId, connectorId },
    { $set: { ciphertext: parked.ciphertext, iv: parked.iv, tag: parked.tag, keyVersion: parked.keyVersion, account: parked.account, status: 'connected', expiresAt: parked.tokenExpiresAt, connectedAt: new Date() } },
    { upsert: true },
  );
  return { status: 'connected' };
}

export async function disconnectConnector(userId, connectorId) {
  await ConnectorToken.deleteOne({ userId, connectorId });
}

// ---------------------------------------------------------------------------
// Wallet
// ---------------------------------------------------------------------------

// Implemented in services/payments.js (manual UPI, no gateway).
export { gatewayConfigured, getWallet, createTopup, getTopup, submitPayment, listTransactions } from './payments.js';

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
    schedules: (await Schedule.find({ userId }).lean()).map((x) => ({ id: x.sid, kind: x.kind, title: x.title, prompt: x.prompt, cron: x.cron, timezone: x.timezone, status: x.status, nextRunAt: x.nextRunAt, lastRunAt: x.lastRunAt })),
    files: (await userData(userId).files.all()).map((f) => ({ name: f.name, kind: f.kind, size: f.size, updatedAt: f.updatedAt })),
  };
  // Messages per hunt (capped so the export stays sane) — and say so in
  // the bundle: a silent truncation looks like a complete backup.
  bundle.truncated = {
    chatsTotal: bundle.chats.length,
    chatsWithMessages: Math.min(50, bundle.chats.length),
    files: 'metadata only (name/kind/size), contents stay in Library',
  };
  for (const chat of bundle.chats.slice(0, 50)) {
    bundle[`messages:${chat.id}`] = await userData(userId).messages(chat.id).all();
  }
  const key = `exports/export-${Date.now()}.json`;
  const full = getStore().userPath(userId, key);
  await getStore().writeBuffer(full, Buffer.from(JSON.stringify(bundle, null, 2)));
  const downloadUrl = signedUrl(`/exports/${userId}/${encodeURIComponent(key.split('/').pop())}`, 3600);
  // Prune old exports: full-data JSON must not accumulate forever on the
  // 1 GB VM. Keep the newest 3, drop anything older than a day.
  try {
    const fsp = await import('node:fs/promises');
    const path = await import('node:path');
    const dir = path.dirname(full);
    const names = (await fsp.readdir(dir)).filter((n) => n.startsWith('export-')).sort().reverse();
    for (const [i, name] of names.entries()) {
      const ts = Number(name.replace(/\D/g, ''));
      if (i >= 3 || (ts && Date.now() - ts > 86400000)) await fsp.unlink(path.join(dir, name)).catch(() => {});
    }
  } catch { /* pruning is best-effort */ }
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

/**
 * Reset B0SS: wipes hunts, memory (and the learned profile), files, Armory,
 * Secure Vault secrets, platform submissions, connectors, grants, sync events
 * and the user's admin activity-log entries — keeps the account, settings,
 * sessions, wallet/usage history and support tickets (those belong to the account).
 */
export async function resetData(userId) {
  // Stop running hunts FIRST: wiping under a live turn let it keep
  // spending and recreate the wiped data (agent treats a deleted job
  // row as stopped, and cancelRequested lands before the wipe).
  await Job.updateMany(
    { userId, status: { $in: ['queued', 'running', 'waiting', 'paused'] } },
    { $set: { status: 'cancelled', cancelRequested: true } },
  ).catch(() => {});
  await wipeUserStorage(userId);
  await Promise.all([
    ArmoryCredential.deleteMany({ userId }),
    PlatformLogin.deleteMany({ userId }), // the optional Bugcrowd username + password
    ArmoryProgram.deleteMany({ userId }),
    ArmoryReport.deleteMany({ userId }),
    ConnectorToken.deleteMany({ userId }),
    PermissionGrant.deleteMany({ userId }),
    Job.deleteMany({ userId }),
    Schedule.deleteMany({ userId }),
    deleteUserEvents(userId),
    deleteUserRings(userId),
    deleteUserActivity(userId),
    VaultSecret.deleteMany({ userId }),
    PlatformSubmission.deleteMany({ userId }),
    Settings.updateOne({ userId }, { $set: { profile: {} } }),
    User.updateOne({ _id: userId }, { $set: { avatarKey: null } }), // file wiped; Google photo fallback must engage
  ]);
  logger.info({ userId }, 'user data reset');
}
