/**
 * Brakes — the utilities that keep a hunt polite, cheap and un-poisoned
 * (architecture upgrade). Four independent pieces, all original B0SS code:
 *
 *  1. Untrusted-output framing: tool output that came from a target (HTML,
 *     JS, search results, headers…) is wrapped in nonce-tagged delimiters so
 *     the model can tell data from instructions, and so target text cannot
 *     forge the closing delimiter (the nonce is random per wrap and any
 *     marker-like text inside is neutralised).
 *  2. Noise governor: per-host token bucket + exponential backoff on
 *     429/403, so B0SS never hammers a program target. State is snapshot-able
 *     so it can persist per hunt.
 *  3. Duplicate tool-call cache: identical (tool, args) calls inside a hunt
 *     return the settled result instead of re-hitting the target. Only
 *     read-only tools are cacheable by default; state-changing calls never are.
 *  4. Scope deny / redirect helpers: pure deny-rule matching (host, wildcard,
 *     path prefix, method) plus a fetch wrapper that scope-checks EVERY
 *     redirect hop before following it — closing the gap where a redirect
 *     could walk out of scope.
 *
 * Integration contract for the agent loop (worker 2):
 *   transcript.push({ role:'tool', content: frameUntrusted(resultText, { source: toolName }) })
 *   const gate = governor.acquire(host); if (!gate.allowed) wait/skip
 *   governor.recordResponse(host, status, { retryAfterMs })
 *   const hit = cache.get(name, args); if (hit) reuse; else run + cache.set(...)
 *   await scopeCheckedFetch(url, { assertScope, transport, governor })
 */
import { errors } from '../lib/errors.js';
import { canonicalHost, hashValue } from './huntGraph.js';
import { matchesDenyRef } from '../lib/scopeMatch.js';

// ---------------------------------------------------------------------------
// 1. Untrusted-output framing (lib/untrusted.js; re-exported for callers)
// ---------------------------------------------------------------------------

export { frameUntrusted, verifyFraming, untrustedFramingRule } from '../lib/untrusted.js';

// ---------------------------------------------------------------------------
// 2. Noise governor (per-host token bucket + backoff)
// ---------------------------------------------------------------------------

/** Safe tuning ranges (Cycle 24): config abuse can never widen the
 * aggregate rate past these bounds or disable the brake. Defaults are
 * the long-standing shared-governor values; clamping is total — any
 * env/admin input lands inside the range, never throws. */
export const GOVERNOR_CONFIG_RANGES = Object.freeze({
  capacity: Object.freeze({ min: 1, max: 120, fallback: 30 }),
  refillPerSec: Object.freeze({ min: 0.1, max: 20, fallback: 5 }),
  baseBackoffMs: Object.freeze({ min: 250, max: 120000, fallback: 5000 }),
  maxBackoffMs: Object.freeze({ min: 5000, max: 1800000, fallback: 300000 }),
  waitBudgetMs: Object.freeze({ min: 0, max: 30000, fallback: 3000 }),
});

export function clampGovernorConfig(input = {}, base = {}) {
  const out = {};
  for (const [key, range] of Object.entries(GOVERNOR_CONFIG_RANGES)) {
    const raw = input?.[key] ?? base?.[key];
    const n = Number(raw);
    out[key] = Number.isFinite(n)
      ? Math.min(range.max, Math.max(range.min, key === 'refillPerSec' ? n : Math.round(n)))
      : range.fallback;
  }
  if (out.maxBackoffMs < out.baseBackoffMs) out.maxBackoffMs = out.baseBackoffMs;
  return out;
}

const emptyGovernorStats = () => ({
  acquired: 0, deniedRate: 0, deniedBackoff: 0, deferrals: 0,
  responses429: 0, responses403: 0, responses503: 0, coalesced: 0,
  queueWaitMs: 0, queueWaitMaxMs: 0, waits: 0, lastStatus: null, lastEventAt: null,
});

export class NoiseGovernor {
  /**
   * capacity/refillPerSec: burst + steady rate per host, AGGREGATE across
   * every hunt/user sharing this governor (Cycle 18: one governor per
   * target host, not per user+chat, so N hunts cannot multiply the rate
   * against one target).
   * baseBackoffMs/maxBackoffMs: 429/403 penalty window, doubling per strike.
   * now/random injectable for deterministic tests. onChange(snapshot) fires
   * after a strike/clear/merge so the owner can persist backoff across a
   * restart; it must never throw into a tool call (guarded here).
   *
   * Race safety (Cycle 18): acquire() returns the strike `epoch` the
   * request started in. A 2xx from an older epoch (in flight while a 429
   * landed) never clears the newer strike/backoff, and parallel 429s from
   * one epoch coalesce into ONE strike instead of exponentiating. A 2xx
   * never clears an active backoff window at all. Callers that do not
   * thread the epoch keep the old sequential behaviour except that an
   * active backoff is still never cleared by a success.
   *
   * Fairness: acquire(host, cost, { owner }) additionally spends from a
   * per-owner sub-bucket. With one active owner it is the full bucket;
   * with k owners active on the host recently, each owner's burst cap and
   * refill share divide by k, so one user/hunt cannot drain the shared
   * refill stream and starve the others. The aggregate bucket still binds
   * first — fairness never widens the total rate against the target.
   */
  constructor({
    capacity = 10, refillPerSec = 2, baseBackoffMs = 5000, maxBackoffMs = 300000,
    waitBudgetMs = 3000,
    maxHosts = 200, now = () => Date.now(), random = () => Math.random(),
    onChange = null, onEvent = null, ownerWindowMs = 60000, maxOwnersPerHost = 50,
  } = {}) {
    // Constructor values are code-chosen (tests use capacity 0 / tiny
    // refill to exercise brakes); the bounded ranges bind the TUNING
    // surface only — configure(), env and admin settings clamp.
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.baseBackoffMs = baseBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.waitBudgetMs = waitBudgetMs;
    this.onEvent = onEvent;
    this.maxHosts = maxHosts;
    this.now = now;
    this.random = random;
    this.onChange = onChange;
    this.ownerWindowMs = ownerWindowMs;
    this.maxOwnersPerHost = maxOwnersPerHost;
    // host -> { tokens, updatedAt, strikes, blockedUntil, epoch, owners:Map }
    this.hosts = new Map();
  }

  #changed() {
    if (!this.onChange) return;
    try { this.onChange(this.snapshot()); } catch { /* persistence never breaks a hunt */ }
  }

  #state(host) {
    const key = canonicalHost(host) || String(host ?? '').toLowerCase();
    let state = this.hosts.get(key);
    if (!state) {
      if (this.hosts.size >= this.maxHosts) {
        // Evict the least-recently-used host rather than growing unbounded.
        // A host in active backoff is evicted last: forgetting a brake is
        // worse than forgetting a rate bucket.
        const now = this.now();
        const entries = [...this.hosts.entries()]
          .sort((a, b) => ((a[1].blockedUntil > now) - (b[1].blockedUntil > now))
            || (a[1].updatedAt - b[1].updatedAt));
        if (entries[0]) this.hosts.delete(entries[0][0]);
      }
      state = {
        tokens: this.capacity, updatedAt: this.now(), strikes: 0,
        blockedUntil: 0, epoch: 0, owners: new Map(), stats: emptyGovernorStats(),
      };
      this.hosts.set(key, state);
    }
    if (!(state.owners instanceof Map)) state.owners = new Map();
    if (!state.stats || typeof state.stats !== 'object') state.stats = emptyGovernorStats();
    const elapsedSec = Math.max(0, (this.now() - state.updatedAt) / 1000);
    state.tokens = Math.min(this.capacity, state.tokens + elapsedSec * this.refillPerSec);
    state.updatedAt = this.now();
    return { key, state };
  }

  /** Active owners on a host (seen inside the fairness window), pruned. */
  #activeOwners(state, now) {
    for (const [owner, o] of state.owners) {
      if (now - o.lastSeen > this.ownerWindowMs) state.owners.delete(owner);
    }
    return state.owners.size;
  }

  /** Bump aggregate + (when known) the acting owner's own counters.
   * Status for a non-admin owner shows ONLY their counters: aggregate
   * stats on a shared host would leak another tenant's activity. */
  #bump(state, owner, field, amount = 1) {
    state.stats[field] += amount;
    state.stats.lastEventAt = this.now();
    if (owner != null && String(owner) !== '') {
      const mine = state.owners.get(String(owner));
      if (mine) {
        if (!mine.stats) mine.stats = emptyGovernorStats();
        mine.stats[field] += amount;
        mine.stats.lastEventAt = this.now();
      }
    }
  }

  #event(host, kind, detail = {}) {
    if (!this.onEvent) return;
    try { this.onEvent({ host, kind, at: this.now(), ...detail }); } catch { /* observability never breaks a hunt */ }
  }

  /** Current bounded config (tuning surface read-back). */
  config() {
    return {
      capacity: this.capacity, refillPerSec: this.refillPerSec,
      baseBackoffMs: this.baseBackoffMs, maxBackoffMs: this.maxBackoffMs,
      waitBudgetMs: this.waitBudgetMs,
    };
  }

  /**
   * Apply bounded tuning live. Returns { before, after, clamped } —
   * values outside the safe ranges clamp, they never apply raw and
   * never disable the brake. Existing backoff windows are untouched
   * (tuning can never un-brake a host mid-strike).
   */
  configure(partial = {}) {
    const before = this.config();
    const after = clampGovernorConfig(partial, before);
    Object.assign(this, after);
    for (const state of this.hosts.values()) {
      state.tokens = Math.min(state.tokens, this.capacity);
    }
    this.#event(null, 'config', { before, after });
    this.#changed();
    return { before, after, clamped: JSON.stringify(after) !== JSON.stringify({ ...before, ...partial }) };
  }

  /**
   * Owner-safe governor status (Cycle 24). Only the requested hosts
   * (the caller's own hunt hosts) are exposed, as aggregate
   * tokens/backoff/strikes/epoch/counts. Other tenants are invisible:
   * no owner list, and activeOwners only for admin callers. Hosts with
   * no state read as a full bucket, never as another hunt's activity.
   */
  status({ hosts = [], admin = false, owner = null } = {}) {
    const now = this.now();
    const wanted = [...new Set((Array.isArray(hosts) ? hosts : [])
      .map((h) => canonicalHost(h) || String(h ?? '').toLowerCase()).filter(Boolean))].slice(0, 40);
    const rows = wanted.map((host) => {
      const existing = this.hosts.get(host);
      if (!existing) {
        return {
          host, tokens: this.capacity, capacity: this.capacity,
          refillPerSec: this.refillPerSec, strikes: 0, epoch: 0,
          backoffUntil: null, backoffRemainingMs: 0, braked: false,
          stats: emptyGovernorStats(),
        };
      }
      const { state } = this.#state(host);
      const remaining = Math.max(0, state.blockedUntil - now);
      return {
        host,
        tokens: Math.round(state.tokens * 100) / 100,
        capacity: this.capacity, refillPerSec: this.refillPerSec,
        strikes: state.strikes, epoch: state.epoch ?? 0,
        backoffUntil: remaining > 0 ? new Date(state.blockedUntil).toISOString() : null,
        backoffRemainingMs: remaining,
        braked: remaining > 0,
        // Non-admin owner sees only their own counters on a shared
        // host; braked/backoff/tokens stay (they bind this hunt too).
        stats: (!admin && owner != null && String(owner) !== '')
          ? { ...emptyGovernorStats(), ...(state.owners.get(String(owner))?.stats ?? {}) }
          : { ...emptyGovernorStats(), ...state.stats },
        ...(admin ? { activeOwners: this.#activeOwners(state, now) } : {}),
      };
    });
    return {
      config: this.config(),
      hosts: rows,
      totals: {
        hosts: rows.length,
        braked: rows.filter((r) => r.braked).length,
        deferrals: rows.reduce((sum, r) => sum + (r.stats.deferrals ?? 0), 0),
        deniedRate: rows.reduce((sum, r) => sum + (r.stats.deniedRate ?? 0), 0),
        deniedBackoff: rows.reduce((sum, r) => sum + (r.stats.deniedBackoff ?? 0), 0),
        responses429: rows.reduce((sum, r) => sum + (r.stats.responses429 ?? 0), 0),
        responses503: rows.reduce((sum, r) => sum + (r.stats.responses503 ?? 0), 0),
        queueWaitMs: rows.reduce((sum, r) => sum + (r.stats.queueWaitMs ?? 0), 0),
      },
    };
  }

  /**
   * Wait-budget decision (Cycle 24): a braked/rate-limited host waits
   * only inside the per-hunt wait budget; past it the caller DEFERS
   * (supervisor runAfter, other hosts proceed) instead of stalling.
   * Pure decision over one acquire() — fairness/aggregate unchanged.
   */
  acquireWithWaitBudget(host, cost = 1, { owner = null, waitBudgetMs = null } = {}) {
    const budget = clampGovernorConfig(
      { waitBudgetMs: waitBudgetMs ?? this.waitBudgetMs }, this.config(),
    ).waitBudgetMs;
    const gate = this.acquire(host, cost, { owner });
    if (gate.allowed) return { ...gate, action: 'proceed', waitBudgetMs: budget };
    if (gate.retryAfterMs <= budget) {
      return { ...gate, action: 'wait', waitMs: gate.retryAfterMs, waitBudgetMs: budget };
    }
    const { key, state } = this.#state(host);
    this.#bump(state, owner, 'deferrals');
    this.#event(key, 'deferral', { reason: gate.reason, retryAfterMs: gate.retryAfterMs, strikes: state.strikes, epoch: state.epoch });
    return { ...gate, action: 'defer', defer: true, waitBudgetMs: budget };
  }

  /** Record an actual queue wait the caller slept through. */
  recordWait(host, waitMs, { owner = null } = {}) {
    const { state } = this.#state(host);
    const ms = Math.max(0, Math.min(60000, Math.round(Number(waitMs) || 0)));
    this.#bump(state, owner, 'waits');
    this.#bump(state, owner, 'queueWaitMs', ms);
    state.stats.queueWaitMaxMs = Math.max(state.stats.queueWaitMaxMs, ms);
    const mine = owner != null ? state.owners.get(String(owner)) : null;
    if (mine?.stats) mine.stats.queueWaitMaxMs = Math.max(mine.stats.queueWaitMaxMs, ms);
    return { ...state.stats };
  }

  /** Try to spend `cost` tokens for a host. Never blocks; caller waits. */
  acquire(host, cost = 1, { owner = null } = {}) {
    const { state } = this.#state(host);
    const now = this.now();
    const epoch = state.epoch;
    if (state.blockedUntil > now) {
      this.#bump(state, owner, 'deniedBackoff');
      return { allowed: false, reason: 'backoff', retryAfterMs: state.blockedUntil - now, tokens: state.tokens, epoch };
    }
    if (state.tokens < cost) {
      this.#bump(state, owner, 'deniedRate');
      const retryAfterMs = Math.ceil(((cost - state.tokens) / this.refillPerSec) * 1000);
      return { allowed: false, reason: 'rate', retryAfterMs, tokens: state.tokens, epoch };
    }
    if (owner != null && String(owner) !== '') {
      const ownerKey = String(owner);
      let mine = state.owners.get(ownerKey);
      if (!mine) {
        if (state.owners.size >= this.maxOwnersPerHost) this.#activeOwners(state, now);
        if (state.owners.size >= this.maxOwnersPerHost) {
          const oldest = [...state.owners.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0];
          if (oldest) state.owners.delete(oldest[0]);
        }
        mine = { tokens: this.capacity, updatedAt: now, lastSeen: now, stats: emptyGovernorStats() };
        state.owners.set(ownerKey, mine);
      }
      mine.lastSeen = now;
      const active = Math.max(1, this.#activeOwners(state, now));
      const shareCap = Math.max(1, Math.ceil(this.capacity / active));
      const shareRefill = this.refillPerSec / active;
      const elapsedSec = Math.max(0, (now - mine.updatedAt) / 1000);
      mine.tokens = Math.min(shareCap, mine.tokens + elapsedSec * shareRefill);
      mine.updatedAt = now;
      if (mine.tokens < cost) {
        this.#bump(state, owner, 'deniedRate');
        const retryAfterMs = Math.ceil(((cost - mine.tokens) / shareRefill) * 1000);
        return {
          allowed: false, reason: 'rate', retryAfterMs, tokens: state.tokens,
          epoch, fairness: true, activeOwners: active,
        };
      }
      mine.tokens -= cost;
    }
    state.tokens -= cost;
    this.#bump(state, owner, 'acquired');
    return { allowed: true, reason: null, retryAfterMs: 0, tokens: state.tokens, epoch };
  }

  /**
   * Feed a response status back in. 429/403 (and 503 with Retry-After) start
   * a backoff window; success clears strikes only when it belongs to the
   * current epoch and no backoff is active (see class note). Returns the
   * penalty applied.
   */
  recordResponse(host, status, { retryAfterMs = null, epoch = null, owner = null } = {}) {
    const { key, state } = this.#state(host);
    const now = this.now();
    const stale = epoch != null && Number(epoch) < state.epoch;
    // Retry-After is target-controlled (Cycle 24 spoofing guard): a
    // hostile/buggy target cannot park a host for a year — the header
    // is capped at maxBackoffMs before it ever shapes the penalty.
    const cappedRetryAfterMs = retryAfterMs == null
      ? null
      : Math.min(this.maxBackoffMs, Math.max(0, Number(retryAfterMs) || 0));
    if (status === 429 || status === 403 || (status === 503 && cappedRetryAfterMs)) {
      state.stats.lastStatus = status;
      if (status === 429) this.#bump(state, owner, 'responses429');
      if (status === 403) this.#bump(state, owner, 'responses403');
      if (status === 503) this.#bump(state, owner, 'responses503');
      if (stale) {
        this.#bump(state, owner, 'coalesced');
        // A parallel request from the pre-strike epoch also got braked:
        // the strike already counted; never exponentiate one burst, and
        // never shorten the window a fresher strike set.
        return {
          backedOff: true, coalesced: true,
          retryAfterMs: Math.max(0, state.blockedUntil - now), strikes: state.strikes,
        };
      }
      state.strikes += 1;
      state.epoch += 1;
      const exponential = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** (state.strikes - 1));
      const jitter = Math.floor(this.random() * Math.min(1000, exponential * 0.1));
      const penalty = Math.min(this.maxBackoffMs, Math.max(cappedRetryAfterMs ?? 0, exponential + jitter));
      state.blockedUntil = Math.max(state.blockedUntil, now + penalty);
      state.tokens = 0;
      for (const o of state.owners.values()) o.tokens = 0;
      this.#event(key, 'backoff', {
        status, retryAfterMs: penalty, strikes: state.strikes, epoch: state.epoch,
        retryAfterCapped: retryAfterMs != null && Number(retryAfterMs) > this.maxBackoffMs,
      });
      this.#changed();
      return { backedOff: true, retryAfterMs: penalty, strikes: state.strikes };
    }
    if (status >= 200 && status < 400) {
      // A success in flight while a 429 landed (stale epoch), or any
      // success during an active backoff, must not clear the brake —
      // that race let parallel hunts resume hammering a braked host.
      if (!stale && state.blockedUntil <= now && state.strikes > 0) {
        state.strikes = 0;
        state.blockedUntil = 0;
        // Bump the epoch so a persisted/checkpoint snapshot from before
        // the clear is recognisably stale and cannot resurrect strikes
        // on merge (restart / another process).
        state.epoch += 1;
        this.#changed();
      }
    }
    return { backedOff: false, retryAfterMs: 0, strikes: state.strikes };
  }

  /** Serializable state (persist so backoff survives a restart). */
  snapshot() {
    return {
      capacity: this.capacity, refillPerSec: this.refillPerSec,
      baseBackoffMs: this.baseBackoffMs, maxBackoffMs: this.maxBackoffMs,
      waitBudgetMs: this.waitBudgetMs,
      hosts: Object.fromEntries([...this.hosts.entries()].map(([h, s]) => [h, {
        tokens: s.tokens, updatedAt: s.updatedAt, strikes: s.strikes,
        blockedUntil: s.blockedUntil, epoch: s.epoch ?? 0,
        stats: { ...emptyGovernorStats(), ...(s.stats ?? {}) },
      }])),
    };
  }

  /**
   * Merge a snapshot (checkpoint restore / persisted file / another
   * process) into this governor without ever weakening a brake: strikes,
   * epoch and blockedUntil take the max, tokens the min. Returns hosts
   * merged. Fires onChange when anything actually changed.
   */
  mergeSnapshot(snapshot) {
    let merged = 0;
    let changed = false;
    for (const [host, incoming] of Object.entries(snapshot?.hosts ?? {}).slice(0, this.maxHosts)) {
      if (!incoming || typeof incoming !== 'object') continue;
      const { state } = this.#state(host);
      const incomingEpoch = Math.max(0, Math.floor(Number(incoming.epoch) || 0));
      // A snapshot from an older epoch is stale (e.g. a checkpoint taken
      // before a strike, or the persisted file before a clear): it must
      // neither un-brake nor resurrect cleared strikes.
      if (incomingEpoch < state.epoch) continue;
      const before = `${state.strikes}|${state.blockedUntil}|${state.epoch}|${state.tokens}`;
      if (incomingEpoch > state.epoch) {
        // Newer epoch wins outright (another process struck/cleared).
        state.strikes = Math.max(0, Math.floor(Number(incoming.strikes) || 0));
        state.blockedUntil = Number(incoming.blockedUntil) || 0;
      } else {
        state.strikes = Math.max(state.strikes, Math.max(0, Math.floor(Number(incoming.strikes) || 0)));
        state.blockedUntil = Math.max(state.blockedUntil, Number(incoming.blockedUntil) || 0);
      }
      state.epoch = incomingEpoch;
      if (incoming.stats && typeof incoming.stats === 'object') {
        for (const k of Object.keys(emptyGovernorStats())) {
          const v = Number(incoming.stats[k]);
          if (Number.isFinite(v)) state.stats[k] = Math.max(state.stats[k] ?? 0, v);
        }
        if (incoming.stats.lastStatus != null) state.stats.lastStatus = incoming.stats.lastStatus;
      }
      if (Number.isFinite(Number(incoming.tokens))) {
        state.tokens = Math.min(state.tokens, Math.max(0, Number(incoming.tokens)));
      }
      merged += 1;
      if (`${state.strikes}|${state.blockedUntil}|${state.epoch}|${state.tokens}` !== before) changed = true;
    }
    if (changed) this.#changed();
    return merged;
  }

  static restore(snapshot, opts = {}) {
    const governor = new NoiseGovernor({
      capacity: snapshot?.capacity ?? opts.capacity,
      refillPerSec: snapshot?.refillPerSec ?? opts.refillPerSec,
      ...opts,
    });
    for (const [host, state] of Object.entries(snapshot?.hosts ?? {}).slice(0, governor.maxHosts)) {
      governor.hosts.set(host, {
        tokens: Number(state.tokens) || 0,
        updatedAt: Number(state.updatedAt) || governor.now(),
        strikes: Number(state.strikes) || 0,
        blockedUntil: Number(state.blockedUntil) || 0,
        epoch: Number(state.epoch) || 0,
        owners: new Map(),
        stats: { ...emptyGovernorStats(), ...(state.stats ?? {}) },
      });
    }
    return governor;
  }
}

/** Parse a Retry-After header (seconds or HTTP date) to ms, or null. */
/** Absolute Retry-After ceiling (30 min): target headers never park longer. */
export const RETRY_AFTER_CAP_MS = 1800000;

export function parseRetryAfterMs(value, now = Date.now()) {
  if (value == null) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(RETRY_AFTER_CAP_MS, Math.round(seconds * 1000));
  }
  const date = Date.parse(String(value));
  return Number.isNaN(date) ? null : Math.min(RETRY_AFTER_CAP_MS, Math.max(0, date - now));
}

// ---------------------------------------------------------------------------
// 3. Duplicate tool-call cache
// ---------------------------------------------------------------------------

/** Tools whose identical repeat can safely reuse the settled result. */
export const CACHEABLE_TOOLS = new Set([
  'http_probe', 'dns_lookup', 'tls_check', 'subdomain_enum', 'wayback_urls',
  'github_recon', 'analyze_js', 'discover_params', 'discover_api', 'get_playbook', 'web_search',
]);

export function isCacheableCall(name, args = {}) {
  if (CACHEABLE_TOOLS.has(name)) return true;
  // http_fetch only when it cannot change state.
  if (name === 'http_fetch') return ['GET', 'HEAD', 'OPTIONS'].includes(String(args.method ?? 'GET').toUpperCase());
  return false;
}

export class ToolCallCache {
  constructor({ maxEntries = 200, ttlMs = 30 * 60 * 1000, maxResultBytes = 65536, now = () => Date.now() } = {}) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.maxResultBytes = maxResultBytes;
    this.now = now;
    this.entries = new Map(); // key -> { result, at } (insertion order = LRU)
    this.stats = { hits: 0, misses: 0, stores: 0, refused: 0 };
  }

  keyFor(name, args = {}) {
    return `${name}:${hashValue(args).slice(0, 32)}`;
  }

  get(name, args = {}) {
    if (!isCacheableCall(name, args)) return null;
    const key = this.keyFor(name, args);
    const entry = this.entries.get(key);
    if (!entry || this.now() - entry.at > this.ttlMs) {
      if (entry) this.entries.delete(key);
      this.stats.misses += 1;
      return null;
    }
    this.entries.delete(key); // LRU refresh
    this.entries.set(key, entry);
    this.stats.hits += 1;
    return structuredClone(entry.result);
  }

  set(name, args, result) {
    if (!isCacheableCall(name, args) || result == null || result.ok === false) {
      this.stats.refused += 1;
      return false;
    }
    let size = 0;
    try { size = Buffer.byteLength(JSON.stringify(result)); } catch { this.stats.refused += 1; return false; }
    if (size > this.maxResultBytes) { this.stats.refused += 1; return false; }
    const key = this.keyFor(name, args);
    this.entries.delete(key);
    this.entries.set(key, { result: structuredClone(result), at: this.now() });
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
    this.stats.stores += 1;
    return true;
  }

  clear() {
    this.entries.clear();
  }
}

// ---------------------------------------------------------------------------
// 4. Scope deny rules + redirect-safe fetch
// ---------------------------------------------------------------------------

/**
 * One deny rule: { identifier|host, pathPrefix?, methods? }.
 * Matching is deliberately broader than allow matching (fail closed):
 * host deny covers subdomains, wildcard deny covers the apex, scheme/port
 * do not narrow it, path prefix is deep-decoded with a segment boundary,
 * and a method-scoped deny matches when the method is unknown.
 * See lib/scopeMatch.js matchesDenyRef.
 */
export function matchesDenyRule(rule, target = {}) {
  return matchesDenyRef(rule, target);
}

export function findDenyRule(denyRules = [], target = {}) {
  return (denyRules ?? []).find((rule) => matchesDenyRule(rule, target)) ?? null;
}

/**
 * Pure scope decision given an allow predicate + deny rules.
 * isAllowed(host, url) is supplied by the caller (scope.js asset matching),
 * so this stays testable without Mongo.
 */
export function evaluateScope({ url, method = 'GET', denyRules = [], isAllowed = null } = {}) {
  const host = canonicalHost(url);
  if (!host) return { allowed: false, reason: 'invalid-target', host };
  const deniedBy = findDenyRule(denyRules, { url, host, method });
  if (deniedBy) return { allowed: false, reason: 'deny-rule', host, deniedBy };
  if (isAllowed && !isAllowed(host, url, method)) return { allowed: false, reason: 'not-in-scope', host };
  return { allowed: true, reason: null, host };
}


/** Header names that carry credentials and must not cross origins. */
export const CREDENTIAL_HEADER_RE = /^(authorization|proxy-authorization|cookie|x-api-key|api-key|x-auth.*|.*token.*|.*secret.*|.*session.*|.*password.*|.*credential.*)$/i;

export function stripCredentialHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (!CREDENTIAL_HEADER_RE.test(k)) out[k] = v;
  }
  return out;
}

/**
 * Headers for a redirect hop: credentials survive only a same-origin hop
 * or an http->https upgrade on the same host+effective port. Any host
 * change (including to a subdomain), port change, or https->http
 * downgrade strips Authorization/Cookie/API-key/token/session headers —
 * a vault secret bound to host A must never be forwarded to host B by a
 * redirect the target controls.
 */
export function headersForRedirect(headers, fromUrl, toUrl) {
  const from = new URL(fromUrl);
  const to = new URL(toUrl);
  const effPort = (u) => u.port || (u.protocol === 'https:' ? '443' : '80');
  const sameHost = from.hostname.toLowerCase() === to.hostname.toLowerCase();
  const downgrade = from.protocol === 'https:' && to.protocol === 'http:';
  const upgrade = from.protocol === 'http:' && to.protocol === 'https:';
  const samePort = effPort(from) === effPort(to)
    || (upgrade && effPort(from) === '80' && effPort(to) === '443');
  if (sameHost && samePort && !downgrade) return { ...headers };
  return stripCredentialHeaders(headers);
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? headers[key] : null;
}

/**
 * Fetch with a scope check before EVERY hop (initial + each redirect), an
 * optional noise governor, and deny rules. `transport(url, opts)` must NOT
 * follow redirects itself and returns { status, headers, body|text }.
 * `assertScope(url, method)` throws when out of scope (scope.js assertInScope bound
 * to user/chat, or evaluateScope-based). A redirect out of scope is refused
 * BEFORE the request is made — the target never sees it.
 * Session jars: `headersForHop(url, headers)` may rewrite headers per hop
 * AFTER the scope check (jar Cookie for exactly this hop's URL; a throw
 * fails closed before the request). `onHopResponse(url, res)` observes
 * each scope-checked hop's response (Set-Cookie capture); its errors are
 * counted in `captureErrors`, never losing the response itself.
 */
export async function scopeCheckedFetch(rawUrl, {
  method = 'GET', headers = {}, body = undefined,
  assertScope, transport, governor = null, denyRules = [], maxRedirects = 5,
  backoffStatuses = [429, 403, 503], captureRefusedRedirect = false,
  headersForHop = null, onHopResponse = null,
} = {}) {
  if (typeof assertScope !== 'function') throw errors.validation('scopeCheckedFetch needs an assertScope(url) function');
  if (typeof transport !== 'function') throw errors.validation('scopeCheckedFetch needs a transport(url, opts) function');
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw errors.validation('That is not a valid URL', { field: 'url' });
  }
  let currentMethod = String(method).toUpperCase();
  let currentBody = body;
  let currentHeaders = { ...(headers ?? {}) };
  const hops = [];
  let captureErrors = 0;
  let lastResponse = null;
  for (let hop = 0; ; hop += 1) {
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw errors.forbidden(`Refused a redirect to a non-http(s) URL (${url.protocol})`);
    }
    const deniedBy = findDenyRule(denyRules, { url: url.toString(), method: currentMethod });
    if (deniedBy) throw errors.forbidden(`That target is on the deny list for this hunt (${url.hostname})`);
    // Method-aware: a 303/301 hop is checked as the GET it becomes,
    // never as the original verb (deny-method bypass).
    try {
      await assertScope(url.toString(), currentMethod);
    } catch (err) {
      // Open-redirect proof: the 302 to an out-of-scope host IS the
      // artefact. Opt-in callers get it back as a terminal response
      // (never fetched); everyone else keeps the throw.
      if (captureRefusedRedirect && hop > 0 && lastResponse) {
        return { ...lastResponse, hops, captureErrors, redirectRefused: { to: url.toString(), reason: err?.message ?? 'out of scope' } };
      }
      throw err;
    }
    let gateEpoch = null;
    if (governor) {
      const gate = governor.acquire(url.hostname);
      gateEpoch = gate.epoch ?? null;
      if (!gate.allowed) {
        const err = errors.rateLimited(Math.ceil(gate.retryAfterMs / 1000));
        err.retryAfterMs = gate.retryAfterMs;
        err.governorReason = gate.reason;
        throw err;
      }
    }
    if (headersForHop) currentHeaders = headersForHop(url.toString(), currentHeaders);
    const startedAt = Date.now();
    const res = await transport(url.toString(), { method: currentMethod, headers: currentHeaders, body: currentBody, redirect: 'manual' });
    if (onHopResponse) {
      try { onHopResponse(url.toString(), res); } catch { captureErrors += 1; }
    }
    const timingMs = Date.now() - startedAt; // time-based probes need this
    const status = res?.status ?? 0;
    if (governor && backoffStatuses.includes(status)) {
      governor.recordResponse(url.hostname, status, {
        retryAfterMs: parseRetryAfterMs(headerValue(res?.headers, 'retry-after')),
        epoch: gateEpoch,
      });
    } else if (governor && status >= 200 && status < 400) {
      governor.recordResponse(url.hostname, status, { epoch: gateEpoch });
    }
    const location = headerValue(res?.headers, 'location');
    hops.push({ url: url.toString(), status, timingMs, ...(location ? { location } : {}) });
    lastResponse = { status, headers: res?.headers ?? {}, body: res?.body ?? res?.text ?? '', finalUrl: url.toString(), timingMs };
    if (!REDIRECT_STATUSES.has(status) || !location) {
      return { ...lastResponse, hops, captureErrors };
    }
    // maxRedirects 0 = manual mode: return the redirect itself as proof.
    if (maxRedirects === 0) return { ...lastResponse, hops, captureErrors };
    if (hop >= maxRedirects) throw errors.validation('Too many redirects', { field: 'url' });
    const next = new URL(location, url);
    currentHeaders = headersForRedirect(currentHeaders, url, next);
    if (status === 303 || ((status === 301 || status === 302) && currentMethod === 'POST')) {
      currentMethod = 'GET';
      currentBody = undefined;
      for (const k of Object.keys(currentHeaders)) {
        if (/^content-(length|type)$/i.test(k)) delete currentHeaders[k];
      }
    }
    url = next; // loop re-checks deny + scope before this hop is fetched
  }
}
