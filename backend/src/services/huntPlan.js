/**
 * Planner intent ledger + deterministic planner (Cycle 7; live since
 * the Cycle 9 supervisor assigns intents and enforces the predicate).
 *
 * Bhavesh's architecture: the planner thinks and creates workers, a manager
 * assigns and checks their work, the planner replans from what came back,
 * and the hunt never stops on a model's say-so. The audit found the opposite
 * today: the parent LLM is planner + worker + judge in one, a bounded nudge
 * count converts refusal into "completed", board leads do not block the end,
 * graph intent nodes have no lifecycle, and an empty scope can complete
 * vacuously.
 *
 * The ledger is additive:
 *  - This module is pure (no I/O, no LLM, no tool calls). It turns hunt state
 *    that already exists (frontier next cells, authz matrix next cells,
 *    extracted + board leads, open hypotheses, coverage candidates,
 *    findings) into explicit work intents with a lifecycle, and it defines
 *    the completion predicate a future supervisor will enforce.
 *  - The ledger lives additively as graph.plan in the per-hunt graph.json
 *    (graph version stays 1), written only under huntGraph.withHuntGraph's
 *    lock. Legacy graphs backfill an empty plan.
 *  - agent.js's supervisor generates intents, assigns queued work to
 *    workers, manager-reviews results and replans; board leads and
 *    active intents block completionPredicate, the live completion gate.
 *  - Brakes are untouched: scope, governor, spend, evidence and submission
 *    approval rules neither move nor weaken. An intent is a plan record,
 *    never permission to test anything.
 *
 * Lifecycle (transitionIntent enforces it; illegal moves throw):
 *   queued -> assigned -> running -> review -> accepted -> done
 *                                          \-> rejected -> requeued -> queued
 *   queued/assigned/running/requeued -> blocked | deferred | dropped
 *   blocked -> queued | deferred | dropped
 *   deferred -> queued | blocked | dropped
 *   rejected -> dropped
 * blocked/deferred require a reason (deferred also a deferUntil); dropped
 * requires a reason AND a basis (attempts exhausted, or inapplicable —
 * including refuted / out-of-scope). done/dropped are terminal.
 *
 * Dedup: an intent's dedupKey hashes kind + anchors + cellKeys + leadRef +
 * playbook/family/actor + the normalised MUTATION. A non-terminal intent
 * with the same key suppresses regeneration; so does a dropped or refuted
 * intent, including after it is pruned into the ledger (tombstone). A done
 * intent does NOT suppress: if the source is still open after "done", the
 * planner replans it — that is the never-stops property. A changed mutation
 * is a different key and therefore new work.
 */
import crypto from 'node:crypto';
import { errors } from '../lib/errors.js';
import { browseGate, browseSummary } from './huntBrowse.js';
import { logicCompletionBlockers, logicNext } from './huntLogic.js';

export const PLAN_VERSION = 1;

export const INTENT_KINDS = [
  'browse-first', 'flow', 'logic',
  'frontier-cell', 'authz-cell', 'lead', 'hypothesis', 'coverage',
  'recon-widen', 'verify', 'blind', 'chain', 'report',
];

export const INTENT_STATUSES = [
  'queued', 'assigned', 'running', 'review', 'accepted', 'rejected',
  'requeued', 'blocked', 'deferred', 'done', 'dropped',
];

/** Terminal: no outgoing transitions. Everything else is active work. */
export const TERMINAL_STATUSES = ['done', 'dropped'];
export const ACTIVE_STATUSES = INTENT_STATUSES.filter((s) => !TERMINAL_STATUSES.includes(s));

/** The lifecycle table. transitionIntent is the only way to move. */
export const INTENT_TRANSITIONS = Object.freeze(Object.assign(Object.create(null), {
  queued: ['assigned', 'blocked', 'deferred', 'dropped'],
  assigned: ['running', 'blocked', 'deferred', 'dropped'],
  running: ['review', 'blocked', 'deferred', 'dropped'],
  review: ['accepted', 'rejected'],
  accepted: ['done'],
  rejected: ['requeued', 'dropped'],
  requeued: ['queued', 'blocked', 'deferred', 'dropped'],
  blocked: ['queued', 'deferred', 'dropped'],
  deferred: ['queued', 'blocked', 'dropped'],
  done: [],
  dropped: [],
}));

/**
 * Bounded sizes — a plan must never grow without limit (quota + RAM).
 * intents: hard admission cap (active work is never silently pruned to fit;
 *   generation refuses new intents at the cap instead).
 * historyPerIntent / reviews: ring-trimmed to the newest entries.
 * ledger: terminal-pruning tombstones (dedup memory for dropped/refuted).
 */
export const PLAN_CAPS = Object.freeze({
  intents: 1000,
  historyPerIntent: 20,
  reviews: 500,
  ledger: 1000,
});

export const DEFAULT_MAX_ATTEMPTS = 3;

/** Deterministic cost estimates per kind (planning hints, not spend caps). */
const ESTIMATES = Object.assign(Object.create(null), {
  'browse-first': { estTokens: 6000, estRequests: 12 },
  flow: { estTokens: 5000, estRequests: 6 },
  logic: { estTokens: 7000, estRequests: 10 },
  'frontier-cell': { estTokens: 4000, estRequests: 6 },
  'authz-cell': { estTokens: 4000, estRequests: 4 },
  lead: { estTokens: 5000, estRequests: 6 },
  hypothesis: { estTokens: 5000, estRequests: 6 },
  coverage: { estTokens: 6000, estRequests: 8 },
  'recon-widen': { estTokens: 8000, estRequests: 12 },
  verify: { estTokens: 6000, estRequests: 6 },
  blind: { estTokens: 5000, estRequests: 4 },
  chain: { estTokens: 8000, estRequests: 8 },
  report: { estTokens: 6000, estRequests: 0 },
});

const KIND_BASE_PRIORITY = Object.assign(Object.create(null), {
  'browse-first': 99, flow: 72, logic: 84,
  blind: 95, chain: 88, verify: 82, 'authz-cell': 75, lead: 68,
  hypothesis: 62, 'frontier-cell': 55, coverage: 48, 'recon-widen': 35, report: 25,
});

// ---------------------------------------------------------------------------
// Small pure helpers (no huntGraph import: huntGraph imports this module)
// ---------------------------------------------------------------------------

function clean(value, max = 500) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}
function cleanList(values, maxItems = 12, maxChars = 300) {
  const out = [];
  for (const v of Array.isArray(values) ? values : values == null ? [] : [values]) {
    const s = clean(v, maxChars);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}
function nowIso(at) {
  const d = at ? new Date(at) : new Date();
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}
function clampScore(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.max(0, Math.min(100, n)) * 10) / 10;
}
function hash(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}
/** Mutation identity: case/space/punctuation-insensitive, word-sensitive. */
export function normalizeMutation(value) {
  return clean(value, 500).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
function boundedPush(list, entry, cap) {
  list.push(entry);
  if (list.length > cap) list.splice(0, list.length - cap);
  return list;
}
const asArray = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
const countOf = (v) => (Array.isArray(v) ? v.length : Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0);

/**
 * Truncation accounting (Cycle 15): nothing a cap refuses or a ring drops
 * is silent. Unadmitted work BLOCKS completion until admitted/resolved;
 * dropped audit entries carry an aggregate count + reason. Distinct
 * unadmitted entries are bounded; overflow aggregates by kind and also
 * blocks (it is still unaccounted work, just summarised).
 */
export const TRUNCATION_CAPS = Object.freeze({ unadmittedEntries: 200, droppedKinds: 100, tombstoneHashes: 5000 });
export function ensureTruncation(owner) {
  if (!owner.truncation || typeof owner.truncation !== 'object') owner.truncation = { unadmitted: [], dropped: [], overflow: {} };
  const t = owner.truncation;
  if (!Array.isArray(t.unadmitted)) t.unadmitted = [];
  if (!Array.isArray(t.dropped)) t.dropped = [];
  if (!t.overflow || typeof t.overflow !== 'object') t.overflow = {};
  return t;
}
export function recordUnadmitted(owner, kind, key, reason, { at = null } = {}) {
  if (!owner || typeof owner !== 'object') return null;
  const t = ensureTruncation(owner);
  const k = clean(kind, 60) || 'unknown';
  const id = clean(key, 300) || k;
  const ts = nowIso(at);
  const existing = t.unadmitted.find((e) => e.kind === k && e.key === id);
  if (existing) { existing.count = (existing.count ?? 1) + 1; existing.lastAt = ts; existing.reason = clean(reason, 300) || existing.reason; return existing; }
  if (t.unadmitted.length >= TRUNCATION_CAPS.unadmittedEntries) {
    t.overflow[k] = (t.overflow[k] ?? 0) + 1;
    return null;
  }
  const entry = { kind: k, key: id, count: 1, reason: clean(reason, 300) || 'cap reached', firstAt: ts, lastAt: ts };
  t.unadmitted.push(entry);
  return entry;
}
export function clearUnadmitted(owner, kind, key) {
  if (!owner?.truncation) return false;
  const t = ensureTruncation(owner);
  const before = t.unadmitted.length;
  t.unadmitted = t.unadmitted.filter((e) => !(e.kind === kind && e.key === clean(key, 300)));
  return t.unadmitted.length !== before;
}
export function recordPlanDropped(owner, kind, count, reason, { at = null } = {}) {
  if (!owner || typeof owner !== 'object' || !(count > 0)) return null;
  const t = ensureTruncation(owner);
  const k = clean(kind, 60) || 'unknown';
  const existing = t.dropped.find((e) => e.kind === k);
  if (existing) {
    existing.count += count; existing.reason = clean(reason, 300) || existing.reason; existing.lastAt = nowIso(at);
    return existing;
  }
  if (t.dropped.length >= TRUNCATION_CAPS.droppedKinds) {
    t.overflow[`dropped:${k}`] = (t.overflow[`dropped:${k}`] ?? 0) + count;
    return null;
  }
  const entry = { kind: k, count, reason: clean(reason, 300) || 'ring cap', lastAt: nowIso(at) };
  t.dropped.push(entry);
  return entry;
}
/** Total unadmitted (entries + overflow) across truncation ledgers. */
export function unadmittedTotal(...owners) {
  let total = 0;
  const byKind = {};
  for (const owner of owners) {
    const t = owner?.truncation ?? owner;
    if (!t || typeof t !== 'object') continue;
    for (const e of asArray(t.unadmitted)) { total += 1; byKind[e.kind] = (byKind[e.kind] ?? 0) + 1; }
    for (const [k, v] of Object.entries(t.overflow ?? {})) {
      if (k.startsWith('dropped:')) continue;
      total += countOf(v); byKind[k] = (byKind[k] ?? 0) + countOf(v);
    }
  }
  return { total, byKind };
}

// ---------------------------------------------------------------------------
// Plan document shape
// ---------------------------------------------------------------------------

export function emptyPlan() {
  return {
    version: PLAN_VERSION,
    epoch: 0,
    intents: {}, // id -> intent
    reviews: [], // manager accept/reject records, ring-capped
    ledger: [], // terminal tombstones for dedup after pruning
    lastReplan: null, // { at, epoch, candidates, newIntents, skipped, byKind }
    lastWiden: null, // { at, epoch, newIntents }
    stall: [], // Cycle 9 supervisor stall events (ring-capped, huntSupervisor.js)
    supervisor: null, // Cycle 9 supervisor state (huntSupervisor.ensureSupervisor)
    workers: {}, // Cycle 10 dynamic pool registry (huntPool.ensureWorkers)
    replan: null, // Cycle 11 LLM planner replan + epoch widen (huntReplan.ensureReplan)
    // Cycle 15 completion truth: cap/truncation accounting, fair planner
    // cursors, explicit scope exclusions, tombstone hashes that survive
    // ledger ring-trimming.
    truncation: { unadmitted: [], dropped: [], overflow: {} },
    plannerCursors: {},
    scopeExclusions: [],
    tombstoneHashes: [],
  };
}

/** Normalise a plan document in place (legacy/malformed shapes backfill). */
export function ensurePlan(plan) {
  const p = plan && typeof plan === 'object' ? plan : emptyPlan();
  p.version = PLAN_VERSION;
  p.epoch = Number.isInteger(p.epoch) && p.epoch >= 0 ? p.epoch : 0;
  if (Array.isArray(p.intents)) {
    const byId = {};
    for (const intent of p.intents) if (intent?.id) byId[intent.id] = intent;
    p.intents = byId;
  }
  if (!p.intents || typeof p.intents !== 'object') p.intents = {};
  if (!Array.isArray(p.reviews)) p.reviews = [];
  if (!Array.isArray(p.ledger)) p.ledger = [];
  if (!p.lastReplan || typeof p.lastReplan !== 'object') p.lastReplan = null;
  if (!p.lastWiden || typeof p.lastWiden !== 'object') p.lastWiden = null;
  if (!Array.isArray(p.stall)) p.stall = [];
  if (p.supervisor != null && typeof p.supervisor !== 'object') p.supervisor = null;
  if (!p.workers || typeof p.workers !== 'object' || Array.isArray(p.workers)) p.workers = {};
  if (p.replan != null && typeof p.replan !== 'object') p.replan = null;
  if (!p.truncation || typeof p.truncation !== 'object') p.truncation = { unadmitted: [], dropped: [], overflow: {} };
  if (!Array.isArray(p.truncation.unadmitted)) p.truncation.unadmitted = [];
  if (!Array.isArray(p.truncation.dropped)) p.truncation.dropped = [];
  if (!p.truncation.overflow || typeof p.truncation.overflow !== 'object') p.truncation.overflow = {};
  if (!p.plannerCursors || typeof p.plannerCursors !== 'object') p.plannerCursors = {};
  if (!Array.isArray(p.scopeExclusions)) p.scopeExclusions = [];
  if (!Array.isArray(p.tombstoneHashes)) p.tombstoneHashes = [];
  if (p.reviews.length > PLAN_CAPS.reviews) {
    recordPlanDropped(p, 'reviews', p.reviews.length - PLAN_CAPS.reviews, 'review ring cap; decision preserved on intent.reviewDecision');
    p.reviews.splice(0, p.reviews.length - PLAN_CAPS.reviews);
  }
  if (p.ledger.length > PLAN_CAPS.ledger) {
    recordPlanDropped(p, 'ledger', p.ledger.length - PLAN_CAPS.ledger, 'ledger ring cap; dedup preserved as tombstone hashes');
    p.ledger.splice(0, p.ledger.length - PLAN_CAPS.ledger);
  }
  return p;
}

/** Additive backfill on a graph document: graph.plan, version stays 1. */
export function ensurePlanIn(graph) {
  if (!graph.plan || typeof graph.plan !== 'object') graph.plan = emptyPlan();
  return ensurePlan(graph.plan);
}

export function activeIntents(plan) {
  return Object.values(ensurePlan(plan).intents)
    .filter((i) => ACTIVE_STATUSES.includes(i.status));
}

export function planSummary(plan) {
  const p = ensurePlan(plan);
  const byStatus = {};
  const byKind = {};
  let active = 0;
  for (const intent of Object.values(p.intents)) {
    byStatus[intent.status] = (byStatus[intent.status] ?? 0) + 1;
    byKind[intent.kind] = (byKind[intent.kind] ?? 0) + 1;
    if (ACTIVE_STATUSES.includes(intent.status)) active += 1;
  }
  return {
    version: p.version, epoch: p.epoch,
    intents: Object.keys(p.intents).length, active,
    terminal: Object.keys(p.intents).length - active,
    byStatus, byKind,
    reviews: p.reviews.length, ledger: p.ledger.length,
    workers: Object.keys(p.workers).length,
    replan: p.replan && typeof p.replan === 'object'
      ? {
        totalAccepted: p.replan.totalAccepted ?? 0,
        totalDiscarded: p.replan.totalDiscarded ?? 0,
        lastTrigger: p.replan.lastTrigger ?? null,
        noProgressEpochs: p.replan.noProgressEpochs ?? 0,
        widenEpochs: Array.isArray(p.replan.widenEpochs) ? p.replan.widenEpochs.length : 0,
      }
      : null,
    activeWorkers: Object.values(p.workers).filter((w) => w?.status !== 'retired').length,
    lastReplan: p.lastReplan, lastWiden: p.lastWiden,
  };
}

// ---------------------------------------------------------------------------
// Intent construction + dedup identity
// ---------------------------------------------------------------------------

/**
 * Dedup identity of a unit of work. Title/priority/estimates are NOT part of
 * it (rewording a title is not new work); the mutation IS (changing a
 * different parameter/header/method/actor is new work).
 */
export function dedupKeyFor(intent = {}) {
  const material = [
    clean(intent.kind, 40),
    [...cleanList(intent.anchors, 20, 300)].sort().join(','),
    [...cleanList(intent.cellKeys, 20, 300)].sort().join(','),
    intent.leadRef ? `${clean(intent.leadRef.store, 40)}:${clean(intent.leadRef.id, 120)}` : '',
    clean(intent.playbookId, 80),
    clean(intent.family, 80).toLowerCase(),
    clean(intent.actor, 40),
    normalizeMutation(intent.mutation),
    // Hypothesis work is identified by the hypothesis itself when no lead
    // reference carries it; other kinds carry identity in anchors/cells.
    intent.kind === 'hypothesis' ? clean(intent.hypothesis, 500).toLowerCase() : '',
    intent.sourceRef ? `${clean(intent.sourceRef.store, 40)}:${clean(intent.sourceRef.id, 160)}` : '',
  ].join('|');
  return `${clean(intent.kind, 40) || 'intent'}_${hash(material).slice(0, 24)}`;
}

/**
 * One intent, every field present. Deterministic id when a plan is given:
 * derived from the dedup key plus how many intents with that key the plan
 * (and its ledger) already holds, so a replanned-after-done intent never
 * overwrites the finished one.
 */
export function createIntent(partial = {}, { plan = null, at = null, epoch = null, createdBy = null } = {}) {
  const kind = clean(partial.kind, 40);
  if (!INTENT_KINDS.includes(kind)) throw errors.validation(`Unknown intent kind: ${partial.kind}`);
  const ts = nowIso(at ?? partial.createdAt);
  const dedupKey = partial.dedupKey ? clean(partial.dedupKey, 120) : dedupKeyFor({ ...partial, kind });
  let id = partial.id ? clean(partial.id, 120) : null;
  if (!id) {
    let n = 1;
    if (plan) {
      const p = ensurePlan(plan);
      n += Object.values(p.intents).filter((i) => i.dedupKey === dedupKey).length;
      n += p.ledger.filter((e) => e.dedupKey === dedupKey).length;
    }
    id = `intent_${dedupKey.split('_').slice(1).join('_').slice(0, 16)}_${n}`;
  }
  const estimates = ESTIMATES[kind] ?? { estTokens: 5000, estRequests: 6 };
  const creator = clean(createdBy ?? partial.createdBy ?? 'planner', 80) || 'planner';
  const status = INTENT_STATUSES.includes(partial.status) ? partial.status : 'queued';
  const intent = {
    id,
    dedupKey,
    kind,
    title: clean(partial.title, 200) || `${kind} work`,
    hypothesis: partial.hypothesis ? clean(partial.hypothesis, 500) : null,
    anchors: cleanList(partial.anchors, 20, 300),
    cellKeys: cleanList(partial.cellKeys, 20, 300),
    leadRef: partial.leadRef?.id
      ? { store: clean(partial.leadRef.store, 40) || 'extracted', id: clean(partial.leadRef.id, 120) }
      : null,
    sourceRef: partial.sourceRef?.id
      ? { store: clean(partial.sourceRef.store, 40) || 'planner', id: clean(partial.sourceRef.id, 160) }
      : null,
    playbookId: partial.playbookId ? clean(partial.playbookId, 80) : null,
    family: partial.family ? clean(partial.family, 80).toLowerCase() : null,
    actor: partial.actor ? clean(partial.actor, 40) : null,
    mutation: clean(partial.mutation, 500) || `work the ${kind} intent`,
    expectedSignal: clean(partial.expectedSignal, 500) || 'a recorded outcome that confirms or refutes the hypothesis',
    successCriteria: cleanList(partial.successCriteria, 8, 400).length
      ? cleanList(partial.successCriteria, 8, 400)
      : ['outcome recorded with evidence, or closed with a concrete reason'],
    evidenceRequired: cleanList(partial.evidenceRequired, 8, 300).length
      ? cleanList(partial.evidenceRequired, 8, 300)
      : ['tool result or evidenceRef for the test that was run'],
    priorityScore: clampScore(partial.priorityScore, KIND_BASE_PRIORITY[kind] ?? 50),
    priorityReasons: cleanList(partial.priorityReasons, 6, 160),
    estTokens: Number.isFinite(Number(partial.estTokens)) && partial.estTokens != null
      ? Math.max(0, Math.round(Number(partial.estTokens))) : estimates.estTokens,
    estRequests: Number.isFinite(Number(partial.estRequests)) && partial.estRequests != null
      ? Math.max(0, Math.round(Number(partial.estRequests))) : estimates.estRequests,
    status,
    attempts: Number.isInteger(partial.attempts) && partial.attempts > 0 ? partial.attempts : 0,
    maxAttempts: Number.isInteger(partial.maxAttempts) && partial.maxAttempts > 0
      ? partial.maxAttempts : DEFAULT_MAX_ATTEMPTS,
    assignee: partial.assignee ? clean(partial.assignee, 120) : null,
    // Manager fields (Cycle 8, additive): dispatch deadline, reject count
    // and the sharper brief a requeued intent carries. Queued intents may
    // carry an assignee/deadline before the supervisor dispatches them.
    deadline: partial.deadline ? nowIso(partial.deadline) : null,
    rejectCount: Number.isInteger(partial.rejectCount) && partial.rejectCount > 0 ? partial.rejectCount : 0,
    briefDelta: partial.briefDelta ? clean(partial.briefDelta, 2000) : null,
    leaseUntil: partial.leaseUntil ? nowIso(partial.leaseUntil) : null,
    deferUntil: partial.deferUntil ? nowIso(partial.deferUntil) : null,
    deferReason: partial.deferReason ? clean(partial.deferReason, 500) : null,
    statusReason: partial.statusReason ? clean(partial.statusReason, 500) : null,
    createdBy: creator,
    epoch: Number.isInteger(epoch) ? epoch
      : Number.isInteger(partial.epoch) ? partial.epoch
        : plan ? ensurePlan(plan).epoch : 0,
    parentIntentId: partial.parentIntentId ? clean(partial.parentIntentId, 120) : null,
    // Cycle 16: an intent replaced by a manager escalation drops as
    // 'superseded' pointing at its replacement — not a tombstone: if the
    // escalation dies without resolving the source, the original work
    // may be regenerated instead of being stranded forever.
    dropKind: partial.dropKind ? clean(partial.dropKind, 40) : null,
    supersededBy: partial.supersededBy ? clean(partial.supersededBy, 120) : null,
    // Cycle 11 manager safety gate (additive): state-changing planner
    // proposals carry confirm/own-object constraints the worker brief
    // and tool-level confirmOwnObject gate enforce. Null = no gate.
    safety: partial.safety && typeof partial.safety === 'object'
      ? {
        stateChanging: partial.safety.stateChanging === true,
        confirmRequired: partial.safety.confirmRequired === true,
        ownObjectOnly: partial.safety.ownObjectOnly === true,
        managerGate: clean(partial.safety.managerGate, 60) || null,
      }
      : null,
    source: clean(partial.source, 60) || kind,
    history: Array.isArray(partial.history) && partial.history.length
      ? partial.history.slice(-PLAN_CAPS.historyPerIntent)
      : [{ at: ts, from: null, to: status, by: creator, reason: 'generated' }],
    result: partial.result && typeof partial.result === 'object' ? partial.result : null,
    createdAt: ts,
    updatedAt: ts,
  };
  return intent;
}

/**
 * Whether an existing intent/ledger entry suppresses regeneration.
 * A 'superseded' drop (manager escalation replaced it, Cycle 16)
 * suppresses only while its replacement is still active — the pair is
 * one unit of work, never two; once the replacement is terminal the
 * source may be replanned rather than stranded by a tombstone.
 */
export function intentSuppressesRegeneration(entry, plan = null) {
  if (!entry) return false;
  if (entry.status === 'dropped' && entry.dropKind === 'superseded') {
    if (!plan?.intents) return true;
    const entryId = entry.id ?? entry.intentId ?? null;
    return Object.values(plan.intents).some((i) => ACTIVE_STATUSES.includes(i.status)
      && (i.id === entry.supersededBy || (entryId && i.parentIntentId === entryId)));
  }
  if (entry.status === 'dropped') return true;
  if (entry.result?.outcome === 'refuted' || entry.outcome === 'refuted') return true;
  // Non-terminal work already covers this unit. Done work does not: a source
  // still open after done is replanned (planner never stops).
  return ACTIVE_STATUSES.includes(entry.status);
}

function ledgerEntryFor(intent, at, reason = null) {
  return {
    dedupKey: intent.dedupKey,
    intentId: intent.id,
    kind: intent.kind,
    status: intent.status,
    outcome: intent.result?.outcome ?? null,
    dropKind: intent.dropKind ?? null,
    supersededBy: intent.supersededBy ?? null,
    reason: clean(reason ?? intent.statusReason ?? intent.deferReason, 500) || null,
    at: nowIso(at),
  };
}

function recordLedger(plan, intent, at, reason = null) {
  const p = ensurePlan(plan);
  // Tombstone hash survives ledger ring-trimming, so dropped/refuted work
  // is never regenerated just because its ledger entry aged out.
  if ((intent.status === 'dropped' && intent.dropKind !== 'superseded')
    || intent.result?.outcome === 'refuted') {
    const h = hash(intent.dedupKey).slice(0, 24);
    if (!p.tombstoneHashes.includes(h)) {
      if (p.tombstoneHashes.length >= TRUNCATION_CAPS.tombstoneHashes) {
        recordUnadmitted(p, 'tombstone-hash', h, 'tombstone hash cap reached; dropped/refuted dedup memory full', { at });
      } else p.tombstoneHashes.push(h);
    }
  }
  if (p.ledger.some((e) => e.intentId === intent.id && e.status === intent.status)) return;
  const before = p.ledger.length;
  boundedPush(p.ledger, ledgerEntryFor(intent, at, reason), PLAN_CAPS.ledger);
  if (before >= PLAN_CAPS.ledger) {
    recordPlanDropped(p, 'ledger', 1, 'ledger ring cap; dedup preserved as tombstone hashes', { at });
  }
}

/**
 * Enforce caps: history/reviews/ledger ring-trimmed; terminal intents over
 * the intent cap are pruned oldest-first into the ledger (tombstone keeps
 * dropped/refuted dedup alive). Active intents are never pruned to fit —
 * if active work alone exceeds the cap, overCap reports it honestly and
 * generation admits nothing new until it drains.
 */
export function prunePlan(plan, { at = null } = {}) {
  const p = ensurePlan(plan);
  let historyDropped = 0;
  for (const intent of Object.values(p.intents)) {
    if (Array.isArray(intent.history) && intent.history.length > PLAN_CAPS.historyPerIntent) {
      historyDropped += intent.history.length - PLAN_CAPS.historyPerIntent;
      intent.history.splice(0, intent.history.length - PLAN_CAPS.historyPerIntent);
    }
  }
  if (historyDropped) recordPlanDropped(p, 'intent-history', historyDropped, 'per-intent history ring cap; latest transitions kept', { at });
  if (p.reviews.length > PLAN_CAPS.reviews) {
    recordPlanDropped(p, 'reviews', p.reviews.length - PLAN_CAPS.reviews, 'review ring cap; decision preserved on intent.reviewDecision', { at });
    p.reviews.splice(0, p.reviews.length - PLAN_CAPS.reviews);
  }
  if (p.ledger.length > PLAN_CAPS.ledger) {
    recordPlanDropped(p, 'ledger', p.ledger.length - PLAN_CAPS.ledger, 'ledger ring cap; dedup preserved as tombstone hashes', { at });
    p.ledger.splice(0, p.ledger.length - PLAN_CAPS.ledger);
  }
  let pruned = 0;
  const excess = Object.keys(p.intents).length - PLAN_CAPS.intents;
  if (excess > 0) {
    const terminal = Object.values(p.intents)
      .filter((i) => TERMINAL_STATUSES.includes(i.status))
      .sort((a, b) => String(a.updatedAt ?? a.createdAt).localeCompare(String(b.updatedAt ?? b.createdAt))
        || String(a.id).localeCompare(String(b.id)));
    for (const intent of terminal.slice(0, excess)) {
      recordLedger(p, intent, at, 'pruned-terminal');
      delete p.intents[intent.id];
      pruned += 1;
    }
  }
  return {
    pruned,
    intents: Object.keys(p.intents).length,
    overCap: Math.max(0, Object.keys(p.intents).length - PLAN_CAPS.intents),
    ledger: p.ledger.length,
    reviews: p.reviews.length,
  };
}

// ---------------------------------------------------------------------------
// Lifecycle transitions
// ---------------------------------------------------------------------------

function requireReason(reason, action) {
  const text = clean(reason, 500);
  // Concrete, not a token: "hard" / "done" / "n/a" never waive work.
  if (text.length < 20) throw errors.validation(`A concrete reason (20+ chars) is required to ${action} an intent`);
  return text;
}
/** Concrete close/waiver reason shared by completion accounting. */
export function concreteReason(value, min = 20) {
  const text = clean(value, 500);
  return text.length >= min && !/^(n\/?a|none|done|hard|blocked|skipped|no|yes|ok)[.! ]*$/i.test(text);
}

/**
 * Move one intent through the lifecycle. Two call shapes:
 *   transitionIntent(plan, intentId, to, opts)  — ledger-aware (reviews +
 *     dropped/refuted tombstones recorded on the plan)
 *   transitionIntent(intent, to, opts)          — bare intent
 * Illegal moves throw validation and change nothing.
 *
 * opts: { by, reason, assignee, leaseUntil, deferUntil, result,
 *         inapplicable, refuted, dropKind, at }
 *  - assigned: assignee required (opts or already on the intent)
 *  - running: attempts increments
 *  - review: a result (opts.result or existing) is required — the manager
 *    checks work, not claims
 *  - accepted/rejected: a review record is appended (plan shape);
 *    rejected requires a reason
 *  - blocked: reason required; deferred: reason + deferUntil required
 *  - dropped: reason + basis (attempts >= maxAttempts, or inapplicable /
 *    refuted / dropKind in attempts-exhausted|inapplicable|refuted|
 *    out-of-scope|duplicate)
 */
export function transitionIntent(planOrIntent, intentIdOrTo, toOrOpts = {}, maybeOpts = {}) {
  let plan = null;
  let intent = null;
  let to = null;
  let opts = {};
  if (planOrIntent && typeof planOrIntent === 'object' && planOrIntent.intents) {
    plan = ensurePlan(planOrIntent);
    intent = plan.intents[intentIdOrTo] ?? null;
    if (!intent) throw errors.notFound('Intent');
    to = toOrOpts;
    opts = maybeOpts ?? {};
  } else {
    intent = planOrIntent;
    to = intentIdOrTo;
    opts = toOrOpts ?? {};
  }
  if (!intent || typeof intent !== 'object') throw errors.validation('An intent is required');
  if (!INTENT_STATUSES.includes(to)) throw errors.validation(`Unknown intent status: ${to}`);
  const from = intent.status;
  const allowed = INTENT_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    throw errors.validation(
      `Illegal intent transition ${from} -> ${to} (allowed from ${from}: ${allowed.join(', ') || 'none — terminal'})`,
    );
  }
  const ts = nowIso(opts.at);
  const by = clean(opts.by ?? 'manager', 120) || 'manager';
  let reason = opts.reason ? clean(opts.reason, 500) : null;

  // Validate everything before mutating, so a throw changes nothing.
  if (to === 'assigned' && !clean(opts.assignee ?? intent.assignee, 120)) {
    throw errors.validation('An assignee is required to assign an intent');
  }
  if (to === 'review' && !(opts.result ?? intent.result)) {
    throw errors.validation('A result is required to submit an intent for review (the manager checks work, not claims)');
  }
  if (to === 'rejected') reason = requireReason(reason, 'reject');
  if (to === 'blocked') reason = requireReason(reason, 'block');
  if (to === 'deferred') {
    reason = requireReason(reason, 'defer');
    if (!opts.deferUntil || Number.isNaN(new Date(opts.deferUntil).getTime())) {
      throw errors.validation('A deferUntil time is required to defer an intent');
    }
    if (opts.at && new Date(opts.deferUntil).getTime() <= new Date(ts).getTime()) {
      throw errors.validation('deferUntil must be in the future');
    }
  }
  if (to === 'dropped') {
    reason = requireReason(reason, 'drop');
    const basis = (intent.attempts ?? 0) >= (intent.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)
      || opts.inapplicable === true || opts.refuted === true
      || ['attempts-exhausted', 'inapplicable', 'refuted', 'out-of-scope', 'duplicate', 'superseded'].includes(opts.dropKind);
    if (!basis) {
      throw errors.validation(
        'Dropping an intent requires attempts exhausted or an inapplicable/refuted basis — work is not dropped for being hard',
      );
    }
  }

  if (opts.result && typeof opts.result === 'object') {
    intent.result = {
      outcome: clean(opts.result.outcome, 60) || null,
      summary: clean(opts.result.summary, 1000) || null,
      evidenceRefs: asArray(opts.result.evidenceRefs).slice(0, 20),
      ...(opts.result.carriedReason ? { carriedReason: clean(opts.result.carriedReason, 500) } : {}),
    };
  }
  if (to === 'assigned') {
    intent.assignee = clean(opts.assignee ?? intent.assignee, 120);
    intent.leaseUntil = opts.leaseUntil ? nowIso(opts.leaseUntil) : intent.leaseUntil ?? null;
  }
  if (to === 'running') intent.attempts = (intent.attempts ?? 0) + 1;
  if (to === 'queued') {
    // Back in the queue (requeue cycle / unblocked / defer expired): the old
    // lease and defer no longer apply; the assignee is released.
    intent.assignee = null;
    intent.leaseUntil = null;
    intent.deferUntil = null;
    intent.deferReason = null;
  }
  if (to === 'blocked' || to === 'deferred') {
    intent.deferReason = reason;
    if (to === 'deferred') intent.deferUntil = nowIso(opts.deferUntil);
  }
  if (reason) intent.statusReason = reason;
  if (to === 'dropped') {
    intent.dropKind = clean(opts.dropKind, 40) || intent.dropKind || null;
    if (opts.supersededBy) intent.supersededBy = clean(opts.supersededBy, 120);
  }
  intent.status = to;
  intent.updatedAt = ts;
  if (!Array.isArray(intent.history)) intent.history = [];
  if (Array.isArray(intent.history) && intent.history.length >= PLAN_CAPS.historyPerIntent && plan) {
    recordPlanDropped(plan, 'intent-history', 1, 'per-intent history ring cap; latest transitions kept', { at: ts });
  }
  boundedPush(intent.history, { at: ts, from, to, by, reason }, PLAN_CAPS.historyPerIntent);

  if (to === 'accepted' || to === 'rejected') {
    intent.reviewDecision = { decision: to, at: ts, by, reason };
  }
  if (plan && (to === 'accepted' || to === 'rejected')) {
    const beforeReviews = plan.reviews.length;
    boundedPush(plan.reviews, {
      intentId: intent.id, at: ts, by, decision: to, reason,
      resultOutcome: intent.result?.outcome ?? null,
    }, PLAN_CAPS.reviews);
    if (beforeReviews >= PLAN_CAPS.reviews) {
      recordPlanDropped(plan, 'reviews', 1, 'review ring cap; decision preserved on intent.reviewDecision', { at: ts });
    }
  }
  if (plan && (to === 'dropped' || intent.result?.outcome === 'refuted')) {
    recordLedger(plan, intent, ts, reason);
  }
  return intent;
}

// ---------------------------------------------------------------------------
// Deterministic planner: hunt state -> candidate intents (pure)
// ---------------------------------------------------------------------------

const TESTING_TOOLS = ['http_fetch', 'http_probe', 'differential_test', 'browser_open', 'run_command', 'analyze_js', 'discover_params'];
const SEVERITY_PRIORITY = Object.assign(Object.create(null), { critical: 92, high: 82, medium: 70, low: 58, info: 45 });

function findingClass(f) {
  // Derived from proof legs, never from a claimed verificationClass:
  // blind-passed alone, evidence+tautological retest, or a bare verified
  // status without steps must not read as a stronger class here either.
  const steps = String(f?.reproduction ?? '').trim().length > 0;
  const refs = asArray(f?.evidenceRefs).filter((r) => r?.id && r?.hash
    && !['retest', 'blind-treatment', 'blind-control'].includes(r.tool));
  const retestOk = f?.retest?.scopeChecked === true && f?.retest?.outcome === 'reproduced';
  const blindOk = f?.blindCheck?.outcome === 'passed'
    && f?.blindCheck?.checks?.scopeChecked === true
    && refs.some((r) => r.id === f.blindCheck.boundEvidenceId);
  if (f?.status === 'verified' && steps && refs.length && retestOk && blindOk) return 'evidence-verified';
  const tautological = f?.retest?.blind !== true
    && f?.retest?.expect?.status == null && !f?.retest?.expect?.bodyContainsHash;
  if (steps && refs.length && retestOk && !tautological) return 'evidence-candidate';
  if (f?.status === 'verified' && steps && f?.reproduced !== false) return 'legacy-verified';
  return 'suspected';
}
function findingRefOf(f) {
  const id = f?.fingerprint ?? f?.id ?? null;
  return id ? { store: 'finding', id: String(id) } : null;
}
/**
 * A candidate is carried only with a CONCRETE blocker (40+ chars naming
 * what prevents the blind pair) and never after a FAILED blind check:
 * a failed pair refutes/downgrades, it does not waive. "abc" carries
 * nothing. Shared by planner generation and the completion predicate.
 */
export function candidateCarried(f) {
  const raw = f?.carried ?? f?.carriedCandidate ?? null;
  const reason = clean(
    (raw && typeof raw === 'object' ? raw.reason : null)
    ?? f?.carriedReason ?? f?.blindCarriedReason ?? f?.carriedWithReason, 500);
  const blind = f?.blindCheck?.outcome ?? f?.blindOutcome ?? raw?.blindOutcome ?? null;
  if (blind === 'failed' || blind === 'passed') return false;
  if (reason.length < 40) return false;
  return /(account|credential|vault|marker|control|evidence|actor|access|blocked|cannot|gate|approval|session|object)/i.test(reason);
}
export function candidateResolved(f) {
  if (findingClass(f) !== 'evidence-candidate') return true;
  const blind = f?.blindCheck?.outcome ?? f?.blindOutcome ?? null;
  if (blind === 'passed') return true;
  if (blind === 'failed') return false; // failed blind = unresolved, always
  return candidateCarried(f);
}
function anchorOf(target) {
  const t = clean(target, 300);
  return t ? [t] : [];
}

/**
 * Build candidate intent partials from every deterministic source. Order is
 * stable; generateIntents ranks by priorityScore (stable within a score, so
 * frontier/coverage priorityContext order survives).
 */
const FLOW_INTENT_MAP = Object.assign(Object.create(null), {
  auth: { family: 'auth-session', playbookId: 'auth-session', mutation: 'test the discovered auth flow session handling changing one variable at a time (fixation, logout invalidation, credential stuffing defences within program rules)' },
  'password-reset': { family: 'auth-session', playbookId: 'auth-session', mutation: 'test the discovered password-reset flow token entropy expiry reuse and host-header handling changing one variable at a time' },
  search: { family: 'injection', playbookId: 'injection', mutation: 'test the discovered search flow input handling with benign markers then injection families changing one variable at a time' },
  cart: { family: 'business-logic', playbookId: 'business-logic', mutation: 'test the discovered cart flow price quantity and coupon logic on your own cart changing one variable at a time' },
  checkout: { family: 'business-logic', playbookId: 'business-logic', mutation: 'test the discovered checkout flow total discount and step-skipping logic on your own order changing one variable at a time, never completing a real payment' },
  payment: { family: 'business-logic', playbookId: 'business-logic', mutation: 'test the discovered payment flow amount currency and callback logic with your own test object changing one variable at a time, never moving real money' },
  profile: { family: 'access-control', playbookId: 'idor-access-control', mutation: 'differential-test the discovered profile flow object access as unauth A and B changing only the actor' },
  account: { family: 'access-control', playbookId: 'idor-access-control', mutation: 'differential-test the discovered account flow object access as unauth A and B changing only the actor' },
  upload: { family: 'file-handling', playbookId: 'file-upload', mutation: 'test the discovered upload flow file type size and storage handling with a harmless test file changing one variable at a time' },
  download: { family: 'access-control', playbookId: 'idor-access-control', mutation: 'differential-test the discovered download flow object access and path handling as unauth A and B changing one variable at a time' },
  admin: { family: 'access-control', playbookId: 'broken-function-auth', mutation: 'differential-test the discovered admin-ish flow function access as unauth A and B changing only the actor' },
  form: { family: 'xss', playbookId: 'xss', mutation: 'test the discovered form input reflection and stored rendering with a benign marker changing one variable at a time' },
  api: { family: 'api-exposure', playbookId: 'api-bola', mutation: 'test the discovered API flow object authorization and excessive data exposure as unauth A and B changing one variable at a time' },
  content: { family: 'xss', playbookId: 'xss', mutation: 'test the discovered content flow stored rendering with a benign marker changing one variable at a time' },
  comment: { family: 'xss', playbookId: 'xss', mutation: 'test the discovered comment flow stored rendering with a benign marker changing one variable at a time' },
  redirect: { family: 'ssrf-redirect', playbookId: 'open-redirect', mutation: 'test the discovered redirect flow destination validation with an example.invalid target changing one variable at a time' },
  'import-export': { family: 'file-handling', playbookId: 'file-upload', mutation: 'test the discovered import export flow file parsing and object access with a harmless test file changing one variable at a time' },
  settings: { family: 'access-control', playbookId: 'idor-access-control', mutation: 'differential-test the discovered settings flow object access as unauth A and B changing only the actor' },
});

function candidatePartials(sources) {
  const out = [];
  const push = (partial) => { if (partial) out.push(partial); };

  // Browse-first gate (Cycle 19): while a required host is unaccounted,
  // the planner emits ONLY browse intents — attack/testing intents are
  // deferred, never generated, until browse is accounted or waived with
  // a recorded reason. Assignment layers enforce the same gate for
  // intents queued before the phase existed.
  const browseState = sources.browseFirst ?? sources.graph?.browseFirst ?? null;
  const browse = browseState ? browseGate(browseState) : null;
  if (browse?.required && !browse.accounted) {
    for (const host of browse.unaccounted) {
      push({
        kind: 'browse-first', source: 'browse-first',
        title: `Browse ${clean(host.asset, 160)} like a real user before attacking`,
        hypothesis: `${clean(host.asset, 160)} exposes features and flows that must be understood from real browsing before any attack intent is planned`,
        anchors: anchorOf(host.wildcard ? host.asset : (host.seedPattern ?? host.asset)),
        sourceRef: { store: 'browse', id: host.key },
        family: 'recon', actor: 'unauth',
        mutation: `browse ${clean(host.asset, 160)} read-only like a real user: open the seed page, follow in-scope navigation links, inventory features and flows (auth search cart checkout profile upload admin forms APIs), record each page and flow with record_browse_observation backed by evidenceRefs, note login captcha or bot walls as blocked, and never submit pay delete or log out during browsing`,
        expectedSignal: 'tool-derived pages and a flow inventory for this host, or a recorded blocked/waiver accounting',
        successCriteria: [
          'at least 3 distinct tool-derived page patterns visited (or a tool-backed inventory close-out for a smaller site)',
          'feature/flow inventory recorded with evidenceRefs (auth/search/cart/checkout/profile/upload/admin/forms/APIs as present, or tool-backed no-flows)',
          'blocked flows (login wall, captcha, botwall, unreachable) recorded with reasons; claimed-only browsing does not satisfy the gate',
          'read-only only: no form submits that mutate, pay or delete, no logout, no out-of-scope links followed',
        ],
        evidenceRequired: ['browser_open/http_fetch evidenceRefs per recorded page', 'record_browse_observation entries backed by those refs'],
        priorityScore: 99,
        priorityReasons: ['browse-first-unaccounted'],
        estTokens: 6000, estRequests: 12,
      });
    }
    return out;
  }

  // Business-logic intents (Cycle 23): one intent per workflow with
  // unaccounted high-risk abuse cases (money/state flows first). This
  // is the stateful mechanism — declare transitions/invariants, run
  // cases through the code-judged executor, or close with a recorded
  // basis — and it supersedes the generic flow intent for the same
  // money flow (dedup below), while frontier business-logic cells and
  // authz cells stay their own denominators.
  const logicState = sources.logic ?? sources.graph?.logic ?? null;
  const logicWorkflows = new Map();
  if (logicState) {
    for (const next of logicNext({ logic: logicState }, { limit: 64 })) {
      if (!logicWorkflows.has(next.workflowId)) logicWorkflows.set(next.workflowId, []);
      logicWorkflows.get(next.workflowId).push(next);
    }
    for (const [workflowId, cases] of [...logicWorkflows.entries()].slice(0, 8)) {
      const head = cases[0];
      push({
        kind: 'logic', source: 'business-logic',
        title: `Work business-logic abuse cases on ${head.workflowKind} flow ${clean(head.pattern ?? head.host, 160)}`,
        hypothesis: `The ${head.workflowKind} workflow on ${clean(head.pattern ?? head.host, 160)} violates a money/state invariant under abuse (skip-step, tamper, replay, race, coupon, cross-account)`,
        anchors: anchorOf(head.pattern ? `endpoint:${head.pattern}` : `host:${head.host}`),
        sourceRef: { store: 'logic', id: workflowId },
        playbookId: 'business-logic', family: 'business-logic',
        actor: 'A',
        mutation: `business_logic list workflow ${workflowId}, declare its transitions invariants and observation endpoint from browsed reality (own test objects only), then run the unaccounted high-risk abuse cases (${cases.map((c) => c.kind).slice(0, 6).join(', ')}) changing one variable at a time, or close each with a recorded basis and reason; never complete a real-money checkout, payment steps only in declared sandbox test mode under the amount cap`,
        expectedSignal: 'code-judged invariant verdict per case (held / violated-candidate / inconclusive / blocked with reason)',
        successCriteria: [
          'every high-risk abuse case on this workflow is accounted (held, violated candidate handed to verify_finding blind, or closed/blocked with basis+reason)',
          'claimed transitions labelled; a violation is never called a finding before the blind pair passes',
          'payment gates respected: no real instrument, no real-money checkout, sandbox/test amounts only',
        ],
        evidenceRequired: ['business_logic executor evidenceRefs per run case', 'invariant verdicts from the executor, not summary prose'],
        priorityScore: 88,
        priorityReasons: [`logic-${head.workflowKind}`, 'unaccounted-high-risk-cases'],
      });
    }
  }
  const logicMoneyHosts = new Set([...logicWorkflows.values()].flat()
    .map((c) => `${c.host}|${c.workflowKind}`));

  // Flow-derived intents (Cycle 19): testing work anchored to flows a
  // real browse discovered (tool-backed only), deduped against frontier/
  // authz candidates for the same host+family below and against the
  // ledger by dedupKey. Economics ordering rides priorityScore.
  const flowCandidates = [];
  if (browse?.required && browse.accounted) {
    const summary = browseSummary(browseState);
    const frontierFamilies = new Set([
      ...asArray(sources.frontierNext ?? sources.frontier?.next)
        .map((c) => `${String(c.assetKey ?? '').replace(/^(host|endpoint):/, '').split('/')[0].replace(/:\d+$/, '')}|${clean(c.riskFamily ?? c.family, 80).toLowerCase()}`),
      // Full frozen-frontier family set (not just the next slice): a flow
      // whose family the frontier already covers on this host is the
      // frontier cell's work, not duplicate flow work.
      ...asArray(sources.frontierFamilies).map((f) => clean(f, 240).toLowerCase()),
    ]);
    const authzHosts = new Set(asArray(sources.authzNext ?? sources.authz?.next)
      .map((c) => `${clean(c.host, 160)}|access-control`));
    for (const host of browse.hosts) {
      for (const flow of asArray(host.flows).filter((f) => f.provenance === 'tool')) {
        const map = FLOW_INTENT_MAP[flow.kind];
        if (!map) continue;
        const flowHost = String(flow.pattern ?? '').split('/')[0].replace(/:\d+$/, '');
        if (frontierFamilies.has(`${flowHost}|${map.family}`)
          || authzHosts.has(`${flowHost}|${map.family}`)) continue;
        // Cycle 23 dedup: a logic workflow already owns this money flow.
        if (logicMoneyHosts.has(`${flowHost}|${flow.kind}`)) continue;
        flowCandidates.push({
          kind: 'flow', source: 'browse-flow',
          title: `Test discovered ${flow.kind} flow on ${clean(flow.pattern, 160)}`,
          hypothesis: `The ${flow.kind} flow discovered by browsing ${clean(flow.pattern, 160)} misbehaves under the ${map.family} checks`,
          anchors: anchorOf(flow.assetKey ?? `endpoint:${flow.pattern}`),
          sourceRef: { store: 'flow', id: flow.id },
          playbookId: map.playbookId, family: map.family,
          actor: flow.actor ?? 'unauth',
          mutation: map.mutation,
          expectedSignal: 'response differs from the browsed baseline in a way the family predicts, or a clean negative',
          successCriteria: [
            'flow tested with a testing tool as the named actor, outcome recorded',
            'state-changing steps only on your own test object with existing confirm guards; never pay/delete/logout another session',
          ],
          evidenceRequired: ['testing tool result against the flow pattern', 'evidenceRef when the response is interesting'],
          priorityScore: Math.min(92, 72 + (['checkout', 'payment', 'admin', 'upload', 'auth'].includes(flow.kind) ? 12 : 0)),
          priorityReasons: [`browse-flow-${flow.kind}`, ...(summary.toolPages ? ['browse-first-accounted'] : [])],
        });
      }
    }
    const page = Math.max(0, Math.round(Number(sources.pageOffset) || 0));
    const capped = flowCandidates.length > 12
      ? Array.from({ length: 12 }, (_, i) => flowCandidates[(page * 12 + i) % flowCandidates.length])
      : flowCandidates;
    for (const partial of capped) push(partial);
  }

  // Frontier next cells (frontierStatus with priorityContext upstream).
  const frontierNext = asArray(sources.frontierNext ?? sources.frontier?.next ?? sources.frontierStatus?.next);
  for (const cell of frontierNext) {
    if (!cell?.key && !cell?.assetKey) continue;
    const family = clean(cell.riskFamily ?? cell.family, 80).toLowerCase() || 'general';
    const actor = clean(cell.actor, 40) || 'unauth';
    push({
      kind: 'frontier-cell', source: 'frontier',
      title: `Test ${family} on ${clean(cell.assetKey, 160)} as ${actor}`,
      hypothesis: `The ${family} surface of ${clean(cell.assetKey, 160)} misbehaves for actor ${actor} when one variable changes`,
      anchors: anchorOf(cell.assetKey),
      cellKeys: cell.key ? [cell.key] : [`${cell.assetKey}|${family}|${actor}`],
      family, actor,
      mutation: `test ${family} as ${actor} changing one variable at a time`,
      expectedSignal: 'response differs from the baseline in a way the family predicts, or a clean negative',
      successCriteria: [
        'cell tested with a testing tool as the named actor, outcome recorded',
        'or cell closed with a recorded reason (close_frontier_cells) where the group cannot apply',
      ],
      evidenceRequired: ['testing tool result against the asset', 'evidenceRef when the response is interesting'],
      priorityScore: cell.priorityScore ?? KIND_BASE_PRIORITY['frontier-cell'],
      priorityReasons: [...asArray(cell.priorityReasons), 'frontier-unaccounted'],
    });
  }

  // Authz matrix next cells. Leak -> blind (blind feeder rides along);
  // suspected/unknown -> authz-cell differential work.
  const authzNext = asArray(sources.authzNext ?? sources.authz?.next);
  for (const cell of authzNext) {
    if (!cell?.resourceKey) continue;
    const actor = clean(cell.actor, 40) || 'unauth';
    const target = `${clean(cell.host, 160)}${clean(cell.pathTemplate, 200)}`;
    const feeder = cell.feeder ?? cell.blindFeeder ?? null;
    if (cell.state === 'leak') {
      push({
        kind: 'blind', source: 'authz-leak',
        title: `Blind-check authz leak ${clean(cell.method, 10) || 'GET'} ${target} as ${actor}`,
        hypothesis: `Actor ${actor} receives the owner's data from ${target} (matrix leak, unverified until blind passes)`,
        anchors: anchorOf(`endpoint:${target}`),
        cellKeys: [`${cell.resourceKey}|${actor}`],
        sourceRef: { store: 'authz', id: cell.resourceKey },
        family: 'access-control', actor, playbookId: 'idor-access-control',
        mutation: `blind treatment control pair as ${actor} with a marker only the owner data carries`,
        expectedSignal: 'marker present in treatment, absent from the code-built control',
        successCriteria: [
          'verify_finding blind treatment/control pair run and outcome recorded (passed or failed)',
          'leak never called a finding before the blind pair passes',
        ],
        evidenceRequired: [
          ...(feeder?.evidenceRefs?.length ? [`feeder evidenceRefs: ${feeder.evidenceRefs.map((r) => r?.id ?? r).join(', ')}`] : []),
          'bound captured evidence for the treatment request',
          'blind treatment/control evidence pair',
        ],
        priorityScore: 95,
        priorityReasons: ['authz-leak-unverified', ...(feeder ? ['blind-feeder-ready'] : [])],
      });
    } else {
      push({
        kind: 'authz-cell', source: 'authz',
        title: `Resolve authz cell ${clean(cell.method, 10) || 'GET'} ${target} as ${actor} (${clean(cell.state, 30) || 'unknown'})`,
        hypothesis: `Actor ${actor} can reach ${target} beyond the expected ${clean(cell.expected, 30) || 'unknown'} access`,
        anchors: anchorOf(`endpoint:${target}`),
        cellKeys: [`${cell.resourceKey}|${actor}`],
        sourceRef: { store: 'authz', id: cell.resourceKey },
        family: 'access-control', actor, playbookId: 'idor-access-control',
        mutation: `differential replay as ${actor} against the owner baseline changing only the actor`,
        expectedSignal: 'denied (401/403/login/empty) or owner data returned to the wrong actor',
        successCriteria: [
          'cell classified allowed/denied/leak/suspected from a fresh observation',
          'or cell closed with a recorded reason',
        ],
        evidenceRequired: ['differential_test observation for the named actor'],
        priorityScore: cell.state === 'suspected' ? 86 : 66,
        priorityReasons: [`authz-${clean(cell.state, 30) || 'unknown'}`, ...(cell.stale ? ['stale-observation'] : [])],
      });
    }
  }

  // Extracted open leads (huntLeads store).
  const extracted = asArray(sources.extractedLeads ?? sources.leads)
    .filter((l) => l && (l.status == null || l.status === 'open'));
  for (const lead of extracted) {
    const mutationByKind = {
      endpoint: 'fetch the endpoint then mutate one parameter header or method',
      url: 'fetch the url then mutate one parameter header or method',
      param: `mutate the ${clean(lead.detail, 80)} parameter value and compare against baseline`,
      'api-key': 'verify the key read-only and non-destructively per program rules',
      comment: 'fetch the source file and test what the comment reveals',
      hypothesis: 'test the hypothesis changing one variable at a time',
    };
    push({
      kind: 'lead', source: 'lead-extracted',
      title: `Follow ${clean(lead.kind, 40) || 'lead'} lead on ${clean(lead.target, 160)}`,
      hypothesis: clean(lead.detail, 500) || 'this lead leads to testable surface',
      anchors: anchorOf(lead.target),
      leadRef: lead.id ? { store: 'extracted', id: lead.id } : null,
      mutation: lead.mutation ? clean(lead.mutation, 500) : mutationByKind[lead.kind] ?? mutationByKind.hypothesis,
      expectedSignal: 'the lead confirms as testable surface or is refuted by a recorded test',
      successCriteria: [
        'lead followed up with a testing tool and outcome recorded',
        'or lead dropped with a concrete reason',
      ],
      evidenceRequired: ['testing tool result against the lead target'],
      priorityScore: lead.priorityScore ?? (lead.priority === 1 ? 78 : lead.priority === 2 ? 66 : 54),
      priorityReasons: [...asArray(lead.priorityReasons), `extracted-${clean(lead.kind, 40) || 'lead'}`],
    });
  }

  // Board leads (huntBoard store): open / assigned / escalated. Shadow-
  // counted by the guard this cycle; the predicate already blocks on them.
  const board = asArray(sources.boardLeads)
    .filter((l) => l && ['open', 'assigned', 'escalated'].includes(l.status ?? 'open'));
  for (const lead of board) {
    push({
      kind: 'lead', source: 'lead-board',
      title: clean(lead.title, 200) || `Board lead on ${clean(lead.target, 160)}`,
      hypothesis: clean(lead.hypothesis, 500) || 'board hypothesis is testable',
      anchors: anchorOf(lead.target),
      leadRef: lead.id ? { store: 'board', id: lead.id } : null,
      playbookId: lead.playbookId || null,
      family: lead.family || null,
      mutation: lead.mutation ? clean(lead.mutation, 500)
        : `test the board hypothesis on ${clean(lead.target, 160)} changing one variable at a time`,
      expectedSignal: 'the hypothesised change produces the predicted response difference, or a clean refutation',
      successCriteria: [
        'hypothesis tested with a testing tool and outcome recorded on the board',
        'or lead refuted/dropped with a concrete reason',
      ],
      evidenceRequired: ['testing tool result', 'evidenceRef when the response is interesting'],
      priorityScore: Math.min(100,
        (SEVERITY_PRIORITY[lead.severityGuess] ?? 55) + (lead.status === 'escalated' ? 8 : 0)),
      priorityReasons: [
        `board-${lead.status ?? 'open'}`,
        ...(lead.severityGuess ? [`severity-guess-${lead.severityGuess}`] : []),
        ...(lead.assignee ? [`board-assignee-${clean(lead.assignee, 60)}`] : []),
      ],
    });
  }

  // Open hypotheses: graph ledger nodes + hunt-log hypotheses. The same
  // hypothesis in both stores dedups to one intent (same dedupKey).
  const hypotheses = [
    ...asArray(sources.graphHypotheses).map((h) => ({ h, store: 'graph' })),
    ...asArray(sources.logHypotheses ?? sources.hypotheses).map((h) => ({ h, store: 'log' })),
  ].filter(({ h }) => h && (h.status == null || h.status === 'open'));
  for (const { h, store } of hypotheses) {
    const text = clean(h.text ?? h.hypothesis, 500);
    if (!text) continue;
    const anchors = cleanList(h.anchors ?? anchorOf(h.target), 20, 300);
    push({
      kind: 'hypothesis', source: `hypothesis-${store}`,
      title: `Test hypothesis: ${text.slice(0, 140)}`,
      hypothesis: text,
      anchors,
      mutation: h.mutation ? clean(h.mutation, 500)
        : `test the hypothesis on ${anchors[0] ?? 'the target'} changing one variable at a time`,
      expectedSignal: 'response matches the hypothesis prediction, or refutes it cleanly',
      successCriteria: [
        'hypothesis closed confirmed/refuted/dropped with a recorded reason',
        'confirmation carries captured evidence, never a bare claim',
      ],
      evidenceRequired: ['testing tool result for the mutated request'],
      priorityScore: h.priorityScore ?? KIND_BASE_PRIORITY.hypothesis,
      priorityReasons: [`hypothesis-${store}-open`],
    });
  }

  // Coverage candidates. Success REQUIRES a testing tool against the asset:
  // get_playbook alone never satisfies a coverage intent (the audit's
  // shallow-coverage finding, encoded in the criteria).
  const coverage = sources.coverage ?? sources.coverageStatus ?? null;
  const candidates = asArray(sources.coverageCandidates ?? coverage?.plannerCandidates ?? coverage?.candidates
    ?? (coverage?.next ? [coverage.next] : []))
    .filter((c) => c && !c.covered && !c.blocked && !c.refused);
  for (const item of candidates) {
    const tools = cleanList(item.tools, 12, 60).filter((t) => TESTING_TOOLS.includes(t));
    push({
      kind: 'coverage', source: 'coverage',
      title: `Cover ${clean(item.playbookId, 80)} on ${clean(item.asset, 160)}`,
      hypothesis: `${clean(item.playbookName ?? item.playbookId, 120)} checks find a weakness on ${clean(item.asset, 160)}`,
      anchors: anchorOf(item.asset),
      playbookId: item.playbookId || null,
      family: item.family || null,
      mutation: `run the ${clean(item.playbookId, 80)} checks against ${clean(item.asset, 160)}: consult the playbook, then two distinct family-relevant tests (mutate input/header/method/auth as its checks require)`,
      expectedSignal: 'a check produces an interesting response, or every check is a clean negative',
      successCriteria: [
        `playbook consulted AND at least two distinct family-relevant tests (${(tools.length ? tools : TESTING_TOOLS.slice(0, 4)).join(' / ')}) run against the asset after the consult`,
        'get_playbook alone, or consult + one generic fetch, does NOT satisfy this intent',
        'interesting responses recorded as leads/hypotheses with evidence',
      ],
      evidenceRequired: ['testing tool result against the asset (not a playbook read)'],
      priorityScore: item.priorityScore ?? KIND_BASE_PRIORITY.coverage,
      priorityReasons: [...asArray(item.priorityReasons), 'coverage-uncovered'],
    });
  }

  // Findings: candidate -> blind, legacy -> evidence upgrade, suspected ->
  // verify, evidence-verified + open lead -> chain.
  const findings = asArray(sources.findings);
  const confirmed = [];
  for (const f of findings) {
    if (!f || f.kind === 'observation') continue;
    const cls = findingClass(f);
    const title = clean(f.title, 160) || 'finding';
    if (cls === 'evidence-verified') {
      confirmed.push(f);
      // Elite report media (Cycle 20): a confirmed bug without a bound
      // reproduced recording gets one media intent. Success is the
      // record_reproduction tool result (mediaRef bound) or an honest
      // drop when the browser/recording is unavailable — media absence
      // never blocks completion forever, and a dropped intent's ledger
      // tombstone stops regeneration loops.
      const hasEliteMedia = asArray(f.mediaRefs).some((m) => m?.outcome === 'reproduced');
      if (!hasEliteMedia) {
        push({
          kind: 'verify', source: 'finding-media',
          title: `Record elite report media: ${title}`,
          hypothesis: `${title} reproduces in a recorded browser session reaching the proof state`,
          anchors: anchorOf(f.target),
          sourceRef: findingRefOf(f),
          playbookId: f.bugClass || null,
          mutation: `record reproduction media with record_reproduction findingId=${clean(f.id, 80) || 'from verify_finding'} steps expect proof state actor matching the blind claim`,
          expectedSignal: 'bound recording + key-step screenshots in the Library, or an honest unavailable/failed label',
          successCriteria: [
            'record_reproduction returned a reproduced mediaRef bound to this finding (elite report media)',
            'or the intent is dropped with a concrete reason (browser unavailable, captcha/login wall, recording cap) — failed media is labelled, never presented as proof',
          ],
          evidenceRequired: ['media manifest bound to finding fingerprint + bound evidence artefact'],
          priorityScore: 90,
          // Extra slice headroom: the record_reproduction schema rides
          // on this worker's prompt estimate (Cycle 16 slice bound).
          estTokens: 16000,
          priorityReasons: ['evidence-verified-media-missing'],
        });
      }
      continue;
    }
    if (cls === 'evidence-candidate') {
      // A candidate carried with a recorded reason (blind attempted and
      // unresolved) is predicate-resolved; regenerating blind work for
      // it would loop the hunt on a known dead end (Cycle 11).
      if (candidateCarried(f)) continue;
      push({
        kind: 'blind', source: 'finding-candidate',
        title: `Blind-check candidate: ${title}`,
        hypothesis: `${title} reproduces under a blind treatment/control pair`,
        anchors: anchorOf(f.target),
        sourceRef: findingRefOf(f),
        playbookId: f.bugClass || null,
        mutation: 'blind treatment control pair with a marker only the vulnerable response carries',
        expectedSignal: 'marker present in treatment, absent from the code-built control',
        successCriteria: [
          'blind pair run and outcome recorded (passed promotes, failed refutes/downgrades)',
          'or candidate carried with a concrete blocker (40+ chars naming account/marker/control/evidence gate); a failed blind pair never carries',
        ],
        evidenceRequired: ['bound captured evidence', 'blind treatment/control evidence pair'],
        priorityScore: 95,
        priorityReasons: ['evidence-candidate-blind-missing'],
      });
    } else if (cls === 'legacy-verified') {
      push({
        kind: 'verify', source: 'finding-legacy',
        title: `Upgrade legacy finding to evidence: ${title}`,
        hypothesis: `${title} reproduces with captured evidence, a scope-checked retest and a blind pair`,
        anchors: anchorOf(f.target),
        sourceRef: findingRefOf(f),
        playbookId: f.bugClass || null,
        mutation: 'reproduce capturing evidence then scope-checked retest then blind pair',
        expectedSignal: 'evidence-bound reproduction, or the legacy claim refutes under capture',
        successCriteria: [
          'finding becomes evidence-verified, or is downgraded/refuted with a recorded reason',
          'legacy-verified is never reported as confirmed meanwhile',
        ],
        evidenceRequired: ['captured evidenceRef', 'scope-checked retest', 'blind treatment/control pair'],
        priorityScore: 82,
        priorityReasons: ['legacy-verified-no-captured-proof'],
      });
    } else {
      push({
        kind: 'verify', source: 'finding-suspected',
        title: `Verify suspected finding: ${title}`,
        hypothesis: `${title} reproduces with captured evidence`,
        anchors: anchorOf(f.target),
        sourceRef: findingRefOf(f),
        playbookId: f.bugClass || null,
        mutation: 'reproduce the suspected behaviour capturing evidence changing one variable at a time',
        expectedSignal: 'reproduced with evidence, or refuted by a clean negative',
        successCriteria: [
          'promoted through the evidence gate, or refuted/dropped with a recorded reason',
        ],
        evidenceRequired: ['captured evidenceRef for the reproduction'],
        priorityScore: SEVERITY_PRIORITY[f.severity] ?? 65,
        priorityReasons: ['suspected-unverified'],
      });
    }
  }
  // Chain: a confirmed finding plus an open lead may combine into bigger
  // impact. Board leads first (escalated before open), then extracted.
  const page = Math.max(0, Math.round(Number(sources.pageOffset) || 0));
  const rotate = (list, n) => {
    if (!list.length) return [];
    const start = (page * n) % list.length;
    return Array.from({ length: Math.min(n, list.length) }, (_, i) => list[(start + i) % list.length]);
  };
  const chainLeads = rotate([
    ...board.filter((l) => l.status === 'escalated'),
    ...board.filter((l) => l.status !== 'escalated'),
    ...extracted,
  ], 3);
  for (const f of rotate(confirmed, 8)) {
    for (const lead of chainLeads) {
      const leadTitle = clean(lead.title ?? lead.detail, 140) || clean(lead.target, 140);
      push({
        kind: 'chain', source: 'finding-chain',
        title: `Chain confirmed "${clean(f.title, 100)}" with lead "${leadTitle.slice(0, 80)}"`,
        hypothesis: `Combining the confirmed finding with this lead produces impact beyond either alone`,
        anchors: [...anchorOf(f.target), ...anchorOf(lead.target)],
        leadRef: lead.id ? { store: board.includes(lead) ? 'board' : 'extracted', id: lead.id } : null,
        sourceRef: findingRefOf(f),
        playbookId: f.bugClass || lead.playbookId || null,
        family: lead.family || null,
        mutation: `use the confirmed finding as the first step then apply the lead mutation on ${clean(lead.target, 160)}`,
        expectedSignal: 'the chained sequence reaches data or action neither step reaches alone',
        successCriteria: [
          'chain demonstrated with evidence per step, or refuted with a recorded reason',
          'chain recorded in the War Room when it holds',
        ],
        evidenceRequired: ['evidenceRef per chain step'],
        priorityScore: 88,
        priorityReasons: ['confirmed-plus-open-lead'],
      });
    }
  }

  // Chain, completed (Cycle 11): confirmed x confirmed, confirmed x
  // authz leak/suspected, confirmed x open hypothesis. The deterministic
  // planner owns these — the LLM planner never has to invent chain work
  // the graph already implies. Capped pairs; dedup by mutation+anchors.
  const chainPairs = [];
  for (let i = 0; i < confirmed.length && chainPairs.length < 6; i += 1) {
    for (let j = i + 1; j < confirmed.length && chainPairs.length < 6; j += 1) {
      chainPairs.push({ a: confirmed[i], b: confirmed[j], via: 'confirmed-finding' });
    }
  }
  for (const f of rotate(confirmed, 4)) {
    for (const cell of rotate(authzNext.filter((c) => c.state === 'leak' || c.state === 'suspected'), 2)) {
      chainPairs.push({ a: f, authzCell: cell, via: `authz-${cell.state}` });
    }
    for (const { h } of rotate(hypotheses, 2)) {
      chainPairs.push({ a: f, hypothesisNode: h, via: 'open-hypothesis' });
    }
  }
  for (const pair of rotate(chainPairs, 12)) {
    const f = pair.a;
    if (pair.b) {
      push({
        kind: 'chain', source: 'finding-chain-pair',
        title: `Chain confirmed "${clean(f.title, 80)}" with confirmed "${clean(pair.b.title, 80)}"`,
        hypothesis: 'Combining two confirmed findings produces impact beyond either alone',
        anchors: [...anchorOf(f.target), ...anchorOf(pair.b.target)],
        sourceRef: findingRefOf(f),
        playbookId: f.bugClass || pair.b.bugClass || null,
        mutation: `use "${clean(f.title, 100)}" as the first step then apply "${clean(pair.b.title, 100)}" on ${clean(pair.b.target, 160)}`,
        expectedSignal: 'the chained sequence reaches data or action neither finding reaches alone',
        successCriteria: [
          'chain demonstrated with evidence per step, or refuted with a recorded reason',
          'chain recorded in the War Room when it holds',
        ],
        evidenceRequired: ['evidenceRef per chain step'],
        priorityScore: 90,
        priorityReasons: ['confirmed-plus-confirmed'],
      });
    } else if (pair.authzCell) {
      const cell = pair.authzCell;
      const target = `${clean(cell.host, 160)}${clean(cell.pathTemplate, 200)}`;
      push({
        kind: 'chain', source: 'finding-chain-authz',
        title: `Chain confirmed "${clean(f.title, 80)}" with authz ${cell.state} on ${target}`,
        hypothesis: `The confirmed finding plus the ${cell.state} authorization cell reaches another actor's data`,
        anchors: [...anchorOf(f.target), ...anchorOf(`endpoint:${target}`)],
        sourceRef: findingRefOf(f),
        family: 'access-control', actor: clean(cell.actor, 40) || 'unauth',
        playbookId: 'idor-access-control',
        mutation: `use the confirmed finding as the first step then replay ${target} as ${clean(cell.actor, 40) || 'unauth'} changing only the actor`,
        expectedSignal: 'owner data reached through the chain, or the chain refutes cleanly',
        successCriteria: [
          'chain demonstrated with evidence per step, or refuted with a recorded reason',
          'authz leak never called a finding before its blind pair passes',
        ],
        evidenceRequired: ['evidenceRef per chain step', 'differential_test observation for the named actor'],
        priorityScore: 89,
        priorityReasons: [`confirmed-plus-authz-${cell.state}`],
      });
    } else if (pair.hypothesisNode) {
      const h = pair.hypothesisNode;
      const text = clean(h.text ?? h.hypothesis, 300);
      if (!text) continue;
      push({
        kind: 'chain', source: 'finding-chain-hypothesis',
        title: `Chain confirmed "${clean(f.title, 80)}" with hypothesis "${text.slice(0, 70)}"`,
        hypothesis: `The confirmed finding makes this hypothesis reachable: ${text}`,
        anchors: [...anchorOf(f.target), ...cleanList(h.anchors ?? anchorOf(h.target), 4, 300)],
        sourceRef: findingRefOf(f),
        playbookId: f.bugClass || null,
        mutation: `use the confirmed finding as the first step then test hypothesis "${text.slice(0, 160)}" changing one variable at a time`,
        expectedSignal: 'the chained sequence confirms the hypothesis with evidence, or refutes it cleanly',
        successCriteria: [
          'chain demonstrated with evidence per step, or refuted with a recorded reason',
          'hypothesis closed confirmed/refuted with a concrete reason',
        ],
        evidenceRequired: ['evidenceRef per chain step'],
        priorityScore: 87,
        priorityReasons: ['confirmed-plus-open-hypothesis'],
      });
    }
  }

  // Non-web scope assets (Cycle 15): explicit obligations, never silent
  // skips. Work = test by appropriate means or record an explicit
  // exclusion (basis + concrete reason) in plan.scopeExclusions.
  const accounting = coverage?.scopeAccounting ?? sources.scopeAccounting ?? null;
  const excludedIds = new Set(asArray(sources.scopeExclusions ?? coverage?.excludedAssets)
    .map((e) => String(e?.identifier ?? e?.asset ?? e)));
  for (const asset of asArray(accounting?.nonWebAssets)) {
    const identifier = clean(asset?.identifier ?? asset, 300);
    if (!identifier || excludedIds.has(identifier)) continue;
    push({
      kind: 'recon-widen', source: 'nonweb-asset',
      title: `Account for non-web asset ${identifier} (${clean(asset?.assetType, 40) || 'other'})`,
      hypothesis: `${identifier} has testable surface reachable with appropriate tooling, or a recorded exclusion applies`,
      anchors: anchorOf(identifier),
      sourceRef: { store: 'scope', id: `nonweb:${identifier}` },
      mutation: `assess ${identifier} with asset-appropriate tooling or record an explicit exclusion with basis and concrete reason`,
      expectedSignal: 'asset tested, or plan.scopeExclusions carries a concrete recorded exclusion for it',
      successCriteria: [
        'non-web asset tested by appropriate means, or explicit recorded exclusion (basis + 40+ char reason)',
        'silently ignoring a non-web in-scope asset never completes the hunt',
      ],
      evidenceRequired: ['tool result for the asset, or the recorded exclusion entry'],
      priorityScore: 58,
      priorityReasons: ['nonweb-unaccounted'],
    });
  }
  // Unadmitted truncation (Cycle 15): cap-refused work gets a widen/
  // rotation intent instead of vanishing from the plan.
  for (const entry of asArray(sources.truncationUnadmitted)) {
    const kind = clean(entry?.kind, 60) || 'unknown';
    const key = clean(entry?.key, 300);
    if (!key) continue;
    push({
      kind: 'recon-widen', source: 'truncation-unadmitted',
      title: `Admit or account for cap-refused ${kind}: ${key.slice(0, 120)}`,
      hypothesis: `Cap-refused ${kind} work (${key.slice(0, 120)}) becomes admittable after rotation/compaction, or is explicitly accounted`,
      anchors: anchorOf(key.includes('.') ? key : (sources.scopeAssets?.[0] ?? key)),
      sourceRef: { store: 'truncation', id: `${kind}:${key}`.slice(0, 160) },
      mutation: `rotate or compact accounted work so ${kind} ${key.slice(0, 120)} is admitted, then test it`,
      expectedSignal: 'unadmitted entry cleared by admission, or hunt ends scope-exhausted honestly (never completed)',
      successCriteria: ['unadmitted truncation entry admitted and worked, or explicitly accounted with a concrete reason'],
      evidenceRequired: ['graph/plan state showing the entry admitted or accounted'],
      priorityScore: 62,
      priorityReasons: ['truncation-unadmitted'],
    });
  }

  // Recon widen: explicit signal only (the supervisor/guard decides when
  // the known surface is exhausted; the planner never widens endlessly).
  const widen = sources.reconWiden ?? sources.widen ?? null;
  if (widen) {
    const w = widen === true ? {} : widen;
    const anchors = cleanList(w.anchors ?? w.assets ?? sources.scopeAssets, 20, 300);
    push({
      kind: 'recon-widen', source: 'recon-widen',
      title: 'Widen recon beyond the known surface',
      hypothesis: clean(w.reason, 400)
        || 'unmapped surface (subdomains, archived URLs, JS endpoints, parameters) still exists in scope',
      anchors,
      mutation: w.mutation ? clean(w.mutation, 500)
        : 'subdomain enum wayback urls analyze js and discover params on the in-scope anchors',
      expectedSignal: 'new assets/endpoints/leads recorded, or widening exhausted with a recorded reason',
      successCriteria: [
        'new surface recorded as assets/leads/hypotheses for the next replan',
        'or widening closed with a concrete reason (nothing new found, scope exhausted)',
      ],
      evidenceRequired: ['recon tool results for the widened anchors'],
      priorityScore: w.priorityScore ?? KIND_BASE_PRIORITY['recon-widen'],
      priorityReasons: ['widen-before-completion'],
    });
  }

  // Report: explicit signal only. A report is not a submission — approval
  // brakes for sending anything outside are unchanged.
  const report = sources.report ?? null;
  if (sources.reportNeeded === true || report?.needed === true) {
    const anchors = cleanList(report?.anchors ?? sources.scopeAssets, 20, 300);
    push({
      kind: 'report', source: 'report',
      title: 'Write the hunt report',
      hypothesis: 'the hunt state is complete enough to report honestly by verification class',
      anchors,
      mutation: 'write the report separating evidence-verified candidate legacy and suspected',
      expectedSignal: 'a report file whose counts match the canonical finding classes',
      successCriteria: [
        'report written with honest verification classes (candidate/legacy never called confirmed)',
        'report only — no submission without the existing approval flow',
      ],
      evidenceRequired: ['canonical findings list by verification class'],
      priorityScore: KIND_BASE_PRIORITY.report,
      priorityReasons: ['report-not-written'],
    });
  }

  // Explicit proposed intents (a future LLM planner's proposals land here
  // and get the same dedup/caps/lifecycle as deterministic ones).
  for (const proposed of asArray(sources.proposedIntents)) {
    if (!proposed || !INTENT_KINDS.includes(proposed.kind)) continue;
    push({ ...proposed, source: proposed.source ?? 'proposed' });
  }

  return out;
}

/**
 * Generate intents from hunt-state sources.
 *
 *   generateIntents(sources, { plan, epoch, at, createdBy, maxNew })
 *     -> { intents, skipped, candidates, byKind, summary }
 *
 * With a plan, new intents are inserted into it (callers persist under the
 * graph lock) and plan.lastReplan/lastWiden are stamped; without one, the
 * call is a pure preview (batch-internal dedup still applies). Skipped
 * entries carry { dedupKey, kind, reason } with reason one of
 * duplicate-active | dropped-or-refuted | cap.
 */
export function generateIntents(sources = {}, { plan = null, epoch = null, at = null, createdBy = 'planner', maxNew = 64 } = {}) {
  const ts = nowIso(at);
  const p = plan ? ensurePlan(plan) : null;
  if (p) prunePlan(p, { at: ts });
  const planEpoch = Number.isInteger(epoch) ? epoch
    : Number.isInteger(sources.epoch) ? sources.epoch
      : Number.isInteger(sources.phase) ? sources.phase
        : p ? p.epoch : 0;
  if (p && planEpoch > p.epoch) p.epoch = planEpoch;

  // Fair admission (Cycle 15): priority within kind, round-robin across
  // kinds, per-kind cursor rotation across generations. Findings >32 (or
  // leads/hypotheses/authz/coverage) can no longer starve behind the
  // first slice or behind higher-priority kinds forever.
  const scored = candidatePartials(sources ?? {})
    .map((partial, index) => ({ partial, index, score: clampScore(partial.priorityScore, KIND_BASE_PRIORITY[partial.kind] ?? 50) }));
  const byKindGroups = new Map();
  for (const entry of scored) {
    if (!byKindGroups.has(entry.partial.kind)) byKindGroups.set(entry.partial.kind, []);
    byKindGroups.get(entry.partial.kind).push(entry);
  }
  for (const group of byKindGroups.values()) group.sort((a, b) => b.score - a.score || a.index - b.index);
  const kindOrder = [...byKindGroups.keys()]
    .sort((a, b) => (KIND_BASE_PRIORITY[b] ?? 50) - (KIND_BASE_PRIORITY[a] ?? 50) || a.localeCompare(b));
  const queues = kindOrder.map((kind) => {
    const group = byKindGroups.get(kind);
    const cursor = p ? Math.max(0, Math.round(Number(p.plannerCursors[kind]) || 0)) % Math.max(1, group.length) : 0;
    return { kind, items: [...group.slice(cursor), ...group.slice(0, cursor)], cursor, groupLength: group.length, taken: 0 };
  });
  const partials = [];
  let remainingPartials = scored.length;
  while (remainingPartials > 0) {
    for (const q of queues) {
      if (!q.items.length) continue;
      partials.push(q.items.shift().partial);
      remainingPartials -= 1;
    }
  }

  const existingByKey = new Map();
  if (p) {
    for (const intent of Object.values(p.intents)) {
      const list = existingByKey.get(intent.dedupKey) ?? [];
      list.push(intent);
      existingByKey.set(intent.dedupKey, list);
    }
    for (const entry of p.ledger) {
      const list = existingByKey.get(entry.dedupKey) ?? [];
      list.push(entry);
      existingByKey.set(entry.dedupKey, list);
    }
  }

  const intents = [];
  const skipped = [];
  const seenBatch = new Set();
  let widenNew = 0;
  for (const partial of partials) {
    const dedupKey = dedupKeyFor(partial);
    if (seenBatch.has(dedupKey)) {
      skipped.push({ dedupKey, kind: partial.kind, reason: 'duplicate-active' });
      continue;
    }
    seenBatch.add(dedupKey);
    const existing = existingByKey.get(dedupKey) ?? [];
    const tombstoned = p && p.tombstoneHashes.includes(hash(dedupKey).slice(0, 24));
    const suppressor = existing.find((e) => intentSuppressesRegeneration(e, p))
      ?? (tombstoned ? { status: 'dropped' } : null);
    if (suppressor) {
      skipped.push({
        dedupKey, kind: partial.kind,
        reason: suppressor.status === 'dropped' || suppressor.result?.outcome === 'refuted' || suppressor.outcome === 'refuted'
          ? 'dropped-or-refuted' : 'duplicate-active',
      });
      continue;
    }
    // New intents are inserted as they are created, so the plan size
    // already includes this batch.
    if (intents.length >= Math.max(0, maxNew)
      || (p && Object.keys(p.intents).length >= PLAN_CAPS.intents)) {
      skipped.push({ dedupKey, kind: partial.kind, reason: 'cap' });
      continue;
    }
    const intent = createIntent(partial, { plan: p, at: ts, epoch: planEpoch, createdBy });
    // createIntent counts same-key intents already in the plan for its id;
    // intents created earlier in this batch with a done predecessor share
    // the key only via the batch set, so ids stay unique.
    intents.push(intent);
    if (intent.kind === 'recon-widen') widenNew += 1;
    if (p) p.intents[intent.id] = intent;
  }

  const byKind = {};
  for (const intent of intents) byKind[intent.kind] = (byKind[intent.kind] ?? 0) + 1;
  const skippedCap = skipped.filter((x) => x.reason === 'cap');
  if (p) {
    // Advance cursors past admitted work so cap-skipped candidates lead
    // the next generation instead of starving behind the same head.
    for (const q of queues) {
      const admitted = byKind[q.kind] ?? 0;
      if (q.groupLength) p.plannerCursors[q.kind] = (q.cursor + admitted) % q.groupLength;
    }
    // Cap-refused candidates are unadmitted work: recorded, predicate-
    // blocking, and cleared when a later generation admits them.
    for (const entry of skippedCap) {
      recordUnadmitted(p, 'intent-candidate', entry.dedupKey,
        `planner admission cap (maxNew/intents) refused ${entry.kind} candidate`, { at: ts });
    }
    for (const intent of intents) clearUnadmitted(p, 'intent-candidate', intent.dedupKey);
    // A cap-refused candidate whose source has since resolved (no longer
    // generated at all) is no longer unadmitted work — prune it instead
    // of blocking completion forever on a stale entry.
    const capKeys = new Set(skippedCap.map((x) => x.dedupKey));
    for (const entry of [...(p.truncation?.unadmitted ?? [])]) {
      if (entry.kind === 'intent-candidate' && !capKeys.has(entry.key) && !seenBatch.has(entry.key)) {
        clearUnadmitted(p, 'intent-candidate', entry.key);
      }
    }
    // Freshness stamps move only on real change (new work, cap state, or
    // a new discovery watermark) — a guard read / repeat generation must
    // not overwrite lastReplan/lastWiden and fake freshness.
    const watermark = sources.discoveryWatermark ?? null;
    const prev = p.lastReplan;
    const changed = intents.length !== (prev?.newIntents ?? -1)
      || partials.length !== (prev?.candidates ?? -1)
      || skippedCap.length !== (prev?.skippedCap ?? 0)
      || (watermark != null && watermark !== prev?.discoveryWatermark)
      || !prev;
    if (changed) {
      p.lastReplan = {
        at: ts, epoch: planEpoch, candidates: partials.length,
        newIntents: intents.length, skipped: skipped.length,
        skippedCap: skippedCap.length, byKind,
        ...(watermark != null ? { discoveryWatermark: watermark } : {}),
        ...(sources.latestDiscoveryAt ? { latestDiscoveryAt: sources.latestDiscoveryAt } : {}),
      };
    }
    if ((sources.reconWiden ?? sources.widen) && (widenNew > 0 || !p.lastWiden
      || (watermark != null && watermark !== p.lastWiden.discoveryWatermark))) {
      p.lastWiden = {
        at: ts, epoch: planEpoch, newIntents: widenNew,
        ...(watermark != null ? { discoveryWatermark: watermark } : {}),
        ...(sources.latestDiscoveryAt ? { latestDiscoveryAt: sources.latestDiscoveryAt } : {}),
      };
    }
    prunePlan(p, { at: ts });
  }
  return {
    intents, skipped, candidates: partials.length, byKind,
    skippedCap: skippedCap.length,
    summary: p ? planSummary(p) : null,
  };
}

// ---------------------------------------------------------------------------
// Completion predicate (the future supervisor gate; pure truth table)
// ---------------------------------------------------------------------------

function epochAccounted(epoch) {
  // { total, unresolved } | { total, accounted } | { cellKeys } + cells map
  // handled by the caller; here: a frozen epoch with a real denominator and
  // nothing unaccounted.
  const total = countOf(epoch?.total ?? epoch?.denominator);
  if (total <= 0) return false;
  if (epoch.unresolved != null) return countOf(epoch.unresolved) === 0;
  if (epoch.accounted != null) return countOf(epoch.accounted) >= total;
  if (epoch.complete != null) return epoch.complete === true;
  return false;
}

function epochsFromGraph(graph) {
  const phases = Object.values(graph?.phases ?? {});
  const cells = graph?.cells ?? {};
  return phases.map((phase) => {
    const keys = asArray(phase.cellKeys);
    const unresolved = keys.filter((k) => {
      const cell = cells[k];
      if (!cell) return true;
      if (cell.status === 'tested') return false;
      if (!((cell.status === 'blocked' || cell.status === 'skipped')
        && concreteReason(cell.closeReason, 40))) return true;
      // A blocked close needs captured artefacts, not prose.
      if (cell.status === 'blocked'
        && !(asArray(cell.closeEvidenceRefs).filter(Boolean).length >= 1
          || cell.closeEvidence?.validatedBy === 'code')) return true;
      return false;
    }).length;
    return {
      phase: phase.phase, total: phase.denominator ?? keys.length, unresolved,
      truncatedAssetKeys: asArray(phase.truncatedAssetKeys),
      assetKeys: asArray(phase.assetKeys),
    };
  });
}

/**
 * Whether a hunt may complete under the planner architecture. Pure.
 *
 * state: {
 *   coverage: { complete, total, remaining } (or coverageComplete/Total),
 *   scopeAssets | scopeTotal,               // vacuous-scope guard
 *   frozenEpochs: [{ total, unresolved }]   // or frontier / graph
 *   authz: { count } | authzOpen,
 *   extractedLeads | leadsOpen, boardLeads | boardOpen,  // BOTH stores
 *   hypotheses | hypothesesOpen,
 *   plan | intents | activeIntents,         // no active intents
 *   findings,                               // candidates blind-resolved/carried
 *   lastWiden: { newIntents }, lastReplan: { newIntents },
 *   reportWritten | report: { written },
 * }
 * Counts default to 0 when omitted; coverage, frozen epochs, widen/replan
 * and the report must be explicitly satisfied. An empty scope NEVER
 * completes: coverage total 0 (however "complete") is a blocker.
 *
 * Returns { complete, blockers: [{ code, count, detail }], checks }.
 */
export function completionPredicate(state = {}) {
  const s = state ?? {};
  const blockers = [];
  const block = (code, count, detail) => blockers.push({ code, count, detail });

  const coverage = s.coverage ?? s.coverageStatus ?? null;
  const coverageTotal = countOf(coverage?.total ?? s.coverageTotal);
  const coverageComplete = coverage ? coverage.complete === true && countOf(coverage.remaining) === 0
    : s.coverageComplete === true;
  const scopeTotal = countOf(s.scopeTotal ?? s.scopeAssets ?? coverage?.assets);
  if (coverageTotal <= 0) {
    block('vacuous-scope', 0, 'coverage denominator is empty — an empty scope never completes');
  } else if (!coverageComplete) {
    block('coverage-incomplete', countOf(coverage?.remaining), 'coverage checklist is not complete');
  }
  // Scope accounting (Cycle 15): the rotation window completing is not
  // the scope completing. Over-cap assets, non-web assets without an
  // explicit recorded exclusion, and invalid (unvalidated) skips all
  // block — economics orders the window, it never decides membership.
  const accounting = coverage?.scopeAccounting ?? s.scopeAccounting ?? null;
  const skipped = coverage?.skipped ?? {};
  const overCapAssets = asArray(accounting?.overCapAssets ?? skipped.overCapAssets);
  const overCap = overCapAssets.length || countOf(accounting?.overCap ?? skipped.overCap);
  if (overCap > 0) {
    block('coverage-overcap-assets', overCap,
      `${overCap} in-scope asset(s) beyond the coverage rotation window are unaccounted — resolve window assets so the window slides, then cover them`);
  }
  const nonWebAssets = asArray(accounting?.nonWebAssets ?? skipped.nonWebAssets);
  const planForExclusions = s.plan && typeof s.plan === 'object' ? s.plan : null;
  const exclusions = asArray(s.scopeExclusions ?? planForExclusions?.scopeExclusions ?? coverage?.excludedAssets);
  const validExclusion = (e) => {
    const id = clean(e?.identifier ?? e?.asset ?? e, 300);
    return id && clean(e?.basis, 80).length >= 3 && clean(e?.reason, 500).length >= 40;
  };
  const excludedIds = new Set(exclusions.filter(validExclusion).map((e) => clean(e.identifier ?? e.asset, 300)));
  const nonWebUnaccounted = nonWebAssets.length
    ? nonWebAssets.filter((a) => !excludedIds.has(clean(a?.identifier ?? a, 300))).length
    : Math.max(0, countOf(accounting?.nonWeb ?? skipped.nonWeb) - excludedIds.size);
  if (nonWebUnaccounted > 0) {
    block('nonweb-assets-unaccounted', nonWebUnaccounted,
      `${nonWebUnaccounted} non-web in-scope asset(s) neither tested nor explicitly excluded (recorded exclusion needs basis + concrete reason)`);
  }
  const invalidSkips = countOf(coverage?.invalidSkips ?? s.invalidSkips);
  if (invalidSkips > 0) {
    block('coverage-invalid-skips', invalidSkips,
      'blocked/refused coverage skips without code-validated evidence do not waive assets');
  }

  const epochs = asArray(s.frozenEpochs ?? s.epochs
    ?? (s.frontier ? [s.frontier] : null)
    ?? (s.graph ? epochsFromGraph(s.graph) : null)
    ?? (s.plan?.graph ? epochsFromGraph(s.plan.graph) : null));
  const frozenTotal = epochs.reduce((sum, e) => sum + countOf(e?.total ?? e?.denominator), 0);
  const frozenUnresolved = epochs.reduce((sum, e) => sum + countOf(e?.unresolved), 0);
  if (!epochs.length || frozenTotal <= 0) {
    block('frozen-epochs-missing', 0, 'no frozen frontier epoch with a real denominator');
  } else if (!epochs.every(epochAccounted)) {
    block('frozen-epochs-unaccounted', frozenUnresolved,
      'frozen frontier cells neither tested nor closed with a concrete, evidence-backed reason');
  }
  const phasedAssets = new Set(epochs.flatMap((e) => asArray(e?.assetKeys)));
  const truncatedFrontier = [...new Set(epochs.flatMap((e) => asArray(e?.truncatedAssetKeys)))]
    .filter((k) => !phasedAssets.has(k));
  const truncatedFrontierCount = truncatedFrontier.length
    || countOf(s.frontierTruncatedAssets ?? s.graph?.frontierTruncatedAssets);
  if (truncatedFrontierCount > 0) {
    block('frontier-truncated-assets', truncatedFrontierCount,
      'assets truncated out of frozen frontier phases have not entered a later phase yet');
  }

  const authzOpen = countOf(s.authzOpen ?? s.authz?.count ?? s.authzBlockers?.count ?? s.authz);
  if (authzOpen > 0) block('authz-open', authzOpen, 'authorization matrix cells block completion');

  const extractedOpen = countOf(s.extractedOpen ?? s.leadsOpen
    ?? asArray(s.extractedLeads ?? s.leads).filter((l) => l?.status == null || l.status === 'open'));
  if (extractedOpen > 0) block('extracted-leads-open', extractedOpen, 'extracted leads still open');
  const boardOpen = countOf(s.boardOpen ?? s.boardLeadsOpen
    ?? asArray(s.boardLeads).filter((l) => ['open', 'assigned', 'escalated'].includes(l?.status ?? 'open')));
  if (boardOpen > 0) block('board-leads-open', boardOpen, 'board leads still open/assigned/escalated');

  const hypothesesOpen = countOf(s.hypothesesOpen
    ?? asArray(s.hypotheses).filter((h) => h?.status == null || h.status === 'open'));
  if (hypothesesOpen > 0) block('hypotheses-open', hypothesesOpen, 'hypotheses still open');

  const plan = s.plan && typeof s.plan === 'object' && s.plan.intents ? s.plan : null;
  const active = s.activeIntents != null ? countOf(s.activeIntents)
    : plan ? Object.values(plan.intents).filter((i) => ACTIVE_STATUSES.includes(i?.status)).length
      : asArray(s.intents).filter((i) => ACTIVE_STATUSES.includes(i?.status)).length;
  if (active > 0) block('active-intents', active, 'planner intents still active (queued/assigned/running/review/blocked/deferred/…)');

  const unresolvedCandidates = asArray(s.findings).filter((f) => !candidateResolved(f)).length
    + countOf(s.unresolvedCandidates);
  if (unresolvedCandidates > 0) {
    block('candidates-unresolved', unresolvedCandidates,
      'evidence-candidates neither blind-passed nor carried with a concrete blocker (blind-failed never resolves)');
  }

  const lastWiden = s.lastWiden ?? plan?.lastWiden ?? null;
  const lastReplan = s.lastReplan ?? plan?.lastReplan ?? null;
  const widenNew = lastWiden ? countOf(lastWiden.newIntents) : null;
  const replanNew = lastReplan ? countOf(lastReplan.newIntents) : null;
  if (widenNew == null && replanNew == null) {
    block('widen-replan-not-run', 0, 'no widen/replan pass has run yet');
  } else if ((widenNew ?? 0) > 0 || (replanNew ?? 0) > 0) {
    block('widen-replan-new-work', (widenNew ?? 0) + (replanNew ?? 0),
      'the last widen/replan produced new intents — work them, then replan again');
  }

  // Freshness (Cycle 15): widen/replan must post-date the latest
  // discovery. New endpoints/assets/findings after the last pass make
  // it stale even when it produced zero intents at the time.
  const latestDiscoveryAt = s.latestDiscoveryAt ?? s.discovery?.latestAt ?? null;
  const discoveryWatermark = s.discoveryWatermark ?? s.discovery?.watermark ?? null;
  const stale = (stamp) => {
    if (!stamp) return false;
    if (discoveryWatermark != null && stamp.discoveryWatermark != null) {
      return stamp.discoveryWatermark !== discoveryWatermark;
    }
    if (latestDiscoveryAt && stamp.at) return String(latestDiscoveryAt) > String(stamp.at);
    if (latestDiscoveryAt && stamp.latestDiscoveryAt) {
      return String(latestDiscoveryAt) > String(stamp.latestDiscoveryAt);
    }
    return false;
  };
  if (stale(lastWiden) || stale(lastReplan)) {
    block('widen-replan-stale', 1,
      'new discovery landed after the last widen/replan — rerun widen/replan against the latest surface');
  }
  if ((lastReplan?.skippedCap ?? 0) > 0) {
    block('planner-cap-skipped', countOf(lastReplan.skippedCap),
      'planner admission cap refused candidates that are not yet admitted');
  }

  // Truncation (Cycle 15): unadmitted cap-refused work blocks; dropped
  // audit material is accounted with reasons and does not block.
  const truncationOwners = [plan, s.graph, s.authzMatrix, s.truncation, s.replanState]
    .filter(Boolean);
  const unadmitted = unadmittedTotal(...truncationOwners);
  const unadmittedCount = unadmitted.total + countOf(s.unadmittedTruncation);
  if (unadmittedCount > 0) {
    block('truncation-unadmitted', unadmittedCount,
      `cap-refused work is unadmitted (${Object.entries(unadmitted.byKind).map(([k, v]) => `${k}:${v}`).join(', ') || 'see truncation ledger'}) — admit it via rotation/compaction or end scope-exhausted, never completed`);
  }

  // Browse-first (Cycle 19): a required-but-unaccounted browse phase
  // blocks completion. Legacy graphs (no browseFirst) keep old semantics.
  const browseState = s.browseFirst ?? s.graph?.browseFirst ?? null;
  const browse = browseState ? browseGate(browseState) : null;
  const browseUnaccounted = browse?.required && !browse.accounted
    ? browse.unaccounted.length : 0;
  if (browseUnaccounted > 0) {
    block('browse-first-unaccounted', browseUnaccounted,
      'browse-first phase is unaccounted for in-scope host(s) — browse like a real user and record tool-backed pages/flows, or waive/block with a recorded reason');
  }

  // Business logic (Cycle 23): unaccounted high-risk abuse cases on
  // discovered money/state flows block completion. Legacy graphs (no
  // graph.logic) and hunts with no money flows keep old semantics.
  const logicBlockers = (() => {
    try {
      if (s.logicOpen != null) return { count: countOf(s.logicOpen) };
      const graphLike = s.graph ?? (s.logic ? { logic: s.logic } : null);
      return graphLike ? logicCompletionBlockers(graphLike) : { count: 0 };
    } catch { return { count: 0 }; }
  })();
  if (logicBlockers.count > 0) {
    block('business-logic-unaccounted', logicBlockers.count,
      'high-risk business-logic abuse cases on discovered money/state flows are unaccounted — run them via business_logic (code-judged invariants), hand violated candidates to the blind gate, or close with a recorded basis+reason (no-test-creds/payment-gate/no-sandbox/blocked/not-applicable)');
  }

  const reportWritten = s.reportWritten === true || s.report?.written === true;
  if (!reportWritten) block('report-not-written', 0, 'hunt report not written');

  return {
    complete: blockers.length === 0,
    blockers,
    checks: {
      coverageTotal, coverageComplete, scopeTotal,
      frozenEpochs: epochs.length, frozenTotal, frozenUnresolved,
      authzOpen, extractedOpen, boardOpen, hypothesesOpen,
      activeIntents: active, unresolvedCandidates,
      lastWidenNewIntents: widenNew, lastReplanNewIntents: replanNew,
      overCap, nonWebUnaccounted, invalidSkips,
      truncatedFrontierAssets: truncatedFrontierCount,
      unadmittedTruncation: unadmittedCount,
      widenReplanStale: stale(lastWiden) || stale(lastReplan),
      browseFirstRequired: browse?.required === true,
      browseFirstAccounted: browse ? browse.accounted : true,
      browseFirstUnaccounted: browseUnaccounted,
      businessLogicUnaccounted: logicBlockers.count,
      reportWritten,
    },
  };
}
