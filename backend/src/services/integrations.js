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
import { signedUrl, verifySignedPath } from '../lib/crypto.js';
import { logger } from '../lib/logger.js';
import { readBoundedJson } from '../lib/boundedBody.js';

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

const OAUTH = Object.assign(Object.create(null), {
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
});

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

/** Test hook */
let oauthFetchImpl = (...args) => fetch(...args);
export function setOAuthFetch(fn) {
  oauthFetchImpl = fn ?? ((...args) => fetch(...args));
}

// The callback is a public route and the token endpoint is a third party:
// a slow or misbehaving provider must never hang the request or OOM the
// 1 GB VM with an unbounded body. Real token replies are a few KB.
const OAUTH_TOKEN_TIMEOUT_MS = 15_000;
const OAUTH_TOKEN_MAX_BYTES = 64 * 1024;

// Shared bounded reader: declared-oversize and over-cap bodies are
// cancelled unread, never buffered whole on the 1 GB VM.
const readOAuthTokenReply = (res) => readBoundedJson(res, OAUTH_TOKEN_MAX_BYTES);

const boundedToken = (v) => (typeof v === 'string' && v.length >= 1 && v.length <= 8192 ? v : null);

export async function handleOAuthCallback(connectorId, { code, state } = {}) {
  // Public route, query-string input: Express's parser turns
  // ?state[$gt]= into an object, and an operator object in the lookup
  // below would match (and delete) a saved state the caller never knew.
  // Only plain bounded strings may reach the DB; junk fails without
  // touching (or burning) any saved state.
  const idOk = typeof connectorId === 'string' && /^[a-z_]+$/.test(connectorId);
  const back = (base, params) => {
    try {
      const url = new URL(base, 'http://localhost');
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      return base.startsWith('/') ? `${url.pathname}${url.search}` : url.toString();
    } catch { return '/?status=error'; }
  };
  const fail = (saved) => back(saved?.redirectUri ?? '/', { connector: idOk ? connectorId : 'unknown', status: 'error' });
  const codeOk = typeof code === 'string' && code.length >= 1 && code.length <= 2048;
  const stateOk = typeof state === 'string' && state.length >= 1 && state.length <= 200;
  if (!idOk || !codeOk || !stateOk) return fail(null);
  const saved = await OAuthState.findOneAndDelete({ state, connectorId, expiresAt: { $gt: new Date() } });
  if (!saved) return fail(null);
  const provider = OAUTH[connectorId];
  if (!provider) return fail(saved);
  const res = await oauthFetchImpl(provider.token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ client_id: provider.clientId(), client_secret: provider.secret(), code, redirect_uri: `${config.PUBLIC_API_URL}/connectors/${connectorId}/callback`, grant_type: 'authorization_code' }),
    signal: AbortSignal.timeout(OAUTH_TOKEN_TIMEOUT_MS),
  }).catch(() => null);
  const data = await readOAuthTokenReply(res).catch(() => null);
  const token = boundedToken(data?.access_token);
  if (!token) return fail(saved);
  // Provider fields land in the DB: keep only sane shapes (a huge or
  // non-string token/account, or a NaN/absurd expiry, is a broken or
  // hostile reply, not something to store).
  const refreshToken = boundedToken(data.refresh_token);
  const account = typeof data.account === 'string' ? data.account.slice(0, 200) : null;
  const expiresIn = Number(data.expires_in);
  const tokenExpiresAt = Number.isFinite(expiresIn) && expiresIn > 0 && expiresIn <= 10 * 365 * 24 * 3600
    ? new Date(Date.now() + expiresIn * 1000)
    : null;
  // Never store directly from the public callback (login CSRF: a consent
  // link started by an attacker would land the victim's token in the
  // attacker's account). Park it pending; the initiating user confirms
  // from their own session and only then is it stored.
  const pendingId = randomToken(24);
  await OAuthPending.create({
    pendingId, userId: saved.userId, connectorId,
    ...encryptJson({ accessToken: token, refreshToken }),
    account,
    tokenExpiresAt,
    pendingExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
  });
  return back(saved.redirectUri, { connector: connectorId, status: 'pending', pending: pendingId });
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

// One export at a time per user. An export reads every collection and
// writes a full-data JSON bundle, so a repeat click (or a scripted burst)
// must not enqueue a fresh bundle per request on the 1 GB VM. While an
// export is queued/running, repeat requests return that same job and the
// frontend's poll picks it up seamlessly. A queued job older than the
// stale window is treated as stuck (worker down past any lease) and does
// not block exports forever. The per-user promise chain closes the
// check-then-enqueue race for parallel requests in this process (the API
// is the only enqueue path; worst case across processes is one duplicate,
// same as before).
const EXPORT_STALE_MS = 30 * 60_000;
const exportChains = new Map();

export function requestExport(userId) {
  const key = String(userId);
  const run = async () => {
    const inFlight = await Job.findOne({
      userId,
      kind: 'export',
      status: { $in: ['queued', 'running'] },
      createdAt: { $gt: new Date(Date.now() - EXPORT_STALE_MS) },
    }).sort({ createdAt: -1 }).lean();
    if (inFlight) return { exportId: String(inFlight._id), status: 'pending', downloadUrl: null };
    const job = await enqueueJob(userId, { kind: 'export', title: 'Data export', payload: {} });
    return { exportId: String(job._id), status: 'pending', downloadUrl: null };
  };
  const chained = (exportChains.get(key) ?? Promise.resolve()).then(run, run);
  exportChains.set(key, chained);
  chained.finally(() => {
    if (exportChains.get(key) === chained) exportChains.delete(key);
  }).catch(() => {});
  return chained;
}

// job.result is Mixed, so the stored downloadUrl is never trusted raw:
// only the exact shape runExport mints for THIS user — PUBLIC_API_URL
// (which carries the /v1 prefix) + /exports/<userId>/export-<ts>.json
// with exactly exp+sig — and only while its signature still verifies
// may leave the API. A foreign/object/expired/forged link, or one
// minted for another user, is dropped, never handed to the client.
function ownExportDownloadUrl(value, userId) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  if (!/^[a-f0-9]{24}$/.test(userId)) return null;
  let url;
  let base;
  try {
    url = new URL(value);
    base = new URL(config.PUBLIC_API_URL);
  } catch { return null; }
  if (url.origin !== base.origin || url.username || url.password || url.hash) return null;
  const prefix = base.pathname.replace(/\/+$/, '');
  const match = new RegExp(`^/exports/${userId}/(export-\\d+\\.json)$`).exec(
    url.pathname.startsWith(`${prefix}/`) ? url.pathname.slice(prefix.length) : '',
  );
  if (!match) return null;
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 2 || !url.searchParams.has('exp') || !url.searchParams.has('sig')) return null;
  const signedPath = `/exports/${userId}/${match[1]}`;
  if (!verifySignedPath(signedPath, url.searchParams.get('exp'), url.searchParams.get('sig'))) return null;
  return value;
}

export async function getExport(userId, exportId) {
  // Junk id is a clean 404, never a CastError 500 (route validates too;
  // the service must not depend on it).
  if (typeof exportId !== 'string' || !/^[a-f0-9]{24}$/.test(exportId)) throw errors.notFound('Export');
  const job = await Job.findOne({ _id: exportId, userId, kind: 'export' }).lean();
  if (!job) throw errors.notFound('Export');
  // Closed status map: only genuinely in-flight states are pending.
  // failed/cancelled — and any torn/unknown status — are terminal, so
  // the client stops instead of polling then claiming "still
  // preparing"; a done job whose link is junk/expired is likewise
  // terminal failed (re-export), never ready-with-nothing. A non-done
  // job never carries a download link.
  if (['queued', 'running', 'waiting', 'paused'].includes(job.status)) {
    return { exportId: String(job._id), status: 'pending', downloadUrl: null };
  }
  const result = job.result && typeof job.result === 'object' && !Array.isArray(job.result) ? job.result : {};
  const downloadUrl = job.status === 'done' ? ownExportDownloadUrl(result.downloadUrl, String(userId)) : null;
  return downloadUrl
    ? { exportId: String(job._id), status: 'ready', downloadUrl }
    : { exportId: String(job._id), status: 'failed', downloadUrl: null };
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
  // Only an array, or an object carrying one, is a memory file. JSON null
  // used to crash on data.memories (500), and a bare number/string
  // silently imported zero — both must be an honest validation error.
  const items = Array.isArray(data)
    ? data
    : data && typeof data === 'object'
      ? data.memories ?? data.items
      : undefined;
  if (!Array.isArray(items)) throw errors.validation('Expected a JSON array of memories', { field: 'file' });
  const { embedLocal } = await import('./memory.js');
  let imported = 0;
  const now = new Date().toISOString();
  for (const item of items.slice(0, 500)) {
    const raw = typeof item === 'string' ? item : item && typeof item === 'object' ? item.content : null;
    if (typeof raw !== 'string') continue;
    // Cap before embedding so the vector matches the stored text (and a
    // multi-MB single item is never tokenised whole).
    const content = raw.slice(0, 2000);
    if (!content.trim()) continue;
    // Source is rendered back in the UI; only a short plain string may be
    // stored, never a raw object from the file.
    const source = item && typeof item === 'object' && typeof item.source === 'string' && item.source.trim()
      ? item.source.trim().slice(0, 40)
      : 'import';
    await userData(userId).memories.insert({ id: id('mem'), content, source, confidence: 0.5, embedding: embedLocal(content), createdAt: now, updatedAt: now });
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
