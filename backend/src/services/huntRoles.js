/**
 * Elite hunter team roles (Bhavesh, 2026-12-19): the full team shape above
 * the specialist workers. B0SS talks, Hunter owns ALL hunt data, Planner
 * thinks, Manager assigns/checks, Supervisor keeps it alive, and the
 * support roles (scope guardian, archivist, chain builder, tool-smith,
 * verifier, evidence, report writer, economist, retester) each own one
 * job. Pure data + decisions; execution stays in the existing hunt
 * modules (huntPlan/huntManager/huntSupervisor/huntPool/...).
 */

export const TEAM_ROLES = Object.freeze([
  { id: 'boss', name: 'B0SS', owns: 'user conversation', never: 'hunts itself or guesses progress' },
  { id: 'hunter', name: 'Hunter', owns: 'all hunt data, scope, reports, workspace', never: 'loses worker output' },
  { id: 'planner', name: 'Planner', owns: 'target model and testing plan', never: 'executes tests itself' },
  { id: 'manager', name: 'Manager', owns: 'task assignment and work review', never: 'accepts unchecked work' },
  { id: 'supervisor', name: 'Supervisor', owns: 'heartbeats, stall detection, replacement', never: 'lets the hunt silently stop' },
  { id: 'scope-guardian', name: 'Scope Guardian', owns: 'independent scope validation of every target', never: 'widens scope' },
  { id: 'archivist', name: 'Archivist', owns: 'hunt files: site map, inventories, coverage matrix, leads, dead ends', never: 'fabricates coverage' },
  { id: 'explorer', name: 'Explorer', owns: 'browse-first human-like site visit', never: 'attacks before understanding' },
  { id: 'chain-builder', name: 'Chain Builder', owns: 'connecting leads/findings into impact chains', never: 'claims unproven impact' },
  { id: 'tool-smith', name: 'Tool-smith', owns: 'search/download/install/remove/build tools', never: 'runs unsandboxed tools' },
  { id: 'verifier', name: 'Verifier', owns: 'blind re-reproduction before a finding counts', never: 'trusts the finder' },
  { id: 'evidence', name: 'Evidence', owns: 'recording, screenshots, request/response proof', never: 'stores secrets' },
  { id: 'report-writer', name: 'Report Writer', owns: 'elite report drafts', never: 'submits without user approval' },
  { id: 'economist', name: 'Economist', owns: 'spend per role/lead and value ordering', never: 'lets low-value work burn budget' },
  { id: 'retester', name: 'Retester', owns: 'retesting old findings/leads first', never: 'assumes a fix worked' },
]);

export const HUNT_PHASES = Object.freeze([
  'intake', 'understand', 'plan', 'test', 'prove', 'report', 'learn',
]);

export function roleById(id) {
  return TEAM_ROLES.find((r) => r.id === id) ?? null;
}

/** One-line team brief for prompts: who does what, no invented progress. */
export function teamBrief() {
  return `TEAM: ${TEAM_ROLES.map((r) => `${r.name} owns ${r.owns}`).join('; ')}. ` +
    'Hunter holds all hunt data — if it is not in the hunt files, it did not happen. ' +
    'Browse-first before testing; findings only after blind re-reproduction with evidence; ' +
    'never submit a report without user approval.';
}

/**
 * Supervisor heartbeat decision for one role/worker. Pure: caller supplies
 * timestamps. A worker that is down, hung, looping, or burning budget
 * without progress is removed and replaced — never left to stall the hunt.
 */
export function heartbeatDecision({ now, lastBeatAt, startedAt, progressAt, spentTokens, budgetTokens } = {}) {
  const t = Number(now);
  if (!Number.isFinite(t)) return { action: 'watch', reason: 'no clock' };
  const beat = Number(lastBeatAt);
  const prog = Number(progressAt ?? startedAt);
  const spent = Number(spentTokens);
  const budget = Number(budgetTokens);
  if (Number.isFinite(budget) && budget > 0 && Number.isFinite(spent) && spent >= budget) {
    return { action: 'remove', reason: 'budget slice exhausted without completion' };
  }
  if (!Number.isFinite(beat) || t - beat > 180_000) {
    return { action: 'remove', reason: 'heartbeat lost' };
  }
  if (Number.isFinite(prog) && t - prog > 600_000) {
    return { action: 'replace', reason: 'no progress for 10 minutes' };
  }
  if (t - beat > 60_000) return { action: 'watch', reason: 'heartbeat slow' };
  return { action: 'keep', reason: 'healthy' };
}

/**
 * Crash-resume snapshot validation: a resumed hunt must know its phase,
 * what is done, and what is next — from saved state, never re-derived by
 * guessing. Junk snapshots fail closed (start from intake accounting,
 * finished work is not claimed).
 */
export function validateResumeSnapshot(snap) {
  if (!snap || typeof snap !== 'object' || Array.isArray(snap)) {
    return { ok: false, phase: 'intake', done: [], next: [], reason: 'no saved state' };
  }
  const phase = HUNT_PHASES.includes(snap.phase) ? snap.phase : null;
  if (!phase) return { ok: false, phase: 'intake', done: [], next: [], reason: 'unknown phase' };
  const cleanList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.slice(0, 200)).slice(0, 500) : []);
  const done = cleanList(snap.done);
  const next = cleanList(snap.next).filter((x) => !done.includes(x));
  return { ok: true, phase, done, next, reason: 'saved state' };
}

export function resumeSnapshot({ phase, done = [], next = [] } = {}) {
  const v = validateResumeSnapshot({ phase, done, next });
  return { phase: v.phase, done: v.done, next: v.next, savedAt: new Date().toISOString() };
}
