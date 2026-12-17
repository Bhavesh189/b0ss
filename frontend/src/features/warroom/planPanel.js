/*
  Pure helpers for the War Room plan panel: which hunt controls are
  available for a supervisor status, and compact summary lines. Kept
  separate from the component so the rules are unit-testable. Labels
  come from code enums/counts only — never model text.
*/

export function controlAvailability(status) {
  if (!status) return { pause: false, resume: false, stop: false };
  const paused = status.control?.state === 'paused-by-user'
    || status.outcome === 'paused-budget'
    || status.outcome === 'paused-gate';
  const terminal = ['completed', 'scope-exhausted', 'stopped'].includes(status.outcome)
    || status.control?.state === 'stopped';
  return {
    pause: Boolean(status.running) && !paused && !terminal,
    resume: paused && !terminal,
    stop: (Boolean(status.running) || paused) && !terminal,
  };
}

export function spendRoleRows(status) {
  const roles = status?.spendByRole?.roles ?? {};
  return ['planner', 'manager', 'workers', 'verify', 'other'].map((role) => ({
    role,
    tokens: roles[role]?.tokens ?? 0,
    sharePct: roles[role]?.sharePct ?? 0,
    calls: roles[role]?.calls ?? 0,
    costUsd: roles[role]?.costUsd ?? 0,
  }));
}

export function verdictRows(status) {
  return Object.entries(status?.verdicts?.byVerdict ?? {})
    .sort((a, b) => b[1] - a[1])
    .map(([verdict, count]) => ({ verdict, count }));
}

export function formatTokens(n) {
  const value = Number(n) || 0;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}K`;
  return String(value);
}

/*
  Hunt-depth surfacing (Cycle 26): pure row builders over the status
  API. Every list is capped here as well as server-side (defence in
  depth against huge hunts), counts are coerced to finite numbers,
  and missing sections stay null so the panel shows an honest
  "not recorded yet" instead of invented zeros. Strings are returned
  as plain data and rendered as React text (escaped) — hunt/target
  text can never become markup.
*/
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const text = (v, max = 200) => String(v ?? '').slice(0, max);
export const DEPTH_CAPS = Object.freeze({ hosts: 8, next: 8, sections: 8, actions: 12 });

export function pctOf(part, total) {
  const t = num(total);
  return t > 0 ? Math.round((num(part) / t) * 100) : null;
}

export function browseRows(status) {
  const b = status?.browseFirst;
  if (!b || (!b.required && !b.legacy)) return null;
  return {
    legacy: b.legacy === true,
    status: text(b.status, 40),
    accountedHosts: num(b.accountedHosts),
    totalHosts: num(b.totalHosts),
    pct: pctOf(b.accountedHosts, b.totalHosts),
    toolPages: num(b.toolPages),
    toolFlows: num(b.toolFlows),
    blockedCount: num(b.blockedCount),
    waivedHosts: num(b.waivedHosts),
    hosts: (Array.isArray(b.hosts) ? b.hosts : []).slice(0, DEPTH_CAPS.hosts).map((h) => ({
      asset: text(h.asset, 160),
      status: text(h.status, 40),
      toolPages: num(h.toolPages),
      flowKinds: (Array.isArray(h.flowKinds) ? h.flowKinds : []).slice(0, 6).map((k) => text(k, 40)),
    })),
    hostsTruncated: Math.max(0, (b.hosts?.length ?? 0) - DEPTH_CAPS.hosts),
  };
}

export function frontierRows(status) {
  const f = status?.depth?.frontier;
  if (!f) return null;
  return {
    phase: f.phase ?? null,
    frozen: f.frozen === true,
    total: num(f.total),
    accounted: num(f.accounted),
    tested: num(f.tested),
    closedWithReason: num(f.closedWithReason),
    unresolved: num(f.unresolved),
    pct: pctOf(f.accounted, f.total),
    complete: f.complete === true,
    next: (Array.isArray(f.next) ? f.next : []).slice(0, DEPTH_CAPS.next).map((c) => ({
      assetKey: text(c.assetKey, 160), riskFamily: text(c.riskFamily, 60),
      actor: text(c.actor, 30), status: text(c.status, 30),
    })),
  };
}

export function authzRows(status) {
  const a = status?.depth?.authz;
  if (!a) return null;
  return {
    resources: num(a.resources), cells: num(a.cells), unknown: num(a.unknown),
    allowed: num(a.allowed), denied: num(a.denied),
    leak: num(a.leak), suspected: num(a.suspected),
    stale: num(a.stale), closed: num(a.closed),
    next: (Array.isArray(a.next) ? a.next : []).slice(0, 3).map((n) => ({
      method: text(n.method, 12), host: text(n.host, 160),
      pathTemplate: text(n.pathTemplate, 200), actor: text(n.actor, 30),
      state: text(n.state, 30), stale: n.stale === true,
    })),
  };
}

export function logicRows(status) {
  const l = status?.businessLogic;
  if (!l || l.present !== true) return null;
  return {
    workflows: num(l.workflows), cases: num(l.cases), held: num(l.held),
    violated: num(l.violated), inconclusive: num(l.inconclusive),
    blocked: num(l.blocked), closed: num(l.closed), open: num(l.open),
    unaccountedHigh: num(l.unaccountedHigh),
    paymentGateTripped: num(l.paymentGateTripped),
    next: (Array.isArray(l.next) ? l.next : []).slice(0, 3).map((n) => ({
      workflowKind: text(n.workflowKind, 40), kind: text(n.kind, 40),
      host: text(n.host, 160), needsDeclaration: n.needsDeclaration === true,
    })),
  };
}

export function findingsRows(status) {
  const f = status?.depth?.findings;
  const m = status?.depth?.media;
  if (!f && !m) return null;
  const classes = f?.verificationClasses ?? {};
  return {
    evidenceVerified: num(classes.evidenceVerified),
    evidenceCandidate: num(classes.evidenceCandidate),
    legacyVerified: num(classes.legacyVerified),
    suspected: num(classes.suspected),
    observations: num(f?.observations),
    media: m ? {
      recordings: num(m.recordings), bound: num(m.bound), failed: num(m.failed),
      bytes: num(m.bytes), maxRecordings: num(m.maxRecordings),
    } : null,
  };
}

export function governorRows(status) {
  const g = status?.governor;
  if (!g?.known) return null;
  const hosts = [...(Array.isArray(g.hosts) ? g.hosts : [])]
    .sort((a, b) => Number(b.braked === true) - Number(a.braked === true)
      || num(b.strikes) - num(a.strikes))
    .slice(0, DEPTH_CAPS.hosts)
    .map((h) => ({
      host: text(h.host, 160), braked: h.braked === true, strikes: num(h.strikes),
      tokens: num(h.tokens), capacity: num(h.capacity),
      deferrals: num(h.stats?.deferrals), responses429: num(h.stats?.responses429),
    }));
  return {
    hosts,
    hostsTruncated: Math.max(0, (g.hosts?.length ?? 0) - DEPTH_CAPS.hosts),
    totals: {
      hosts: num(g.totals?.hosts), braked: num(g.totals?.braked),
      deferrals: num(g.totals?.deferrals), deniedRate: num(g.totals?.deniedRate),
      responses429: num(g.totals?.responses429), responses503: num(g.totals?.responses503),
    },
  };
}

export function contextCostRows(status) {
  const c = status?.contextCost;
  if (!c?.known) return null;
  return {
    label: 'estimate',
    estTokens: num(c.estTokens),
    providerPromptTokens: c.providerPromptTokens ?? null,
    providerCompletionTokens: c.providerCompletionTokens ?? null,
    promptCompletionRatio: c.promptCompletionRatio ?? null,
    sections: Object.entries(c.sections ?? {})
      .map(([name, s]) => ({ name: text(name, 40), estTokens: num(s?.estTokens) }))
      .filter((s) => s.estTokens > 0)
      .sort((a, b) => b.estTokens - a.estTokens)
      .slice(0, DEPTH_CAPS.sections),
  };
}

export function optionsRows(status) {
  const actions = Array.isArray(status?.availableActions) ? status.availableActions : [];
  const available = actions.filter((a) => a?.available);
  return {
    availableCount: available.length,
    unavailableCount: actions.length - available.length,
    labels: available.slice(0, DEPTH_CAPS.actions).map((a) => text(a.label ?? a.id, 120)),
    quarantined: num(status?.recovery?.quarantined),
  };
}
