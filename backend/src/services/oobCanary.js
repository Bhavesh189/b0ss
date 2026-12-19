/**
 * OOB canary (non-stop cycle, original B0SS code).
 *
 * Blind bugs (SSRF, XXE, blind XSS, command injection with no output
 * channel) need an out-of-band signal: "did the target fetch a URL
 * only this payload knew?" The playbook used to say "inject a curl to
 * a URL you control" — but B0SS controlled no such URL, so blind
 * classes were unconfirmable. Now it does:
 *
 *  - `createCanary` mints an unguessable token URL on B0SS's own API
 *    origin (PUBLIC_API_URL + /canary/<token>). The hunter embeds it
 *    in a payload sent to the IN-SCOPE target through the normal
 *    scope-checked tools; the canary host itself is never a target.
 *  - The receiver route records hits: time, method, path suffix,
 *    query KEYS (never values), truncated user-agent, and a keyed
 *    hash of the source IP (enough to tell "target server" from
 *    "my own browser", never a raw address book).
 *  - Only the token's SHA-256 is stored, so a data leak does not hand
 *    out live canary URLs. Canaries expire (7 days), are capped per
 *    user and per hunt, and hits are capped per canary — the receiver
 *    is unauthenticated by necessity, so it must be boring to abuse:
 *    no body is read, the response is a fixed tiny JSON, unknown
 *    tokens get the same response as known ones (no oracle).
 *
 * A hit is strong evidence the payload executed/fetched — it is still
 * not a confirmed finding on its own: correlate timing/label, rule
 * out your own fetch, then verify_finding with the bound retest.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { config } from '../config/env.js';
import { errors } from '../lib/errors.js';
import { getStore } from '../storage/userData.js';

export const CANARY_LIMITS = Object.freeze({
  ttlMs: 7 * 24 * 3600 * 1000,
  maxPerUser: 20,
  maxHitsPerCanary: 50,
  labelMax: 80,
});

const registryFile = () => path.join(getStore().systemRoot(), 'canaries.json');
const tokenHash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

async function readRegistry() {
  const doc = await getStore().readJsonGuarded(registryFile(), { items: [] }, {
    validate: (d) => Boolean(d && Array.isArray(d.items)),
  });
  return doc.items;
}

async function mutateRegistry(fn) {
  const file = registryFile();
  return getStore().withLock(file, async () => {
    const items = await readRegistry();
    const out = fn(items);
    await getStore().writeJsonFile(file, { items });
    return out;
  });
}

const pruneExpired = (items, now) => items.filter((c) => c.expiresAt > now);

export function canaryUrl(token) {
  const base = String(config.PUBLIC_API_URL ?? '').replace(/\/$/, '');
  return `${base}/canary/${token}`;
}

/** Mint a canary for one hunt. Returns the URL once; only its hash is kept. */
export async function createCanary(userId, chatId, { label = '', now = Date.now() } = {}) {
  const cleanLabel = String(label ?? '').slice(0, CANARY_LIMITS.labelMax);
  const token = crypto.randomBytes(24).toString('base64url');
  const record = {
    id: tokenHash(token),
    userId: String(userId), chatId: chatId ? String(chatId) : null,
    label: cleanLabel, createdAt: now, expiresAt: now + CANARY_LIMITS.ttlMs,
    hits: [],
  };
  await mutateRegistry((items) => {
    const alive = pruneExpired(items, now);
    const mine = alive.filter((c) => c.userId === String(userId));
    if (mine.length >= CANARY_LIMITS.maxPerUser) {
      throw errors.validation(`Canary cap reached (${CANARY_LIMITS.maxPerUser} live canaries) — let old ones expire or check existing labels first`);
    }
    items.length = 0;
    items.push(...alive, record);
  });
  return {
    url: canaryUrl(token), label: cleanLabel,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(record.expiresAt).toISOString(),
    note: 'Embed this URL in a payload to the in-scope target (SSRF/XXE/blind-XSS/command probes). Then oob_canary action=check. A hit proves something fetched it — correlate label/timing and rule out your own fetch before claiming.',
  };
}

/**
 * Record one receiver hit. Returns true when the token was known —
 * the route answers identically either way (no token oracle).
 */
export async function recordCanaryHit(token, {
  method = 'GET', suffix = '', queryKeys = [], userAgent = '', sourceIp = '', now = Date.now(),
} = {}) {
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(String(token ?? ''))) return false;
  const id = tokenHash(token);
  // Unknown/expired tokens cost a read, never a write. This receiver is
  // unauthenticated, so rewriting (lock + tmp + fsync + rename) the whole
  // registry for every junk token would let anyone churn the VM's disk
  // and queue real hits behind junk writes. The pre-check needs no lock:
  // a canary URL is disclosed only after createCanary has written it, so
  // a genuine hit can never race ahead of the mint. Expired rows linger
  // until the next create/known hit prunes them; listCanaries already
  // filters them out, and the locked path below re-checks expiry.
  const existing = await readRegistry().catch(() => null);
  if (!existing?.some((c) => c.id === id && c.expiresAt > now)) return false;
  let known = false;
  await mutateRegistry((items) => {
    const alive = pruneExpired(items, now);
    const canary = alive.find((c) => c.id === id);
    if (canary) {
      known = true;
      canary.hits.push({
        at: new Date(now).toISOString(),
        method: String(method).toUpperCase().slice(0, 10),
        suffix: String(suffix ?? '').slice(0, 160),
        queryKeys: (Array.isArray(queryKeys) ? queryKeys : []).slice(0, 20)
          .map((k) => String(k).slice(0, 60)),
        userAgent: String(userAgent ?? '').slice(0, 160),
        // Keyed hash: same source = same tag, raw IP never stored.
        sourceTag: sourceIp
          ? crypto.createHmac('sha256', config.URL_SIGNING_SECRET || 'b0ss-canary')
            .update(String(sourceIp)).digest('hex').slice(0, 12)
          : null,
      });
      if (canary.hits.length > CANARY_LIMITS.maxHitsPerCanary) {
        canary.hits = canary.hits.slice(-CANARY_LIMITS.maxHitsPerCanary);
      }
    }
    items.length = 0;
    items.push(...alive);
  }).catch(() => { /* receiver must never 500 on storage trouble */ });
  return known;
}

/** This hunt's canaries + hits (owner-scoped; labels, never tokens). */
export async function listCanaries(userId, chatId, { label = null, now = Date.now() } = {}) {
  const items = pruneExpired(await readRegistry(), now)
    .filter((c) => c.userId === String(userId) && (!chatId || c.chatId === String(chatId)))
    .filter((c) => !label || c.label === String(label).slice(0, CANARY_LIMITS.labelMax));
  return items.map((c) => ({
    label: c.label,
    createdAt: new Date(c.createdAt).toISOString(),
    expiresAt: new Date(c.expiresAt).toISOString(),
    hitCount: c.hits.length,
    hits: c.hits,
  }));
}
