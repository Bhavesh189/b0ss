/**
 * Differential batch sweep (non-stop cycle, original B0SS code).
 *
 * One differential_test call replays ONE request as unauth/A/B. A real
 * hunt discovers dozens of object routes (discover_api templates,
 * analyze_js endpoints) and the model had to spend a turn per route,
 * re-deciding order each time and sometimes re-testing the same route
 * under a different id. This sweep takes the candidate list once:
 *
 *  - dedupes by host + method + route TEMPLATE (cycle-1 normalisation),
 *    so /api/users/1 and /api/users/2 are one sweep entry;
 *  - orders object-slot routes first (where broken access control
 *    actually lives), then collection routes, deterministically;
 *  - runs each entry through the existing runDifferential — same scope
 *    checks per redirect hop, same session jars, same evidence
 *    capture, same authz-matrix recording, same fresh-cell cache
 *    (cached entries cost zero requests);
 *  - is GET/HEAD only: a batch must never replay state-changing verbs
 *    across a list. Those stay single, declared, confirmOwnObject
 *    differential_test calls;
 *  - stops the whole sweep on the first governor / 429 / 503 brake
 *    signal instead of grinding through the list against a target
 *    that just asked for less noise;
 *  - ranks hints (unauthenticated-access > possible-broken-access-
 *    control > both-succeeded-different-data; matrix leak > suspected)
 *    and returns a compact summary. Hints are NOT findings — each one
 *    still needs verify_finding with a blind pair.
 */
import { errors } from '../lib/errors.js';
import { runDifferential } from './differential.js';
import { normalizeEndpointTemplate } from './apiDiscovery.js';

export const SWEEP_LIMITS = Object.freeze({
  defaultTargets: 12, maxTargets: 20, maxActors: 3, maxRequests: 60,
});

const HINT_RANK = Object.assign(Object.create(null), {
  'unauthenticated-access': 0,
  'possible-broken-access-control': 1,
  'both-actors-succeeded-different-data': 2,
});
const CELL_RANK = Object.assign(Object.create(null), { leak: 0, suspected: 1 });

/**
 * Plan a sweep from raw candidates: strings or
 * { url, method?, ownerActor?, sensitivity? }. Pure + deterministic.
 * Returns { entries, skipped } — every rejection carries its reason.
 */
export function planBatchSweep(targets, { maxTargets = SWEEP_LIMITS.defaultTargets } = {}) {
  const cap = Math.min(SWEEP_LIMITS.maxTargets, Math.max(1, Number(maxTargets) || SWEEP_LIMITS.defaultTargets));
  const entries = [];
  const skipped = [];
  const seen = new Map();
  for (const raw of Array.isArray(targets) ? targets : []) {
    const item = typeof raw === 'string' ? { url: raw } : (raw ?? {});
    const url = String(item.url ?? '').trim();
    const method = String(item.method ?? 'GET').toUpperCase();
    if (!url) { skipped.push({ url: null, reason: 'missing-url' }); continue; }
    let parsed;
    try { parsed = new URL(url); } catch { skipped.push({ url: url.slice(0, 160), reason: 'invalid-url' }); continue; }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      skipped.push({ url: url.slice(0, 160), reason: 'non-http' }); continue;
    }
    if (!['GET', 'HEAD'].includes(method)) {
      skipped.push({ url: url.slice(0, 160), method, reason: 'state-changing-method: batch sweep is GET/HEAD only; use single differential_test with declared owner' });
      continue;
    }
    const norm = normalizeEndpointTemplate(parsed.pathname);
    const template = norm?.template ?? parsed.pathname;
    const key = `${parsed.host}|${method}|${template}`;
    if (seen.has(key)) {
      skipped.push({ url: url.slice(0, 160), reason: `duplicate-template:${template}` });
      continue;
    }
    seen.set(key, true);
    entries.push({
      url, method, host: parsed.host, template,
      slots: norm?.slots ?? [],
      ownerActor: ['A', 'B', 'shared', 'public', 'unknown'].includes(item.ownerActor) ? item.ownerActor : null,
      sensitivity: ['private', 'shared', 'public', 'unknown'].includes(item.sensitivity) ? item.sensitivity : null,
    });
  }
  // Object routes first (slots), then alphabetical template — stable
  // across runs so a resumed sweep reads the same way every time.
  entries.sort((a, b) => (b.slots.length - a.slots.length)
    || a.template.localeCompare(b.template) || a.host.localeCompare(b.host));
  const overflow = entries.splice(cap);
  for (const e of overflow) skipped.push({ url: e.url.slice(0, 160), reason: `over-target-cap:${cap}` });
  return { entries, skipped };
}

/** Rank one sweep result for the summary. Lower = look first. */
export function rankSweepResult(result) {
  const hintRank = Math.min(...(result.hints ?? []).map((h) => HINT_RANK[h.kind] ?? 9), 9);
  const cellRank = Math.min(...(result.authz?.cells ?? []).map((c) => CELL_RANK[c.state] ?? 9), 9);
  return Math.min(hintRank, cellRank);
}

const BRAKE_KINDS = new Set(['governor', 'rate-limited', 'unavailable']);

/**
 * Run the sweep sequentially through runDifferential (injectable for
 * tests). `actorsFor(url)` may resolve per-host actor credentials
 * (vault refs are host-bound); otherwise `actors` is used as-is.
 * A scope refusal on one entry is recorded and the sweep continues
 * with the next entry — but that entry sent nothing, and an
 * all-refused sweep reports stoppedReason 'all-out-of-scope'.
 */
export async function runBatchSweep(userId, chatId, {
  targets = [], actors = null, actorsFor = null,
  ownerActor = null, sensitivity = null, riskFamily = 'access-control',
  assertScope = null, transport = null, governor = null,
  maxTargets = SWEEP_LIMITS.defaultTargets, force = false,
  runOne = null,
} = {}) {
  if (!Array.isArray(targets) || !targets.length) {
    throw errors.validation('A differential sweep needs at least one target URL');
  }
  const plan = planBatchSweep(targets, { maxTargets });
  const run = runOne ?? ((entry, entryActors) => runDifferential(userId, chatId, {
    request: { method: entry.method, url: entry.url },
    actors: entryActors,
    ownerActor: entry.ownerActor ?? ownerActor,
    sensitivity: entry.sensitivity ?? sensitivity,
    riskFamily, assertScope, transport, governor, force,
  }));

  const results = [];
  let requestsMade = 0;
  let stoppedReason = null;
  for (const entry of plan.entries) {
    if (requestsMade >= SWEEP_LIMITS.maxRequests) { stoppedReason = 'request-budget'; break; }
    const entryActors = actorsFor ? await actorsFor(entry.url) : actors;
    try {
      const out = await run(entry, entryActors);
      requestsMade += Number(out.requestsMade ?? 0);
      const row = {
        url: entry.url, method: entry.method, template: entry.template,
        slots: entry.slots.map((s) => s.name),
        cached: Boolean(out.cached),
        requestsMade: Number(out.requestsMade ?? 0),
        statuses: Object.fromEntries((out.results ?? []).map((r) => [r.label, r.status])),
        hints: out.hints ?? [],
        evidenceRefs: out.evidenceRefs ?? [],
        authzCells: (out.authz?.cells ?? []).map((c) => ({ actor: c.actor, state: c.state, status: c.status })),
        warnings: out.warnings ?? [],
      };
      row.rank = rankSweepResult({ hints: row.hints, authz: { cells: row.authzCells } });
      results.push(row);
      const braked = (out.results ?? []).some((r) => BRAKE_KINDS.has(r.errorKind));
      if (braked) { stoppedReason = 'noise-brake: governor/429/503 — sweep stopped, remaining targets untested'; break; }
    } catch (err) {
      const kind = err?.governorReason || err?.code === 'rate_limited' ? 'governor'
        : err?.code === 'forbidden' ? 'scope' : 'error';
      results.push({
        url: entry.url, method: entry.method, template: entry.template,
        slots: entry.slots.map((s) => s.name), cached: false, requestsMade: 0,
        statuses: {}, hints: [], evidenceRefs: [], authzCells: [],
        refused: kind, error: String(err?.message ?? err).slice(0, 240), rank: 9,
      });
      if (kind === 'governor') { stoppedReason = 'noise-brake: governor denied — sweep stopped'; break; }
    }
  }
  const tested = results.filter((r) => !r.refused);
  if (!stoppedReason && results.length && tested.length === 0) stoppedReason = 'all-out-of-scope';
  const ranked = [...results].sort((a, b) => (a.rank - b.rank) || a.template.localeCompare(b.template));
  return {
    ok: true,
    planned: plan.entries.length,
    skipped: plan.skipped,
    tested: tested.length,
    refused: results.length - tested.length,
    cachedCount: results.filter((r) => r.cached).length,
    requestsMade,
    stoppedReason,
    untested: plan.entries.length - results.length,
    hintCount: results.reduce((n, r) => n + r.hints.length, 0),
    results: ranked,
    note: 'Sweep hints are NOT findings. Confirm each ranked hint with verify_finding (evidenceRefs + bound retest + blind treatment/control) before claiming anything.',
  };
}
