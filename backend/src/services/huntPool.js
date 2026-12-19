/**
 * Dynamic worker pool policy (Cycle 10).
 *
 * Roles stay exactly as Bhavesh set them: the Supervisor watches, the
 * Manager guides (assigns + reviews), the Planner plans intents, and
 * Workers execute one intent each. This module is the Manager's pure
 * spawn/retire policy — no I/O, no LLM, no tool calls:
 *
 *   desired workers = clamp(queued assignable intents,
 *                           budget pacing, governor headroom, RAM,
 *                           hard pool cap, existing per-user cap)
 *   assignment      = affinity-ordered (family / host / actor / cache /
 *                     governor locality), governor-braked hosts deferred
 *                     with a runAfter while other hosts proceed, at most
 *                     one heavy and one browser worker at a time
 *   worker          = fresh context, one intent, a step budget by lane
 *                     (recon 8 / test 12 / verify 16) and a token slice
 *                     reserved at spawn; pool workers never spawn
 *   retire          = accepted / idle-empty / stall-empty-2 / repeat /
 *                     slice-exhausted (partial review, requeue smaller);
 *                     every requeue is a fresh generation
 *
 * The registry lives additively as plan.workers in the per-hunt graph
 * (graph version stays 1), written only under huntGraph.withHuntGraph's
 * lock. Brakes are untouched: a pool assignment is never permission to
 * test out of scope, past the governor, past spend gates, past the
 * evidence gate, or to submit anything. Sized for the 1 GB VM: never
 * more than three concurrent LLM workers, one heavy run, one browser.
 */
import { ensurePlan, recordPlanDropped } from './huntPlan.js';
import { hostOfTarget } from './huntManager.js';

export const POOL_VERSION = 1;

export const POOL_CAPS = Object.freeze({
  // Hard caps (1 GB VM): concurrent LLM workers, heavy runs, browsers.
  maxWorkers: 3,
  maxHeavy: 1,
  maxBrowser: 1,
  // Registry bound: retired workers prune oldest-first past this.
  registry: 200,
  // A worker slice smaller than this cannot cover its own prompt +
  // tool schemas (~8-10k measured) + a testing round (Cycle 16
  // pre-call estimate; matches envelope minWorkerSliceTokens).
  // Smaller slices death-spiral: partial -> requeue smaller -> partial.
  minSliceTokens: 12000,
  maxSliceTokens: 32000,
  // Lease/heartbeat: a worker heartbeats every round and extends its
  // lease; stale + empty + not running is idle-empty retirement.
  leaseMs: 10 * 60_000,
  heartbeatStaleMs: 10 * 60_000,
});

/** Step budget by lane: recon is mapping, verify needs proof legs. */
export const STEP_BUDGETS = Object.freeze(Object.assign(Object.create(null), { recon: 8, test: 12, verify: 16 }));

export const WORKER_STATUSES = ['queued', 'running', 'review', 'retired'];
export const RETIRE_REASONS = [
  'accepted', 'idle-empty', 'stall-empty-2', 'repeat', 'slice-exhausted',
  'rejected', 'escalated', 'dropped', 'worker-crash', 'orphan', 'step-budget',
  'tool-budget', 'paused',
];

/** Tool-call budget by lane (Cycle 16): steps alone never bounded a round. */
export function toolBudgetForLane(lane) {
  return (STEP_BUDGETS[lane] ?? STEP_BUDGETS.test) * 2;
}

const KIND_WEIGHT = Object.assign(Object.create(null), {
  'browse-first': 110, flow: 74, logic: 84,
  blind: 100, chain: 92, verify: 86, 'authz-cell': 80, lead: 74,
  hypothesis: 68, 'frontier-cell': 60, coverage: 52, 'recon-widen': 40, report: 30,
});
const VERIFY_KINDS = new Set(['verify', 'blind', 'chain']);
const RECON_KINDS = new Set(['recon-widen', 'browse-first']);
const RECON_FAMILIES = new Set(['recon', 'info-disclosure', 'cloud']);

const clean = (v, max = 500) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const asArray = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
const num = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(num(v, lo))));
const nowIso = (at) => {
  const d = at ? new Date(at) : new Date();
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
};
const toSet = (v) => new Set(asArray(v).map((x) => String(x).toLowerCase()));

/** Host an intent tests (first anchor that carries one). */
export function hostOfPoolIntent(intent) {
  for (const anchor of asArray(intent?.anchors)) {
    const host = hostOfTarget(anchor);
    if (host) return host;
  }
  return '';
}

/** Lane for an intent: verify/blind/chain prove, recon maps, rest test. */
export function laneForIntent(intent, family = null) {
  if (VERIFY_KINDS.has(intent?.kind)) return 'verify';
  if (RECON_KINDS.has(intent?.kind)) return 'recon';
  const fam = clean(family ?? intent?.family, 80).toLowerCase();
  if (intent?.kind === 'coverage' && RECON_FAMILIES.has(fam)) return 'recon';
  return 'test';
}

export function stepBudgetForIntent(intent, family = null) {
  return STEP_BUDGETS[laneForIntent(intent, family)];
}

/**
 * Resource lane an intent explicitly needs — STRUCTURED fields only
 * (Cycle 16: no free-text inference from title/mutation, which guessed
 * wrong both ways). This is assignment pacing only; the real cap is the
 * tool layer, which serialises every heavy sandbox/scan run and every
 * browser launch whatever a worker chooses mid-flight.
 */
const HEAVY_PLAYBOOKS = new Set(['subdomain-takeover', 'info-disclosure', 'vulnerable-components']);
const BROWSER_PLAYBOOKS = new Set(['dom-xss', 'csrf', 'auth-session', 'clickjacking']);
export function resourceNeedForIntent(intent) {
  const playbookId = String(intent?.playbookId ?? '').toLowerCase();
  const family = String(intent?.family ?? '').toLowerCase();
  return {
    heavy: intent?.kind === 'recon-widen' || HEAVY_PLAYBOOKS.has(playbookId)
      || family === 'recon',
    // Browse-first and elite-media recording are browser work: one at a
    // time (1 GB VM). Media intents are verify/report kind + finding-media
    // source (structured field, no free-text inference).
    browser: intent?.kind === 'browse-first' || intent?.source === 'finding-media'
      || BROWSER_PLAYBOOKS.has(playbookId) || family === 'xss',
  };
}

// ---------------------------------------------------------------------------
// Desired workers: the dynamic clamp
// ---------------------------------------------------------------------------

function ramCap({ ramFreeMb = null, ramTotalMb = null } = {}) {
  if (ramFreeMb == null || !Number.isFinite(Number(ramFreeMb))) return POOL_CAPS.maxWorkers;
  const free = Number(ramFreeMb);
  // 1 GB VM thresholds: leave room for Node + Mongo + one heavy/browser
  // process. Unknown RAM never blocks; measured low RAM scales down.
  if (free >= 350) return 3;
  if (free >= 220) return 2;
  if (free >= 140) return 1;
  // A hunt with assignable work still gets one LLM-only worker rather
  // than stalling outright; heavy/browser caps protect the box.
  return ramTotalMb != null && Number(ramTotalMb) <= 1024 ? 1 : 1;
}

function budgetCap({ reservations = null, remainingTokens = null } = {}) {
  const workerSide = reservations
    ? (reservations.workers ?? 0) + (reservations.verify ?? 0)
    : remainingTokens;
  if (workerSide == null || workerSide === Infinity) return POOL_CAPS.maxWorkers;
  const tokens = Math.max(0, num(workerSide));
  if (tokens < POOL_CAPS.minSliceTokens) return 0;
  // Pacing: roughly one worker per minimum slice reserved, at least one
  // while a minimum slice fits (the supervisor pauses below that).
  return clampInt(Math.floor(tokens / POOL_CAPS.minSliceTokens), 1, POOL_CAPS.maxWorkers);
}

function governorCap(headroom, assignable) {
  if (headroom == null || !Number.isFinite(Number(headroom))) return POOL_CAPS.maxWorkers;
  const h = Math.max(0, Math.min(1, Number(headroom)));
  if (h <= 0) return assignable > 0 ? 1 : 0;
  if (h < 0.34) return 1;
  if (h < 0.67) return 2;
  return POOL_CAPS.maxWorkers;
}

/**
 * How many LLM workers should run concurrently right now. Pure clamp of
 * queued assignable intents by budget pacing, governor headroom, RAM,
 * the hard pool cap (3) and the existing per-user cap. `desired` is a
 * total concurrency target; `spawnSlots` is what may spawn on top of
 * the workers already in flight.
 */
export function desiredWorkers({
  queuedIntents = null, assignable = null, reservations = null,
  remainingTokens = null, governorHeadroom = null,
  ramFreeMb = null, ramTotalMb = null,
  perUserCap = POOL_CAPS.maxWorkers, inFlight = 0, userInFlight = null,
  // Cycle 12: the user's per-hunt worker cap. It can only narrow the
  // hard pool cap, never widen it (clamped to 1..maxWorkers).
  userWorkerCap = null,
} = {}) {
  const assignableCount = assignable != null
    ? Math.max(0, Math.round(num(assignable)))
    : asArray(queuedIntents).length;
  const caps = {
    queued: assignableCount,
    budget: budgetCap({ reservations, remainingTokens }),
    governor: governorCap(governorHeadroom, assignableCount),
    ram: ramCap({ ramFreeMb, ramTotalMb }),
    hard: POOL_CAPS.maxWorkers,
    perUser: clampInt(perUserCap ?? POOL_CAPS.maxWorkers, 0, POOL_CAPS.maxWorkers),
    user: userWorkerCap == null
      ? POOL_CAPS.maxWorkers
      : clampInt(userWorkerCap, 1, POOL_CAPS.maxWorkers),
  };
  const desired = Math.min(...Object.values(caps));
  const reasons = Object.entries(caps)
    .filter(([, v]) => v === desired)
    .map(([k]) => k);
  const flying = Math.max(0, Math.round(num(inFlight)));
  const userFlying = userInFlight == null ? flying : Math.max(0, Math.round(num(userInFlight)));
  const spawnSlots = Math.max(0, Math.min(
    desired - flying,
    caps.perUser - userFlying,
    POOL_CAPS.maxWorkers - flying,
  ));
  return { desired, spawnSlots, caps, reasons, inFlight: flying };
}

/**
 * Governor headroom (0..1) for the hosts about to be worked, from a
 * governor snapshot ({ hosts: { host: { tokens, blockedUntil } } },
 * capacity 30 by default). Braked hosts contribute 0 — but assignment
 * defers those intents and works other hosts, so headroom is read over
 * assignable hosts only when the caller passes them.
 */
export function governorHeadroomFor(snapshot, hosts = [], { now = Date.now(), capacity = 30 } = {}) {
  const wanted = [...new Set(asArray(hosts).map((h) => clean(h, 200).toLowerCase()).filter(Boolean))];
  if (!wanted.length) return 1;
  const states = snapshot?.hosts ?? {};
  let sum = 0;
  for (const host of wanted) {
    const state = states[host];
    if (!state) { sum += 1; continue; }
    if (Number(state.blockedUntil) > now) continue;
    const tokens = state.tokens == null ? capacity : Number(state.tokens);
    sum += Math.max(0, Math.min(1, tokens / Math.max(1, capacity)));
  }
  return Math.round((sum / wanted.length) * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// Token slices
// ---------------------------------------------------------------------------

/**
 * The token slice reserved for one worker at spawn. Base is the intent
 * estimate; a finite reservation paces it down (never below the minimum
 * useful slice while the reservation can fund one assignment), and a
 * requeue-after-slice-exhaustion slice is strictly smaller.
 */
export function tokenSliceForIntent(intent, {
  reservations = null, desired = 1, previousSlice = null, smaller = false,
} = {}) {
  const est = clampInt(intent?.estTokens ?? 5000, POOL_CAPS.minSliceTokens, POOL_CAPS.maxSliceTokens);
  let slice = est;
  if (smaller && previousSlice) {
    slice = clampInt(Math.floor(num(previousSlice) * 0.6), 8000, POOL_CAPS.maxSliceTokens);
    if (slice >= previousSlice) slice = Math.max(8000, Math.round(num(previousSlice)) - 500);
  }
  const side = VERIFY_KINDS.has(intent?.kind) ? reservations?.verify : reservations?.workers;
  if (side != null && side !== Infinity) {
    const paced = Math.floor(Math.max(0, num(side)) / Math.max(1, Math.round(num(desired, 1))));
    slice = Math.min(slice, Math.max(POOL_CAPS.minSliceTokens, paced));
  }
  return clampInt(slice, 8000, POOL_CAPS.maxSliceTokens);
}

/** Next (smaller) slice after a slice-exhausted partial review. */
export function smallerSlice(previousSlice) {
  const prev = Math.round(num(previousSlice, POOL_CAPS.minSliceTokens));
  return clampInt(Math.floor(prev * 0.6), 8000, Math.max(8000, prev - 1));
}

// ---------------------------------------------------------------------------
// Registry: plan.workers
// ---------------------------------------------------------------------------

function normalizeWorker(raw = {}) {
  const w = raw && typeof raw === 'object' ? raw : {};
  return {
    id: clean(w.id, 160) || null,
    jobId: w.jobId ? clean(w.jobId, 160) : null,
    intentId: w.intentId ? clean(w.intentId, 160) : null,
    family: clean(w.family, 80).toLowerCase() || 'general',
    host: clean(w.host, 200).toLowerCase() || null,
    actor: w.actor ? clean(w.actor, 40) : null,
    lane: ['recon', 'test', 'verify'].includes(w.lane) ? w.lane : 'test',
    status: WORKER_STATUSES.includes(w.status) ? w.status : 'queued',
    generation: Math.max(1, Math.round(num(w.generation, 1))),
    stepBudget: clampInt(w.stepBudget ?? STEP_BUDGETS.test, 1, 64),
    toolBudget: clampInt(w.toolBudget ?? toolBudgetForLane(w.lane), 1, 256),
    stepsUsed: Math.max(0, Math.round(num(w.stepsUsed))),
    tokenSlice: Math.max(0, Math.round(num(w.tokenSlice))),
    tokensUsed: Math.max(0, Math.round(num(w.tokensUsed))),
    resource: { heavy: w.resource?.heavy === true, browser: w.resource?.browser === true },
    affinityScore: Math.round(num(w.affinityScore) * 10) / 10,
    affinityReasons: asArray(w.affinityReasons).map((r) => clean(r, 80)).filter(Boolean).slice(0, 8),
    cacheHosts: [...toSet(w.cacheHosts)].slice(0, 20),
    emptyCount: Math.max(0, Math.round(num(w.emptyCount))),
    repeatCount: Math.max(0, Math.round(num(w.repeatCount))),
    stallCount: Math.max(0, Math.round(num(w.stallCount))),
    toolCalls: Math.max(0, Math.round(num(w.toolCalls))),
    spawnReason: clean(w.spawnReason, 300) || null,
    retireReason: clean(w.retireReason, 120) || null,
    verdict: clean(w.verdict, 60) || null,
    outcome: clean(w.outcome, 60) || null,
    spawnedAt: w.spawnedAt ? nowIso(w.spawnedAt) : null,
    heartbeatAt: w.heartbeatAt ? nowIso(w.heartbeatAt) : null,
    leaseUntil: w.leaseUntil ? nowIso(w.leaseUntil) : null,
    retiredAt: w.retiredAt ? nowIso(w.retiredAt) : null,
  };
}

/** Normalise plan.workers in place (legacy plans backfill empty). */
export function ensureWorkers(plan) {
  const p = ensurePlan(plan);
  if (!p.workers || typeof p.workers !== 'object' || Array.isArray(p.workers)) p.workers = {};
  for (const [id, raw] of Object.entries(p.workers)) {
    const worker = normalizeWorker({ ...raw, id: raw?.id ?? id });
    if (!worker.id) { delete p.workers[id]; continue; }
    p.workers[worker.id] = worker;
    if (worker.id !== id) delete p.workers[id];
  }
  pruneWorkers(p);
  return p.workers;
}

/** Bound the registry: retired workers prune oldest-first, active never. */
export function pruneWorkers(plan) {
  const p = ensurePlan(plan);
  if (!p.workers || typeof p.workers !== 'object') p.workers = {};
  const excess = Object.keys(p.workers).length - POOL_CAPS.registry;
  if (excess <= 0) return { pruned: 0 };
  const retired = Object.values(p.workers)
    .filter((w) => w.status === 'retired')
    .sort((a, b) => String(a.retiredAt ?? a.spawnedAt ?? '').localeCompare(String(b.retiredAt ?? b.spawnedAt ?? ''))
      || String(a.id).localeCompare(String(b.id)));
  let pruned = 0;
  for (const worker of retired.slice(0, excess)) {
    delete p.workers[worker.id];
    pruned += 1;
  }
  if (pruned) {
    recordPlanDropped(p, 'pool-workers', pruned,
      'worker registry cap; oldest retired worker records pruned');
  }
  return { pruned };
}

export function workersForIntent(plan, intentId) {
  return Object.values(ensureWorkers(plan))
    .filter((w) => w.intentId === intentId)
    .sort((a, b) => a.generation - b.generation
      || String(a.spawnedAt ?? '').localeCompare(String(b.spawnedAt ?? '')));
}

/** Fresh generation number for the next worker on an intent. */
export function nextGeneration(plan, intentId) {
  const prior = workersForIntent(plan, intentId);
  return prior.length ? Math.max(...prior.map((w) => w.generation)) + 1 : 1;
}

export function activeWorkers(plan) {
  return Object.values(ensureWorkers(plan)).filter((w) => w.status !== 'retired');
}

/** Register a spawn in the registry (the slice is reserved here). */
export function registerWorker(plan, descriptor = {}, { jobId = null, at = null } = {}) {
  const workers = ensureWorkers(plan);
  const ts = nowIso(at);
  const generation = Math.max(1, Math.round(num(descriptor.generation, 1)));
  const id = clean(jobId ?? descriptor.jobId ?? descriptor.id, 160)
    || `worker_${clean(descriptor.intentId, 80)}_g${generation}`;
  const worker = normalizeWorker({
    ...descriptor,
    id,
    jobId: jobId ?? descriptor.jobId ?? null,
    generation,
    status: 'queued',
    spawnedAt: ts,
    heartbeatAt: ts,
    leaseUntil: descriptor.leaseUntil ?? new Date(new Date(ts).getTime() + POOL_CAPS.leaseMs).toISOString(),
    spawnReason: descriptor.spawnReason
      ?? `manager assigned intent ${descriptor.intentId ?? '-'} to a fresh ${descriptor.family ?? 'general'} worker (generation ${generation})`,
  });
  workers[worker.id] = worker;
  pruneWorkers(plan);
  return worker;
}

function findWorker(plan, idOrJobId) {
  const workers = ensureWorkers(plan);
  if (workers[idOrJobId]) return workers[idOrJobId];
  return Object.values(workers).find((w) => w.jobId === String(idOrJobId)) ?? null;
}

/** Heartbeat: extends the lease, records spend/steps/cache locality. */
export function heartbeatWorker(plan, idOrJobId, {
  at = null, status = null, tokensUsed = null, stepsUsed = null,
  toolCalls = null, cacheHosts = null,
} = {}) {
  const worker = findWorker(plan, idOrJobId);
  if (!worker || worker.status === 'retired') return worker;
  const ts = nowIso(at);
  worker.heartbeatAt = ts;
  worker.leaseUntil = new Date(new Date(ts).getTime() + POOL_CAPS.leaseMs).toISOString();
  if (status && WORKER_STATUSES.includes(status) && status !== 'retired') worker.status = status;
  if (tokensUsed != null) worker.tokensUsed = Math.max(worker.tokensUsed, Math.round(num(tokensUsed)));
  if (stepsUsed != null) worker.stepsUsed = Math.max(worker.stepsUsed, Math.round(num(stepsUsed)));
  if (toolCalls != null) worker.toolCalls = Math.max(worker.toolCalls, Math.round(num(toolCalls)));
  if (cacheHosts) {
    worker.cacheHosts = [...new Set([...worker.cacheHosts, ...toSet(cacheHosts)])].slice(0, 20);
  }
  return worker;
}

/**
 * Sync registry heartbeats from child-job payloads (Cycle 16): workers
 * heartbeat onto their own Job document (one small update), never by
 * loading+saving the whole hunt graph each round. The supervisor tick
 * folds those payloads into the registry under its existing graph lock.
 * jobs: [{ jobId|id, heartbeat: {at,status,tokensUsed,stepsUsed,toolCalls,cacheHosts} }]
 */
export function syncWorkerHeartbeats(plan, jobs = []) {
  let synced = 0;
  for (const job of asArray(jobs)) {
    const hb = job?.heartbeat ?? job?.payload?.workerHeartbeat ?? null;
    if (!hb) continue;
    const worker = findWorker(plan, String(job.jobId ?? job.id ?? job._id ?? ''));
    if (!worker || worker.status === 'retired') continue;
    const before = [worker.heartbeatAt, worker.tokensUsed, worker.stepsUsed, worker.toolCalls].join('|');
    heartbeatWorker(plan, worker.id, {
      at: hb.at ?? null, status: hb.status ?? null,
      tokensUsed: hb.tokensUsed ?? null, stepsUsed: hb.stepsUsed ?? null,
      toolCalls: hb.toolCalls ?? null, cacheHosts: hb.cacheHosts ?? null,
    });
    const after = findWorker(plan, worker.id) ?? worker;
    if ([after.heartbeatAt, after.tokensUsed, after.stepsUsed, after.toolCalls].join('|') !== before) synced += 1;
  }
  return { synced };
}

/** Retire a worker with a recorded reason (registry keeps the record). */
export function retireWorker(plan, idOrJobId, {
  reason = 'accepted', at = null, verdict = null, outcome = null,
  tokensUsed = null, stepsUsed = null, toolCalls = null,
  emptyCount = null, repeatCount = null, stallCount = null, cacheHosts = null,
} = {}) {
  const worker = findWorker(plan, idOrJobId);
  if (!worker) return null;
  if (worker.status === 'retired') return worker;
  const ts = nowIso(at);
  worker.status = 'retired';
  worker.retireReason = RETIRE_REASONS.includes(reason) ? reason : clean(reason, 120) || 'accepted';
  worker.retiredAt = ts;
  worker.heartbeatAt = ts;
  worker.leaseUntil = null;
  if (verdict) worker.verdict = clean(verdict, 60);
  if (outcome) worker.outcome = clean(outcome, 60);
  if (tokensUsed != null) worker.tokensUsed = Math.max(worker.tokensUsed, Math.round(num(tokensUsed)));
  if (stepsUsed != null) worker.stepsUsed = Math.max(worker.stepsUsed, Math.round(num(stepsUsed)));
  if (toolCalls != null) worker.toolCalls = Math.max(worker.toolCalls, Math.round(num(toolCalls)));
  if (emptyCount != null) worker.emptyCount = Math.max(worker.emptyCount, Math.round(num(emptyCount)));
  if (repeatCount != null) worker.repeatCount = Math.max(worker.repeatCount, Math.round(num(repeatCount)));
  if (stallCount != null) worker.stallCount = Math.max(worker.stallCount, Math.round(num(stallCount)));
  if (cacheHosts) {
    worker.cacheHosts = [...new Set([...worker.cacheHosts, ...toSet(cacheHosts)])].slice(0, 20);
  }
  pruneWorkers(plan);
  return worker;
}

/** Pool status for supervisor state / hunt log / report data. */
export function poolSummary(plan, { now = Date.now(), desired = null } = {}) {
  const workers = Object.values(ensureWorkers(plan));
  const active = workers.filter((w) => w.status !== 'retired');
  const retired = workers.filter((w) => w.status === 'retired');
  const byStatus = {};
  const byFamily = {};
  const retireReasons = {};
  for (const w of workers) {
    byStatus[w.status] = (byStatus[w.status] ?? 0) + 1;
    if (w.status !== 'retired') byFamily[w.family] = (byFamily[w.family] ?? 0) + 1;
    if (w.retireReason) retireReasons[w.retireReason] = (retireReasons[w.retireReason] ?? 0) + 1;
  }
  const stale = active.filter((w) => w.heartbeatAt
    && now - new Date(w.heartbeatAt).getTime() > POOL_CAPS.heartbeatStaleMs);
  return {
    version: POOL_VERSION,
    caps: { maxWorkers: POOL_CAPS.maxWorkers, maxHeavy: POOL_CAPS.maxHeavy, maxBrowser: POOL_CAPS.maxBrowser },
    desired: desired ? { desired: desired.desired, spawnSlots: desired.spawnSlots, caps: desired.caps, reasons: desired.reasons } : null,
    active: active.length,
    retired: retired.length,
    byStatus,
    byFamily,
    retireReasons,
    heavyActive: active.filter((w) => w.resource.heavy).length,
    browserActive: active.filter((w) => w.resource.browser).length,
    reservedTokens: active.reduce((sum, w) => sum + w.tokenSlice, 0),
    spentTokens: workers.reduce((sum, w) => sum + w.tokensUsed, 0),
    staleHeartbeats: stale.map((w) => w.id),
    workers: active.map((w) => ({
      id: w.id, jobId: w.jobId, intentId: w.intentId, family: w.family,
      host: w.host, actor: w.actor, lane: w.lane, status: w.status,
      generation: w.generation, stepBudget: w.stepBudget, toolBudget: w.toolBudget,
      tokenSlice: w.tokenSlice, tokensUsed: w.tokensUsed,
      heartbeatAt: w.heartbeatAt, leaseUntil: w.leaseUntil,
      spawnReason: w.spawnReason,
    })),
  };
}

// ---------------------------------------------------------------------------
// Affinity: family / host / actor / cache / governor locality
// ---------------------------------------------------------------------------

/**
 * Manager affinity for assigning an intent now: prior accepted work in
 * the same family/host/actor and cached surface for the host pull the
 * intent forward; prior empty/repeat retirements on the same
 * family/host push it back; governor locality rewards hosts with
 * headroom. Affinity orders work — it never overrides kind priority
 * wholesale and never touches scope/governor/spend brakes.
 */
export function affinityForIntent(intent, {
  family = null, workers = [], cacheHosts = [], governor = null, now = Date.now(),
} = {}) {
  const fam = clean(family ?? intent?.family, 80).toLowerCase() || 'general';
  const host = hostOfPoolIntent(intent);
  const actor = clean(intent?.actor, 40) || null;
  const cache = toSet(cacheHosts);
  let score = 0;
  const reasons = [];
  const add = (points, reason) => { score += points; reasons.push(reason); };

  for (const w of asArray(workers)) {
    const sameFamily = w.family === fam;
    const sameHost = host && w.host === host;
    const sameActor = actor && w.actor === actor;
    if (w.status === 'retired' && (w.verdict === 'accept' || w.retireReason === 'accepted')) {
      if (sameFamily) add(3, 'family-accepted-before');
      if (sameHost) add(4, 'host-accepted-before');
      if (sameActor) add(2, 'actor-accepted-before');
    }
    if (w.status === 'retired' && ['stall-empty-2', 'idle-empty', 'repeat'].includes(w.retireReason)) {
      if (sameFamily && sameHost) add(-6, 'family-host-stalled-before');
      else if (sameHost) add(-3, 'host-stalled-before');
    }
    if (host && asArray(w.cacheHosts).map((h) => String(h).toLowerCase()).includes(host)) {
      add(3, 'worker-cache-locality');
    }
  }
  if (host && cache.has(host)) add(4, 'cache-locality');
  if (host && governor?.hosts?.[host]) {
    const state = governor.hosts[host];
    if (Number(state.blockedUntil) > now) add(-10, 'governor-braked');
    else {
      const headroom = governorHeadroomFor(governor, [host], { now });
      if (headroom >= 0.67) add(3, 'governor-headroom');
      else if (headroom < 0.34) add(-3, 'governor-tight');
    }
  }
  return { score: Math.round(score * 10) / 10, reasons: [...new Set(reasons)].slice(0, 8), family: fam, host: host || null, actor };
}

// ---------------------------------------------------------------------------
// Assignment planning (manager assign step)
// ---------------------------------------------------------------------------

/**
 * Plan this tick's assignments from the queued intents in the plan.
 * Governor-braked intents defer with runAfter (other hosts proceed —
 * a deferral is not a stall); heavy/browser intents beyond the
 * one-at-a-time caps skip for the next tick; slices reserve against
 * the envelope pacing as they are issued. Pure decision + registry
 * read; the caller spawns and registers.
 */
export function planPoolAssignments(plan, {
  now = Date.now(), reservations = null, brakedHosts = {}, governor = null,
  ramFreeMb = null, ramTotalMb = null, perUserCap = POOL_CAPS.maxWorkers,
  inFlight = 0, userInFlight = null, heavyRunning = null, browserRunning = null,
  gateIntentIds = [], pausedIntentId = null, familyForIntent = null,
  cacheHosts = [], excludeIntentId = null, excludeHost = null, excludeFamily = null,
  userWorkerCap = null,
} = {}) {
  const p = ensurePlan(plan);
  ensureWorkers(p);
  const braked = brakedHosts instanceof Map
    ? brakedHosts
    : new Map(Object.entries(brakedHosts ?? {}).map(([h, until]) => [String(h).toLowerCase(), until]));
  const gate = new Set(asArray(gateIntentIds).map(String));
  const registry = Object.values(p.workers);
  // Browse-first gate (Cycle 19): only browse work assigns while a
  // browse intent is active; attack intents defer (not a stall).
  const browseActive = Object.values(p.intents)
    .some((i) => i.kind === 'browse-first' && !['done', 'dropped'].includes(i.status));
  const queuedAll = Object.values(p.intents)
    .filter((i) => i.status === 'queued' && !gate.has(i.id));
  const queued = browseActive
    ? queuedAll.filter((i) => i.kind === 'browse-first')
    : queuedAll;
  const browseDeferred = browseActive
    ? queuedAll.filter((i) => i.kind !== 'browse-first')
      .map((i) => ({ intentId: i.id, reason: 'browse-first-gate', stall: false }))
    : [];
  const deferred = [];
  const assignable = [];
  for (const intent of queued) {
    const host = hostOfPoolIntent(intent);
    const brakedUntil = host ? braked.get(host) : null;
    if (brakedUntil && new Date(brakedUntil).getTime() > now) {
      deferred.push({
        intentId: intent.id, host,
        deferUntil: nowIso(brakedUntil), runAfter: nowIso(brakedUntil),
        reason: 'governor-braked-host', stall: false,
      });
    } else {
      assignable.push(intent);
    }
  }
  // Cycle 11 anti-stall rotation: a recovery rung (rotate-intent /
  // rotate-asset-host / switch-family-playbook) excludes the stalled
  // intent/host/family from THIS tick's assignment — but only when an
  // alternative exists. Rotation must never starve the queue into a
  // stall of its own; with no alternative the exclusion is ignored.
  const familyOfEarly = (intent) => clean(
    (typeof familyForIntent === 'function' ? familyForIntent(intent) : null)
      ?? intent.family ?? 'general', 80,
  ).toLowerCase() || 'general';
  const rotationExcluded = (intent) => Boolean(
    (excludeIntentId && intent.id === excludeIntentId)
    || (excludeHost && hostOfPoolIntent(intent) === String(excludeHost).toLowerCase())
    || (excludeFamily && familyOfEarly(intent) === String(excludeFamily).toLowerCase()),
  );
  let rotationSkipped = [];
  if ((excludeIntentId || excludeHost || excludeFamily) && assignable.length > 1) {
    const kept = assignable.filter((i) => !rotationExcluded(i));
    if (kept.length) {
      rotationSkipped = assignable.filter((i) => rotationExcluded(i))
        .map((i) => ({ intentId: i.id, reason: 'recovery-rotate', stall: false }));
      assignable.length = 0;
      assignable.push(...kept);
    }
  }
  const assignableHosts = assignable.map((i) => hostOfPoolIntent(i)).filter(Boolean);
  const headroom = governorHeadroomFor(governor, assignableHosts, { now });
  const desired = desiredWorkers({
    assignable: assignable.length, reservations, governorHeadroom: headroom,
    ramFreeMb, ramTotalMb, perUserCap, inFlight, userInFlight, userWorkerCap,
  });
  const familyOf = (intent) => clean(
    (typeof familyForIntent === 'function' ? familyForIntent(intent) : null)
      ?? intent.family ?? 'general', 80,
  ).toLowerCase() || 'general';
  const scored = assignable.map((intent) => {
    const family = familyOf(intent);
    const affinity = affinityForIntent(intent, {
      family, workers: registry, cacheHosts, governor, now,
    });
    const base = (KIND_WEIGHT[intent.kind] ?? 50) + (num(intent.priorityScore, 50) / 10);
    return { intent, family, affinity, rank: base + Math.max(-12, Math.min(12, affinity.score)) };
  }).sort((a, b) => {
    if (pausedIntentId) {
      if (a.intent.id === pausedIntentId) return -1;
      if (b.intent.id === pausedIntentId) return 1;
    }
    return b.rank - a.rank
      || String(a.intent.createdAt).localeCompare(String(b.intent.createdAt))
      || String(a.intent.id).localeCompare(String(b.intent.id));
  });

  // Fair assignment (Cycle 15): round-robin across kinds in rank order,
  // one intent per kind per pass, so a large frontier/authz queue can
  // never starve coverage/lead/report work indefinitely.
  const byKind = new Map();
  for (const entry of scored) {
    if (!byKind.has(entry.intent.kind)) byKind.set(entry.intent.kind, []);
    byKind.get(entry.intent.kind).push(entry);
  }
  const kindOrder = [...byKind.keys()].sort((a, b) =>
    (KIND_WEIGHT[b] ?? 50) - (KIND_WEIGHT[a] ?? 50) || String(a).localeCompare(String(b)));
  const fairScored = [];
  if (pausedIntentId) {
    const paused = scored.find((e) => e.intent.id === pausedIntentId);
    if (paused) fairScored.push(paused);
  }
  for (let pass = 0; ; pass += 1) {
    let added = false;
    for (const kind of kindOrder) {
      const entry = byKind.get(kind)[pass];
      if (!entry || entry.intent.id === pausedIntentId) continue;
      fairScored.push(entry);
      added = true;
    }
    if (!added) break;
  }

  let heavy = heavyRunning == null
    ? registry.filter((w) => w.status !== 'retired' && w.resource.heavy).length
    : Math.max(0, Math.round(num(heavyRunning)));
  let browser = browserRunning == null
    ? registry.filter((w) => w.status !== 'retired' && w.resource.browser).length
    : Math.max(0, Math.round(num(browserRunning)));
  let workerBudget = reservations?.workers ?? Infinity;
  let verifyBudget = reservations?.verify ?? Infinity;
  const assign = [];
  const skipped = [];
  for (const { intent, family, affinity } of fairScored) {
    if (assign.length >= desired.spawnSlots) {
      skipped.push({
        intentId: intent.id,
        reason: desired.desired <= Math.max(0, Math.round(num(inFlight)))
          ? 'desired-pool-full' : 'worker-cap',
        desired: desired.desired,
      });
      continue;
    }
    const resource = resourceNeedForIntent(intent);
    if (resource.heavy && heavy >= POOL_CAPS.maxHeavy) {
      skipped.push({ intentId: intent.id, reason: 'heavy-cap', stall: false });
      continue;
    }
    if (resource.browser && browser >= POOL_CAPS.maxBrowser) {
      skipped.push({ intentId: intent.id, reason: 'browser-cap', stall: false });
      continue;
    }
    const prior = workersForIntent(p, intent.id);
    const previousSlice = prior.length ? prior[prior.length - 1].tokenSlice : null;
    const smaller = prior.length > 0
      && prior[prior.length - 1].retireReason === 'slice-exhausted';
    const tokenSlice = tokenSliceForIntent(intent, {
      reservations, desired: Math.max(1, desired.desired),
      previousSlice, smaller,
    });
    const verifyKind = VERIFY_KINDS.has(intent.kind);
    const budgetLeft = verifyKind ? verifyBudget : workerBudget;
    // Pacing: never reserve more than the reservation holds, except a
    // single first assignment so a small envelope still moves.
    if (budgetLeft !== Infinity && tokenSlice > budgetLeft && assign.length > 0) {
      skipped.push({
        intentId: intent.id, reason: 'envelope-pacing',
        tokenSlice, budgetLeft, stall: false,
      });
      continue;
    }
    if (verifyKind) verifyBudget = verifyBudget === Infinity ? Infinity : Math.max(0, verifyBudget - tokenSlice);
    else workerBudget = workerBudget === Infinity ? Infinity : Math.max(0, workerBudget - tokenSlice);
    if (resource.heavy) heavy += 1;
    if (resource.browser) browser += 1;
    const generation = nextGeneration(p, intent.id);
    const lane = laneForIntent(intent, family);
    assign.push({
      intent,
      intentId: intent.id,
      family,
      host: affinity.host,
      actor: affinity.actor,
      lane,
      stepBudget: STEP_BUDGETS[lane],
      toolBudget: toolBudgetForLane(lane),
      tokenSlice,
      generation,
      freshContext: true,
      resource,
      affinityScore: affinity.score,
      affinityReasons: affinity.reasons,
      leaseUntil: new Date(now + POOL_CAPS.leaseMs).toISOString(),
      runAfter: null,
      spawnReason: `manager pool: desired ${desired.desired} (${desired.reasons.join('/')}), `
        + `${family} generation ${generation}, ${lane} lane, slice ${tokenSlice}`
        + (affinity.reasons.length ? `, affinity ${affinity.reasons.join(', ')}` : ''),
    });
  }
  return {
    assign, deferred, skipped: [...browseDeferred, ...rotationSkipped, ...skipped],
    queued: queued.length, assignable: assignable.length,
    desired, governorHeadroom: headroom,
    pool: poolSummary(p, { now, desired }),
  };
}

// ---------------------------------------------------------------------------
// Retire policy
// ---------------------------------------------------------------------------

/**
 * Decide a worker's retirement from its result + manager verdict.
 * Every finished worker retires (workers are single-intent, fresh
 * context); the reason records why, and a requeue — when the intent
 * still needs work — is a fresh generation, smaller after a
 * slice-exhausted partial review. Accepted work never requeues.
 */
export function decideRetire({
  worker = null, result = null, review = null, history = [],
  now = Date.now(), jobStatus = null,
} = {}) {
  const verdict = review?.verdict ?? null;
  const codes = asArray(review?.codes);
  const priorEmpty = asArray(history)
    .filter((w) => ['stall-empty-2', 'idle-empty'].includes(w.retireReason)
      || (w.emptyCount ?? 0) > 0).length;
  const emptyNow = result != null
    && (!String(result.summary ?? '').trim()
      || (result.tested === false && !(result.toolCalls > 0))
      || (result.emptyReplies ?? 0) >= 2);
  const emptyCount = Math.max(
    num(worker?.emptyCount), num(result?.emptyReplies),
    emptyNow ? priorEmpty + 1 : 0,
  );
  const repeatRatio = num(result?.repeatStats?.repeatRatio);
  const repeatNow = codes.includes('waste') || repeatRatio >= 0.7
    || (result?.repeatStats?.repeatCalls ?? 0) >= 4;
  const slice = num(result?.tokenSlice ?? worker?.tokenSlice);
  const spent = num(result?.tokensUsed ?? worker?.tokensUsed);
  const sliceExhausted = result?.sliceExhausted === true
    || (slice > 0 && spent >= slice && verdict !== 'accept');
  const stepExhausted = result?.stepBudgetExhausted === true
    || (worker?.stepBudget && num(result?.stepsUsed ?? worker?.stepsUsed) >= worker.stepBudget
      && verdict !== 'accept');
  const toolExhausted = result?.toolBudgetExhausted === true
    || ((result?.toolBudget ?? worker?.toolBudget)
      && num(result?.toolCalls ?? worker?.toolCalls) >= num(result?.toolBudget ?? worker?.toolBudget)
      && verdict !== 'accept');
  const pausedDrain = result?.pausedByUser === true || result?.outcome === 'paused';
  const heartbeatAge = worker?.heartbeatAt
    ? now - new Date(worker.heartbeatAt).getTime() : null;
  const idleEmpty = !result && worker
    && (worker.toolCalls ?? 0) === 0
    && heartbeatAge != null && heartbeatAge > POOL_CAPS.heartbeatStaleMs
    && jobStatus !== 'running';

  let reason = null;
  if (pausedDrain && verdict !== 'accept') reason = 'paused';
  else if (verdict === 'accept') reason = 'accepted';
  else if (result?.failed || jobStatus === 'failed' || jobStatus === 'cancelled') reason = 'worker-crash';
  else if (sliceExhausted) reason = 'slice-exhausted';
  else if (emptyCount >= 2) reason = 'stall-empty-2';
  else if (idleEmpty) reason = 'idle-empty';
  else if (repeatNow && verdict !== 'accept') reason = 'repeat';
  else if (toolExhausted) reason = 'tool-budget';
  else if (stepExhausted) reason = 'step-budget';
  else if (verdict === 'escalate') reason = 'escalated';
  else if (verdict === 'drop') reason = 'dropped';
  else if (verdict === 'reject-requeue') reason = 'rejected';
  else if (result) reason = emptyNow ? 'stall-empty-2' : 'accepted';
  if (!reason) return { retire: false, reason: null, requeue: null, emptyCount };

  const needsRequeue = ['slice-exhausted', 'stall-empty-2', 'idle-empty', 'repeat',
    'step-budget', 'tool-budget', 'paused', 'rejected', 'escalated', 'worker-crash'].includes(reason);
  const requeue = needsRequeue
    ? {
      freshGeneration: true,
      generation: (worker?.generation ?? 1) + 1,
      smaller: reason === 'slice-exhausted' || reason === 'repeat',
      tokenSlice: reason === 'slice-exhausted' || reason === 'repeat'
        ? smallerSlice(slice || POOL_CAPS.minSliceTokens * 2) : null,
      partialReview: reason === 'slice-exhausted',
      briefNote: reason === 'slice-exhausted'
        ? 'Pool: previous worker exhausted its token slice; partial result was manager-reviewed. '
          + 'Work a narrower mutation in a fresh generation with a smaller slice — do not repeat the prior attempt.'
        : reason === 'repeat'
          ? 'Pool: previous worker repeated itself; fresh generation must change one variable (header/param/method/auth/host) instead of repeating.'
          : 'Pool: fresh generation worker; do not repeat the prior attempt identically.',
    }
    : null;
  return {
    retire: true, reason, requeue, emptyCount,
    repeatCount: repeatNow ? Math.max(1, num(worker?.repeatCount) + 1) : num(worker?.repeatCount),
    stallCount: ['stall-empty-2', 'idle-empty', 'repeat'].includes(reason)
      ? num(worker?.stallCount) + 1 : num(worker?.stallCount),
  };
}

/**
 * Apply a manager-reviewed result to the registry: retire the worker,
 * and when the intent requeues after slice exhaustion/repeat, shrink
 * its estimate and sharpen its brief for the fresh generation. The
 * intent lifecycle itself stays huntManager.planManagerAction's job.
 */
export function applyWorkerResultToPool(plan, result, review, { at = null } = {}) {
  const p = ensurePlan(plan);
  ensureWorkers(p);
  const worker = (result?.workerId && findWorker(p, result.workerId))
    || (result?.jobId && findWorker(p, result.jobId))
    || activeWorkers(p).find((w) => w.intentId === result?.intentId)
    || null;
  if (!worker) return { applied: false, worker: null, decision: null };
  const history = workersForIntent(p, worker.intentId)
    .filter((w) => w.id !== worker.id);
  const decision = decideRetire({ worker, result, review, history, now: at ? new Date(at).getTime() : Date.now() });
  if (!decision.retire) return { applied: false, worker, decision };
  const cacheHosts = asArray(result?.toolLog)
    .map((t) => hostOfTarget(t?.target ?? t?.host ?? '')).filter(Boolean);
  retireWorker(p, worker.id, {
    reason: decision.reason, at,
    verdict: review?.verdict ?? null, outcome: result?.outcome ?? null,
    tokensUsed: result?.tokensUsed, stepsUsed: result?.stepsUsed,
    toolCalls: result?.toolCalls ?? asArray(result?.toolLog).length,
    emptyCount: decision.emptyCount, repeatCount: decision.repeatCount,
    stallCount: decision.stallCount, cacheHosts,
  });
  const intent = p.intents[worker.intentId] ?? null;
  if (intent && decision.requeue && intent.status === 'queued') {
    if (decision.requeue.tokenSlice) {
      intent.estTokens = Math.min(intent.estTokens ?? decision.requeue.tokenSlice,
        decision.requeue.tokenSlice);
    }
    if (decision.requeue.briefNote && !String(intent.briefDelta ?? '').includes('Pool:')) {
      intent.briefDelta = [intent.briefDelta, decision.requeue.briefNote]
        .filter(Boolean).join('\n').slice(0, 2000);
    }
  }
  return { applied: true, worker, decision };
}

/**
 * Reconcile the registry against job reality before assigning: dead
 * jobs retire as crashes, idle-empty stale workers retire, finished
 * jobs awaiting absorb move to review. Intent requeue itself is the
 * supervisor reconcile's job — this only keeps the registry honest.
 */
export function reconcilePool(plan, { jobsByIntent = {}, now = Date.now() } = {}) {
  const p = ensurePlan(plan);
  ensureWorkers(p);
  const actions = [];
  for (const worker of activeWorkers(p)) {
    const job = jobsByIntent[worker.intentId] ?? null;
    const jobStatus = job?.status ?? null;
    if (jobStatus === 'failed' || jobStatus === 'cancelled') {
      retireWorker(p, worker.id, { reason: 'worker-crash', at: new Date(now).toISOString() });
      actions.push({ workerId: worker.id, intentId: worker.intentId, action: 'retired', reason: 'worker-crash' });
      continue;
    }
    if (jobStatus === 'done' && worker.status !== 'review') {
      worker.status = 'review';
      actions.push({ workerId: worker.id, intentId: worker.intentId, action: 'review' });
      continue;
    }
    const decision = decideRetire({ worker, now, jobStatus });
    if (decision.retire && decision.reason === 'idle-empty') {
      retireWorker(p, worker.id, { reason: 'idle-empty', at: new Date(now).toISOString() });
      actions.push({ workerId: worker.id, intentId: worker.intentId, action: 'retired', reason: 'idle-empty' });
    }
  }
  return { actions, pool: poolSummary(p, { now }) };
}
