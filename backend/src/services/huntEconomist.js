/**
 * Economist + Retester (Bhavesh, 2026-12-19).
 * Economist: spend per role/lead, value ordering, kill low-value work
 * before it burns the hunt budget. Retester: old findings/leads are
 * retested first on a new hunt or after a fix — never assumed fixed.
 * Pure decisions from recorded numbers; junk fails closed (unknown spend
 * reads as spent, unknown value reads as low).
 */

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Aggregate recorded spend rows [{role, leadId, tokens}] per role and per lead. */
export function spendByRole(rows = []) {
  const byRole = Object.create(null);
  const byLead = Object.create(null);
  let total = 0;
  for (const r of Array.isArray(rows) ? rows.slice(0, 10000) : []) {
    if (!r || typeof r !== 'object') continue;
    const tokens = num(r.tokens);
    if (tokens === null || tokens < 0) continue;
    const role = typeof r.role === 'string' && r.role.trim() ? r.role.trim().slice(0, 60) : 'unknown';
    byRole[role] = (byRole[role] ?? 0) + tokens;
    if (typeof r.leadId === 'string' && r.leadId) byLead[r.leadId] = (byLead[r.leadId] ?? 0) + tokens;
    total += tokens;
  }
  return { byRole, byLead, total };
}

/**
 * Order candidate work by expected value per token. Candidates:
 * [{id, value (0..100), estTokens}]. Junk value = 0, junk cost = large,
 * so unproven work sinks instead of burning budget first.
 */
export function orderByValue(candidates = []) {
  return (Array.isArray(candidates) ? candidates : [])
    .filter((c) => c && typeof c === 'object' && typeof c.id === 'string' && c.id)
    .map((c) => {
      const value = Math.min(100, Math.max(0, num(c.value) ?? 0));
      const cost = Math.max(1, num(c.estTokens) ?? 100_000);
      return { id: c.id, value, estTokens: cost, score: value / cost };
    })
    .sort((a, b) => b.score - a.score || b.value - a.value);
}

/** Should this lead keep eating budget? Kill when spend passes its value share with no progress. */
export function leadBudgetDecision({ spentTokens, value, huntBudgetTokens, progressed } = {}) {
  const spent = num(spentTokens) ?? Infinity;
  const budget = num(huntBudgetTokens);
  const v = Math.min(100, Math.max(0, num(value) ?? 0));
  if (progressed === true) return { action: 'continue', reason: 'lead is progressing' };
  if (budget !== null && budget > 0) {
    const share = budget * (0.02 + v / 500); // 2% floor, up to 22% for top-value leads
    if (spent >= share) return { action: 'kill', reason: 'spend passed value share without progress' };
  }
  if (v === 0 && spent > 0) return { action: 'kill', reason: 'no recorded value' };
  return { action: 'continue', reason: 'within value share' };
}

/**
 * Retest plan: previous findings first (highest severity first), then
 * open leads from before, then new work. A finding is only "fixed" after
 * retest evidence — this plan never marks anything fixed by itself.
 */
const SEV = Object.assign(Object.create(null), { critical: 5, high: 4, medium: 3, low: 2, info: 1 });
export function retestPlan({ previousFindings = [], previousLeads = [] } = {}) {
  const findings = (Array.isArray(previousFindings) ? previousFindings : [])
    .filter((f) => f && typeof f === 'object' && typeof f.id === 'string' && f.id)
    .map((f) => ({ kind: 'finding', id: f.id, severity: SEV[f.severity] ? f.severity : 'info', title: String(f.title ?? '').slice(0, 200) }))
    .sort((a, b) => SEV[b.severity] - SEV[a.severity]);
  const leads = (Array.isArray(previousLeads) ? previousLeads : [])
    .filter((l) => l && typeof l === 'object' && typeof l.id === 'string' && l.id && l.status === 'open')
    .map((l) => ({ kind: 'lead', id: l.id, severity: 'info', title: String(l.title ?? l.detail ?? '').slice(0, 200) }));
  return [...findings, ...leads];
}
