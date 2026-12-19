/**
 * Armory — linked bug bounty platforms (HackerOne, Bugcrowd).
 *
 * Credentials are official API tokens only (never platform passwords), verified
 * against the platform before they are stored, encrypted at rest
 * (AES-256-GCM) and never returned, logged or put in error messages.
 * A platform rejecting the token is a 422 `platform_unauthorized` — never a
 * 401, which would log the user out of B0SS.
 *
 * Use is read-only: programs, scope and reports. B0SS never submits or edits
 * anything on a platform through Armory.
 */
import { config } from '../config/env.js';
import { errors } from '../lib/errors.js';
import { encryptJson, decryptJson, maskSecret } from '../lib/crypto.js';
import { decodeCursor, encodeCursor, parseLimit } from '../lib/pagination.js';
import { Types } from '../db/mongo.js';
import { readBoundedJson, readBoundedText } from '../lib/boundedBody.js';
import { parseRetryAfterMs } from '../lib/retryAfter.js';
import { ArmoryCredential, ArmoryProgram, ArmoryReport, PlatformLogin } from '../db/models/secrets.js';
import { logger } from '../lib/logger.js';

export const PLATFORMS = [
  {
    id: 'hackerone',
    name: 'HackerOne',
    description: 'Read your programs, scope and reports.',
    website: 'https://hackerone.com',
    availability: 'available',
    tokenUrl: 'https://hackerone.com/settings/api_token/edit',
    credentialFields: [
      { key: 'username', label: 'API token identifier', type: 'text', placeholder: 'your-identifier', hint: 'Create it under Settings → API token' },
      { key: 'token', label: 'API token', type: 'secret', hint: 'Create it under Settings → API token' },
    ],
  },
  {
    id: 'bugcrowd',
    name: 'Bugcrowd',
    description: 'Read your engagements, scope and submissions.',
    website: 'https://bugcrowd.com',
    availability: 'available',
    tokenUrl: 'https://bugcrowd.com/settings/api_credentials',
    credentialFields: [{ key: 'token', label: 'API token', type: 'secret', hint: 'In the format username:secret, from Settings → API credentials' }],
    // Optional second way in: username + password, used by the agent only when asked
    login: true,
  },
  {
    id: 'intigriti',
    name: 'Intigriti',
    description: 'Read your programs, scope and reports.',
    website: 'https://intigriti.com',
    availability: 'coming_soon',
    tokenUrl: null,
    credentialFields: [],
  },
  {
    id: 'yeswehack',
    name: 'YesWeHack',
    description: 'Read your programs, scope and reports.',
    website: 'https://yeswehack.com',
    availability: 'coming_soon',
    tokenUrl: null,
    credentialFields: [],
  },
];

export function platformDef(platformId) {
  const def = PLATFORMS.find((p) => p.id === platformId);
  if (!def) throw errors.notFound('Platform');
  return def;
}

// ---------------------------------------------------------------------------
// Platform HTTP clients
// ---------------------------------------------------------------------------

// A sync page is 100 programs/reports and can carry long policy text, so
// the success cap is generous — but finite: the platform is a third party
// and an unbounded res.text() inside the 20 s timeout could balloon the
// 1 GB VM. Error details are small; cap them tighter.
export const PLATFORM_MAX_BYTES = 16 * 1024 * 1024;
const PLATFORM_ERROR_MAX_BYTES = 256 * 1024;

/** Test hook (same pattern as setOAuthFetch/setFxFetch): stub the platform. */
let platformFetchImpl = (...args) => fetch(...args);
export function setPlatformFetch(fn) {
  platformFetchImpl = fn ?? ((...args) => fetch(...args));
}

export async function platformFetch(base, path, { auth, query = {}, retries = 3, method = 'GET', body = undefined, returnErrors = false } = {}) {
  const url = new URL(path, base.endsWith('/') ? base : `${base}/`);
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) url.searchParams.set(k, v);
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let res;
    try {
      res = await platformFetchImpl(url, {
        method,
        headers: { Accept: 'application/json', ...(body !== undefined && { 'Content-Type': 'application/json' }), ...(auth ?? {}) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(20000),
      });
    } catch (err) {
      lastErr = errors.platformUnreachable(url.hostname);
      break;
    }
    if (res.status === 429) {
      await res.body?.cancel?.().catch(() => {}); // free the socket before retrying
      // Retry-After may be an HTTP-date; Number() on it (or on junk) is
      // NaN, which setTimeout treats as ~0 — instant hammer-retries
      // against a platform that just asked us to slow down, and a NaN /
      // negative / years-long value relayed to our own client. Parse it
      // properly (capped at 30 min), default 5 s, floor 1 s so a "0"
      // never becomes a hammer either.
      const waitMs = Math.max(1000, parseRetryAfterMs(res.headers.get('retry-after')) ?? 5000);
      if (attempt < retries && waitMs <= 30000) {
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      // Platform asked for longer than we will park a request: surface
      // the honest (capped) wait now instead of retrying early into
      // another 429.
      throw errors.rateLimited(Math.ceil(waitMs / 1000));
    }
    // Writes (report submission) need the platform's own error text so the user knows why.
    if (returnErrors && !res.ok && res.status !== 401) {
      const detail = await readBoundedJson(res, PLATFORM_ERROR_MAX_BYTES);
      return { __error: true, status: res.status, detail };
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel?.().catch(() => {});
      throw errors.platformUnauthorized(url.hostname);
    }
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw errors.platformUnreachable(url.hostname);
    }
    const text = await readBoundedText(res, PLATFORM_MAX_BYTES);
    if (text === null) throw errors.platformUnreachable(url.hostname);
    try {
      return JSON.parse(text);
    } catch {
      throw errors.platformUnreachable(url.hostname);
    }
  }
  throw lastErr ?? errors.platformUnreachable(url.hostname);
}

const hackerOneAuth = (c) => ({ Authorization: `Basic ${Buffer.from(`${c.username}:${c.token}`).toString('base64')}` });
const bugcrowdAuth = (c) => ({ Authorization: `Token ${c.token}` });

export function authFor(platform, credentials) {
  return platform === 'hackerone' ? hackerOneAuth(credentials) : bugcrowdAuth(credentials);
}

/** One verification call: cheap, read-only, proves the token works. */
async function verifyCredentials(platform, credentials) {
  if (platform === 'hackerone') {
    return platformFetch(config.HACKERONE_API_BASE, 'hackers/programs', { auth: hackerOneAuth(credentials), query: { 'page[number]': 1, 'page[size]': 1 } });
  }
  if (platform === 'bugcrowd') {
    return platformFetch(config.BUGCROWD_API_BASE, 'engagements', { auth: bugcrowdAuth(credentials), query: { limit: 1 } });
  }
  throw errors.notFound('Platform');
}

// ---------------------------------------------------------------------------
// Sync (read-only copies in Mongo so the UI works even if the platform is slow)
// ---------------------------------------------------------------------------

const SEVERITY = ['none', 'low', 'medium', 'high', 'critical'];

function normSeverity(s) {
  const v = String(s ?? 'none').toLowerCase();
  return SEVERITY.includes(v) ? v : 'none';
}

/**
 * Scope severity (Cycle 4): a missing/invalid platform value is unknown
 * (null), an explicit value is normalised. Legacy rows already stored as
 * 'none' stay 'none' here — the priority layer treats legacy none as
 * unknown unless the asset is explicitly ineligible.
 */
function normScopeSeverity(s) {
  if (s === null || s === undefined || String(s).trim() === '') return null;
  const v = String(s).trim().toLowerCase();
  return SEVERITY.includes(v) || v === 'info' ? v : null;
}

const triState = (v) => (typeof v === 'boolean' ? v : null);

async function syncHackerOne(userId) {
  let page = 1;
  let synced = 0;
  for (;;) {
    const data = await platformFetch(config.HACKERONE_API_BASE, 'hackers/programs', {
      auth: hackerOneAuth(await getCredentials(userId, 'hackerone')),
      query: { 'page[number]': page, 'page[size]': 100 },
    });
    for (const item of data.data ?? []) {
      const a = item.attributes ?? {};
      const program = await ArmoryProgram.findOneAndUpdate(
        { userId, platform: 'hackerone', platformProgramId: String(item.id) },
        {
          $set: {
            handle: a.handle,
            name: a.name,
            url: a.url,
            state: a.state ?? 'public',
            submissionState: a.submission_state ?? 'open',
            offersBounties: triState(a.offers_bounties),
            bountyRange: a.bounty_range && /^[A-Za-z]{3}$/.test(String(a.bounty_range.currency ?? ''))
              ? { min: Number.isFinite(a.bounty_range.minimum_amount) ? a.bounty_range.minimum_amount : null, max: Number.isFinite(a.bounty_range.maximum_amount) ? a.bounty_range.maximum_amount : null, currency: String(a.bounty_range.currency).toUpperCase() }
              : null,
          },
        },
        { upsert: true, new: true },
      );
      // Structured scopes, one extra call per program.
      try {
        const scopes = await platformFetch(config.HACKERONE_API_BASE, `hackers/programs/${a.handle}/structured_scopes`, {
          auth: hackerOneAuth(await getCredentials(userId, 'hackerone')),
          query: { 'page[size]': 100 },
        });
        program.scopes = (scopes.data ?? []).map((s) => {
          const sa = s.attributes ?? {};
          return {
            id: String(s.id),
            assetType: ['url', 'wildcard', 'cidr', 'api', 'android', 'ios', 'source_code', 'hardware'].includes(sa.asset_type) ? sa.asset_type : 'other',
            identifier: sa.asset_identifier,
            inScope: sa.in_scope !== false,
            eligibleForBounty: triState(sa.eligible_for_bounty),
            maxSeverity: normScopeSeverity(sa.max_severity),
            instruction: sa.instruction ?? '',
          };
        });
        program.scopesSyncedAt = new Date();
      } catch (err) {
        logger.debug({ err: err.message }, 'scope sync failed for a program');
      }
      await program.save();
      synced += 1;
    }
    if (!data.links?.next || (data.data ?? []).length < 100) break;
    page += 1;
    if (page > 20) break; // sanity cap
  }
  // Reports.
  let reportPage = 1;
  for (;;) {
    const data = await platformFetch(config.HACKERONE_API_BASE, 'hackers/me/reports', {
      auth: hackerOneAuth(await getCredentials(userId, 'hackerone')),
      query: { 'page[number]': reportPage, 'page[size]': 100 },
    });
    for (const item of data.data ?? []) {
      const a = item.attributes ?? {};
      const program = await ArmoryProgram.findOne({ userId, platform: 'hackerone', handle: a.program?.data?.attributes?.handle }).lean().catch(() => null);
      await ArmoryReport.findOneAndUpdate(
        { userId, platform: 'hackerone', platformReportId: String(item.id) },
        {
          $set: {
            programId: program?._id ?? null,
            programName: a.program?.data?.attributes?.name ?? '',
            title: a.title ?? '',
            state: ['new', 'triaged', 'needs-more-info', 'resolved', 'duplicate', 'informative', 'not-applicable', 'spam'].includes(a.state) ? a.state : 'new',
            severity: normSeverity(a.severity_rating),
            bounty: a.bounty_amount ? { amount: Math.round(Number(a.bounty_amount) * 100), currency: a.bounty_currency ?? 'USD' } : null,
            url: a.url ?? null,
            submittedAt: a.created_at ? new Date(a.created_at) : null,
          },
        },
        { upsert: true },
      );
    }
    if (!data.links?.next || (data.data ?? []).length < 100) break;
    reportPage += 1;
    if (reportPage > 20) break;
  }
  return synced;
}

async function syncBugcrowd(userId) {
  const auth = bugcrowdAuth(await getCredentials(userId, 'bugcrowd'));
  let offset = 0;
  let synced = 0;
  for (;;) {
    const data = await platformFetch(config.BUGCROWD_API_BASE, 'engagements', { auth, query: { limit: 100, offset } });
    const items = data.data ?? [];
    for (const item of items) {
      const a = item.attributes ?? {};
      const program = await ArmoryProgram.findOneAndUpdate(
        { userId, platform: 'bugcrowd', platformProgramId: String(item.id) },
        {
          $set: {
            handle: a.code ?? String(item.id),
            name: a.name ?? '',
            url: a.brief_url ?? null,
            state: 'public',
            submissionState: a.submission_state ?? 'open',
            offersBounties: triState(a.bounty),
          },
        },
        { upsert: true, new: true },
      );
      try {
        const scope = await platformFetch(config.BUGCROWD_API_BASE, `engagements/${item.id}/scope`, { auth });
        program.scopes = (scope.data ?? []).map((s) => {
          const sa = s.attributes ?? {};
          return {
            id: String(s.id),
            assetType: 'other',
            identifier: sa.target ?? '',
            inScope: sa.in_scope !== false,
            eligibleForBounty: triState(sa.eligible_for_bounty),
            maxSeverity: normScopeSeverity(sa.max_severity),
            instruction: sa.instruction ?? '',
          };
        });
        program.scopesSyncedAt = new Date();
        await program.save();
      } catch (err) {
        logger.debug({ err: err.message }, 'bugcrowd scope sync failed');
      }
      synced += 1;
    }
    if (!data.pagination?.has_more) break;
    offset += items.length;
    if (offset > 2000) break;
  }
  // Submissions.
  let subOffset = 0;
  for (;;) {
    const data = await platformFetch(config.BUGCROWD_API_BASE, 'submissions', { auth, query: { limit: 100, offset: subOffset } });
    const items = data.data ?? [];
    for (const item of items) {
      const a = item.attributes ?? {};
      await ArmoryReport.findOneAndUpdate(
        { userId, platform: 'bugcrowd', platformReportId: String(item.id) },
        {
          $set: {
            programName: a.engagement_name ?? '',
            title: a.title ?? '',
            state: ['new', 'triaged', 'needs-more-info', 'resolved', 'duplicate', 'informative', 'not-applicable', 'spam'].includes(a.state) ? a.state : 'new',
            severity: normSeverity(a.severity),
            bounty: a.bounty_amount ? { amount: Math.round(Number(a.bounty_amount) * 100), currency: a.bounty_currency ?? 'USD' } : null,
            url: a.url ?? null,
            submittedAt: a.submitted_at ? new Date(a.submitted_at) : null,
          },
        },
        { upsert: true },
      );
    }
    if (!data.pagination?.has_more) break;
    subOffset += items.length;
    if (subOffset > 2000) break;
  }
  return synced;
}

export async function syncPlatform(userId, platform) {
  const count = platform === 'hackerone' ? await syncHackerOne(userId) : await syncBugcrowd(userId);
  await ArmoryCredential.updateOne({ userId, platform }, { $set: { lastSyncedAt: new Date(), status: 'connected', lastError: null } });
  return count;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Internal only: decrypted credentials. Never call from a route handler directly. */
export async function getCredentials(userId, platform) {
  const doc = await ArmoryCredential.findOne({ userId, platform });
  if (!doc) throw errors.conflict('That platform is not linked', 'not_connected');
  return decryptJson(doc.toObject());
}

export function toPlatform(userId, def, cred) {
  return {
    id: def.id,
    name: def.name,
    description: def.description,
    website: def.website,
    availability: def.availability,
    tokenUrl: def.tokenUrl,
    credentialFields: def.credentialFields,
    status: cred ? cred.status : 'disconnected',
    account: cred?.accountHandle ? { handle: cred.accountHandle } : null,
    maskedKey: cred?.maskedKey ?? null,
    connectedAt: cred?.connectedAt?.toISOString() ?? null,
    lastSyncedAt: cred?.lastSyncedAt?.toISOString() ?? null,
    lastError: cred?.lastError ?? null,
    counts: cred ? undefined : null,
  };
}

export async function listPlatforms(userId) {
  const [creds, logins] = await Promise.all([ArmoryCredential.find({ userId }).lean(), PlatformLogin.find({ userId }, { platform: 1, maskedUsername: 1, createdAt: 1 }).lean()]);
  const items = [];
  for (const def of PLATFORMS) {
    const cred = creds.find((c) => c.platform === def.id);
    const platform = toPlatform(userId, def, cred);
    if (def.login) {
      const l = logins.find((x) => x.platform === def.id);
      // Agent logins need a headless browser on the server; until then: "Coming soon"
      platform.login = { supported: true, saved: Boolean(l), username: l?.maskedUsername ?? null, savedAt: l?.createdAt?.toISOString?.() ?? null, agentLogin: loginBrowserAvailable() ? 'available' : 'coming_soon' };
    }
    if (cred) {
      const [programs, reports] = await Promise.all([
        ArmoryProgram.countDocuments({ userId, platform: def.id }),
        ArmoryReport.countDocuments({ userId, platform: def.id }),
      ]);
      platform.counts = { programs, reports };
    }
    items.push(platform);
  }
  return { items };
}

/**
 * Using a saved login needs a headless browser driven on the server. There is
 * none yet (the 1 GB VM has no browser sandbox), so agent logins are
 * "Coming soon"; saving / removing the login already works.
 */
export function loginBrowserAvailable() {
  return false;
}

const maskUsername = (u) => {
  const s = String(u ?? '').trim();
  const [name, domain] = s.split('@');
  const head = name.slice(0, 2);
  return domain ? `${head}${'•'.repeat(Math.max(2, name.length - 2))}@${domain}` : `${head}${'•'.repeat(Math.max(2, s.length - 2))}`;
};

/** Saves (or replaces) the optional username + password. Nothing is verified or used now. */
export async function savePlatformLogin(userId, platform, { username, password }) {
  const def = platformDef(platform);
  if (!def.login) throw errors.validation(`${def.name} has no username + password option`, { field: 'platform' });
  const u = String(username ?? '').trim();
  const pw = String(password ?? '');
  if (!u) throw errors.validation('Username or email is required', { field: 'username' });
  if (!pw) throw errors.validation('Password is required', { field: 'password' });
  const encrypted = encryptJson({ username: u, password: pw });
  await PlatformLogin.findOneAndUpdate({ userId, platform }, { $set: { ...encrypted, maskedUsername: maskUsername(u) } }, { upsert: true, new: true });
  return { saved: true, username: maskUsername(u) };
}

export async function deletePlatformLogin(userId, platform) {
  platformDef(platform);
  await PlatformLogin.deleteOne({ userId, platform });
}

/** Internal only (agent tool, at the moment of use). Never from a route. */
export async function platformLoginSecret(userId, platform) {
  const doc = await PlatformLogin.findOne({ userId, platform });
  if (!doc) return null;
  return decryptJson(doc.toObject());
}

export async function connectPlatform(userId, platform, credentials) {
  const def = platformDef(platform);
  if (def.availability === 'coming_soon') throw errors.conflict(`${def.name} is not available yet`, 'not_available');
  for (const field of def.credentialFields) {
    if (!credentials?.[field.key] || typeof credentials[field.key] !== 'string') {
      throw errors.validation(`${field.label} is required`, { field: field.key });
    }
  }
  // Verify against the platform first; store nothing until it accepts the token.
  await verifyCredentials(platform, credentials);
  const secretValue = platform === 'hackerone' ? credentials.token : credentials.token;
  const maskedKey = maskSecret(secretValue);
  const encrypted = encryptJson(credentials);
  const doc = await ArmoryCredential.findOneAndUpdate(
    { userId, platform },
    { $set: { ...encrypted, maskedKey, accountHandle: credentials.username ?? null, status: 'connected', lastError: null, connectedAt: new Date(), lastSyncedAt: null } },
    { upsert: true, new: true },
  );
  // Best-effort sync; a sync failure must not fail the connect. Then wake any hunt
  // that was waiting on a "Connect <platform>" card (after the sync, so its programs are there).
  syncPlatform(userId, platform)
    .catch((err) => logger.warn({ err: err.message }, 'armory sync failed after connect'))
    .finally(() => import('./connectCards.js').then(({ resolveConnectCards }) => resolveConnectCards(String(userId), platform)).catch(() => {}));
  return toPlatform(userId, def, doc.toObject());
}

export async function testPlatform(userId, platform) {
  const def = platformDef(platform);
  const creds = await getCredentials(userId, platform).catch(() => null);
  if (!creds) throw errors.conflict('That platform is not linked', 'not_connected');
  try {
    await verifyCredentials(platform, creds);
    await ArmoryCredential.updateOne({ userId, platform }, { $set: { status: 'connected', lastError: null, lastSyncedAt: new Date() } });
    syncPlatform(userId, platform).catch(() => {});
  } catch (err) {
    await ArmoryCredential.updateOne({ userId, platform }, { $set: { status: 'error', lastError: { code: err.code ?? 'platform_unreachable', message: err.message } } });
    throw err;
  }
  const doc = await ArmoryCredential.findOne({ userId, platform }).lean();
  return toPlatform(userId, def, doc);
}

export async function disconnectPlatform(userId, platform) {
  platformDef(platform);
  await ArmoryCredential.deleteOne({ userId, platform });
  await ArmoryProgram.deleteMany({ userId, platform });
  await ArmoryReport.deleteMany({ userId, platform });
}

function toProgram(p) {
  const scopes = p.scopes ?? [];
  return {
    id: String(p._id),
    platform: p.platform,
    handle: p.handle,
    name: p.name,
    url: p.url,
    state: p.state,
    submissionState: p.submissionState,
    offersBounties: typeof p.offersBounties === 'boolean' ? p.offersBounties : null,
    bountyRange: p.bountyRange ?? null,
    scopeCounts: { inScope: scopes.filter((s) => s.inScope).length, outOfScope: scopes.filter((s) => !s.inScope).length },
    updatedAt: p.updatedAt?.toISOString() ?? null,
  };
}

/**
 * Cursor position for the program/report lists: `<ISO date>|<_id>`,
 * newest first, with an empty date for legacy rows that carry no
 * updatedAt (they sort after every dated row). The position is applied
 * in the database query with _id as the tiebreak in both sort and
 * filter — one platform sync stamps many rows with the same updatedAt,
 * and sorting by updatedAt alone returned those ties in _id-ascending
 * index order, so the cursor re-served rows it had already shown and
 * pagination looped. A page also costs one page of rows now, however
 * many programs/reports are synced. A tampered cursor is a validation
 * error, never a silent first page.
 */
function cursorPosition(cursor) {
  if (!cursor) return null;
  const after = decodeCursor(cursor);
  const sep = typeof after === 'string' ? after.lastIndexOf('|') : -1;
  const datePart = sep >= 0 ? after.slice(0, sep) : null;
  const at = datePart ? new Date(datePart) : null;
  const id = sep >= 0 ? after.slice(sep + 1) : '';
  if (sep < 0 || (at && Number.isNaN(at.getTime())) || !/^[a-f0-9]{24}$/i.test(id)) {
    throw errors.validation('Invalid cursor', { field: 'cursor' });
  }
  return { at, id: new Types.ObjectId(id) };
}

// Rows strictly after the cursor position in (updatedAt desc, _id desc)
// order. { updatedAt: null } also matches rows missing the field.
const afterCursor = (pos) => (pos.at
  ? { $or: [{ updatedAt: { $lt: pos.at } }, { updatedAt: pos.at, _id: { $lt: pos.id } }, { updatedAt: null }] }
  : { updatedAt: null, _id: { $lt: pos.id } });

async function pageList(Model, userId, { platform, cursor, limit }) {
  const size = parseLimit(limit);
  const pos = cursorPosition(cursor);
  const filter = { userId };
  if (platform) filter.platform = platform;
  const query = pos ? { $and: [filter, afterCursor(pos)] } : filter;
  // One extra row tells us whether a next page exists.
  const rows = await Model.find(query).sort({ updatedAt: -1, _id: -1 }).limit(size + 1).lean();
  const items = rows.slice(0, size);
  const last = items[items.length - 1];
  return {
    items,
    nextCursor: rows.length > size
      ? encodeCursor(`${last.updatedAt?.toISOString() ?? ''}|${last._id}`)
      : null,
  };
}

export async function listPrograms(userId, { platform, cursor, limit }) {
  const page = await pageList(ArmoryProgram, userId, { platform, cursor, limit });
  return { items: page.items.map(toProgram), nextCursor: page.nextCursor };
}

export async function getProgram(userId, programId) {
  const p = await ArmoryProgram.findOne({ _id: programId, userId }).lean();
  if (!p) throw errors.notFound('Program');
  return {
    ...toProgram(p),
    scopes: (p.scopes ?? []).map((s) => ({ id: s.id, assetType: s.assetType, identifier: s.identifier, inScope: s.inScope, eligibleForBounty: typeof s.eligibleForBounty === 'boolean' ? s.eligibleForBounty : null, maxSeverity: normScopeSeverity(s.maxSeverity), instruction: s.instruction ?? '' })),
    policy: p.policy ?? '',
  };
}

function toReport(r) {
  return {
    id: String(r._id),
    platform: r.platform,
    programId: r.programId ? String(r.programId) : null,
    programName: r.programName ?? '',
    title: r.title,
    state: r.state,
    severity: r.severity,
    bounty: r.bounty ?? null,
    url: r.url ?? null,
    submittedAt: r.submittedAt?.toISOString() ?? null,
    updatedAt: r.updatedAt?.toISOString() ?? null,
  };
}

export async function listReports(userId, { platform, cursor, limit }) {
  const page = await pageList(ArmoryReport, userId, { platform, cursor, limit });
  return { items: page.items.map(toReport), nextCursor: page.nextCursor };
}

export async function getReport(userId, reportId) {
  const r = await ArmoryReport.findOne({ _id: reportId, userId }).lean();
  if (!r) throw errors.notFound('Report');
  return { ...toReport(r), summary: r.summary ?? null };
}
