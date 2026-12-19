/*
  Pure helpers for the War Room plan panel: which hunt controls are
  available for a supervisor status, and compact summary lines. Kept
  separate from the component so the rules are unit-testable. Labels
  come from code enums/counts only — never model text.
*/

import { capText } from '../../utils/format.js';

// Status payloads can be partial or from an older build: a null row in
// a list, an object where a count belongs, or a negative count must
// render as an empty row / zero, never crash the War Room or reach
// React as a child. Only real numbers (or numeric strings) count —
// Number(true)/Number([5]) would invent values — and counts never go
// below zero. Text is a string (or a plain number), never an object
// stringified to "[object Object]".
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const list = (v) => (Array.isArray(v) ? v : []);
const num = (v) => {
  if (typeof v !== 'number' && typeof v !== 'string') return 0;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};
// Provider-reported counts: missing/junk stays null (honest "not
// recorded"), a real but negative value clamps to zero.
const maybeNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : null);
const text = (v, max = 200) => capText(
  typeof v === 'string' ? v : (typeof v === 'number' && Number.isFinite(v) ? String(v) : ''), max);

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
  const roles = obj(status?.spendByRole?.roles);
  return ['planner', 'manager', 'workers', 'verify', 'other'].map((role) => {
    const row = obj(roles[role]);
    return {
      role,
      tokens: num(row.tokens),
      sharePct: Math.min(100, num(row.sharePct)),
      calls: num(row.calls),
      costUsd: num(row.costUsd),
    };
  });
}

export function verdictRows(status) {
  return Object.entries(obj(status?.verdicts?.byVerdict))
    .map(([verdict, count]) => ({ verdict: text(verdict, 60), count: num(count) }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 24);
}

export function formatTokens(n) {
  // Same boundary rule as utils/tokens: junk clamps to 0 and rounding
  // promotes (999,950 is "1.00M", never "1000.0K" / "InfinityM").
  const raw = typeof n === 'number' || typeof n === 'string' ? Number(n) : NaN;
  const value = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  if (value >= 999_995_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 999_950) return `${(value / 1_000_000).toFixed(2)}M`;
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
export const DEPTH_CAPS = Object.freeze({ hosts: 8, next: 8, sections: 8, actions: 12 });

export function pctOf(part, total) {
  const t = num(total);
  // A part larger than its total (stale counters) is 100%, never 200%.
  return t > 0 ? Math.min(100, Math.round((num(part) / t) * 100)) : null;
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
    hosts: list(b.hosts).slice(0, DEPTH_CAPS.hosts).map((row) => {
      const h = obj(row);
      return {
        asset: text(h.asset, 160),
        status: text(h.status, 40),
        toolPages: num(h.toolPages),
        flowKinds: list(h.flowKinds).slice(0, 6).map((k) => text(k, 40)).filter(Boolean),
      };
    }),
    hostsTruncated: Math.max(0, list(b.hosts).length - DEPTH_CAPS.hosts),
  };
}

export function frontierRows(status) {
  const f = status?.depth?.frontier;
  if (!f) return null;
  return {
    phase: text(f.phase, 40) || null,
    frozen: f.frozen === true,
    total: num(f.total),
    accounted: num(f.accounted),
    tested: num(f.tested),
    closedWithReason: num(f.closedWithReason),
    unresolved: num(f.unresolved),
    pct: pctOf(f.accounted, f.total),
    complete: f.complete === true,
    next: list(f.next).slice(0, DEPTH_CAPS.next).map((row) => {
      const c = obj(row);
      return {
        assetKey: text(c.assetKey, 160), riskFamily: text(c.riskFamily, 60),
        actor: text(c.actor, 30), status: text(c.status, 30),
      };
    }),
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
    next: list(a.next).slice(0, 3).map((row) => {
      const n = obj(row);
      return {
        method: text(n.method, 12), host: text(n.host, 160),
        pathTemplate: text(n.pathTemplate, 200), actor: text(n.actor, 30),
        state: text(n.state, 30), stale: n.stale === true,
      };
    }),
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
    next: list(l.next).slice(0, 3).map((row) => {
      const n = obj(row);
      return {
        workflowKind: text(n.workflowKind, 40), kind: text(n.kind, 40),
        host: text(n.host, 160), needsDeclaration: n.needsDeclaration === true,
      };
    }),
  };
}

export function findingsRows(status) {
  const f = status?.depth?.findings;
  const m = status?.depth?.media;
  if (!f && !m) return null;
  const classes = obj(f?.verificationClasses);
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
  const hosts = list(g.hosts).map(obj)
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
    hostsTruncated: Math.max(0, list(g.hosts).length - DEPTH_CAPS.hosts),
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
    providerPromptTokens: maybeNum(c.providerPromptTokens),
    providerCompletionTokens: maybeNum(c.providerCompletionTokens),
    promptCompletionRatio: typeof c.promptCompletionRatio === 'number'
      && Number.isFinite(c.promptCompletionRatio) && c.promptCompletionRatio >= 0
      ? c.promptCompletionRatio : null,
    sections: Object.entries(obj(c.sections))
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
    labels: available.slice(0, DEPTH_CAPS.actions).map((a) => text(a.label ?? a.id, 120)).filter(Boolean),
    quarantined: num(status?.recovery?.quarantined),
  };
}

/*
  Direct sections (head, queue, workers, stall ladder, budget,
  completion): PlanPanel.jsx used to render these status.* fields
  straight to React, so a null row threw, an object title crashed
  React, a null reservation threw on .sharePct, and duplicate/missing
  ids made React reuse the wrong row. Same guards as the depth rows:
  everything leaves here as renderable text/numbers, keys are unique
  per list (bare id kept when it is unique), lists capped so a huge
  hunt cannot freeze the panel.
*/
const keyed = (rows, idOf) => {
  const seen = new Set();
  return rows.map((row, i) => {
    const base = idOf(row) || 'row';
    const key = seen.has(base) ? `${base}:${i}` : base;
    seen.add(key);
    return { ...row, key };
  });
};

export function planHead(status) {
  const s = obj(status);
  return {
    label: text(obj(s.chat).label, 160),
    epoch: num(s.epoch),
    tick: num(s.tick),
    running: Boolean(s.running),
    outcome: text(s.outcome, 60),
    controlState: text(obj(s.control).state, 60),
    queueCount: num(s.queueCount),
  };
}

const intentRows = (rows) => keyed(
  list(rows).slice(0, 100).map((row) => {
    const intent = obj(row);
    return {
      id: text(intent.id, 80), kind: text(intent.kind, 40),
      title: text(intent.title, 200), status: text(intent.status, 40),
      attempts: num(intent.attempts), maxAttempts: num(intent.maxAttempts),
    };
  }),
  (row) => row.id,
);

export function queueRows(status) {
  return intentRows(obj(status).queue);
}

export function activeRows(status) {
  return intentRows(obj(status).active);
}

export function workerSummary(status) {
  const w = obj(obj(status).workers);
  return {
    active: num(w.active),
    retired: num(w.retired),
    workers: keyed(
      list(w.workers).slice(0, 100).map((row) => {
        const worker = obj(row);
        return {
          id: text(worker.id, 80), family: text(worker.family, 40),
          lane: text(worker.lane, 60), generation: num(worker.generation),
          status: text(worker.status, 40),
          tokensUsed: num(worker.tokensUsed), tokenSlice: num(worker.tokenSlice),
        };
      }),
      (row) => row.id,
    ),
  };
}

export function ladderRows(status) {
  const ladder = obj(obj(status).stallLadder);
  return {
    rungs: keyed(
      list(ladder.ladder).slice(0, 24).map((row) => {
        const rung = obj(row);
        return { action: text(rung.action, 60), current: rung.current === true };
      }),
      (row) => row.action,
    ),
    recent: list(ladder.recent).slice(0, 5).map((row, i) => {
      const stall = obj(row);
      return {
        key: `stall:${i}`, kind: text(stall.kind, 60),
        recovery: text(stall.recovery, 60),
      };
    }),
  };
}

export function budgetRows(status) {
  const budget = obj(obj(status).budget);
  const cap = budget.cap && typeof budget.cap === 'object' && !Array.isArray(budget.cap)
    ? {
      remainingTokens: num(budget.cap.remainingTokens),
      budgetCapTokens: num(budget.cap.budgetCapTokens),
    }
    : null;
  return {
    reservations: Object.entries(obj(budget.reservations)).slice(0, 24)
      .map(([role, row]) => {
        const r = obj(row);
        return {
          role: text(role, 40),
          sharePct: Math.min(100, num(r.sharePct)),
          // An explicit null means unlimited; a junk value (or a
          // junk row) is 0 left, never silently upgraded to unlimited.
          remainingTokens: row && typeof row === 'object' && !Array.isArray(row)
            && r.remainingTokens === null ? null : num(r.remainingTokens),
          spentTokens: num(r.spentTokens),
        };
      }),
    cap,
    low: budget.low === true,
  };
}

export function completionRows(status) {
  return keyed(
    list(obj(obj(status).completion).items).slice(0, 100).map((row) => {
      const item = obj(row);
      return {
        code: text(item.code, 60), label: text(item.label, 200),
        count: num(item.count),
        ok: item.ok === true ? true : item.ok === false ? false : null,
      };
    }),
    (row) => row.code,
  );
}

export function reportLanguageName(langStatus) {
  const s = obj(langStatus);
  return text(s.activeName, 60) || text(s.activeLanguage, 60) || 'English';
}
