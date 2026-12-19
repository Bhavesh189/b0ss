/**
 * Chain Builder (Bhavesh, 2026-12-19): connects small leads/findings into
 * bigger impact chains and proposes chain tests to the Planner. Pure
 * proposal logic over recorded leads — a proposal is a hypothesis to
 * test, never claimed impact. Persistence stays in warroom.js
 * (proposeChain) and huntBoard.js (chainLeads).
 */

const clean = (v, max = 200) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Propose chains from leads that share a target host or feature: two or
 * more open/confirmed leads on the same surface are worth one chain test.
 * Returns proposals [{key, leadIds, rationale}] — Planner decides.
 */
export function proposeChains(leads = []) {
  const groups = new Map();
  for (const l of Array.isArray(leads) ? leads.slice(0, 1000) : []) {
    if (!l || typeof l !== 'object' || typeof l.id !== 'string' || !l.id) continue;
    if (!['open', 'assigned', 'escalated', 'confirmed'].includes(l.status ?? 'open')) continue;
    let host = '';
    try { host = new URL(String(l.target ?? '')).hostname; } catch { host = ''; }
    const key = clean(l.feature, 80) || host;
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(l.id);
  }
  return [...groups.entries()]
    .filter(([, ids]) => ids.length >= 2)
    .map(([key, leadIds]) => ({
      key,
      leadIds: [...new Set(leadIds)],
      rationale: `${leadIds.length} leads on ${key}: test whether they chain into bigger impact (hypothesis, not proven impact)`,
    }))
    .sort((a, b) => b.leadIds.length - a.leadIds.length)
    .slice(0, 20);
}
