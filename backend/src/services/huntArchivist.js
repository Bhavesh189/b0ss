/**
 * Archivist (Bhavesh, 2026-12-19): owns the hunt files the Hunter holds —
 * site map, feature inventory, endpoint inventory, coverage matrix
 * (feature x bug-class x tested?), leads board, dead ends, decisions.
 * Pure rendering from recorded state: coverage honesty is structural —
 * a cell is "tested" only when recorded work says so, everything else
 * shows as untested/blocked with its reason. Nothing is fabricated.
 */

const clean = (v, max = 300) => String(v ?? '').replace(/[\r\n|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const list = (v, max = 500) => (Array.isArray(v) ? v.slice(0, max) : []);

export const CELL_STATES = Object.freeze(['tested', 'untested', 'blocked', 'skipped']);

/**
 * Coverage matrix: one cell per (feature, bug class). `tested` entries are
 * recorded work keys "feature::bugClass" (or objects with those fields and
 * an optional state/reason). Unknown states read as untested, never tested.
 */
export function coverageMatrix({ features = [], bugClasses = [], recorded = [] } = {}) {
  const feats = [...new Set(list(features).map((f) => clean(f, 120)).filter(Boolean))];
  const classes = [...new Set(list(bugClasses).map((c) => clean(c, 80)).filter(Boolean))];
  const byKey = new Map();
  for (const r of list(recorded, 5000)) {
    if (typeof r === 'string') {
      const [f, c] = r.split('::');
      if (f && c) byKey.set(`${clean(f, 120)}::${clean(c, 80)}`, { state: 'tested', reason: '' });
    } else if (r && typeof r === 'object') {
      const f = clean(r.feature, 120); const c = clean(r.bugClass, 80);
      if (!f || !c) continue;
      const state = CELL_STATES.includes(r.state) ? r.state : 'untested';
      byKey.set(`${f}::${c}`, { state, reason: clean(r.reason, 200) });
    }
  }
  const cells = [];
  for (const feature of feats) {
    for (const bugClass of classes) {
      const hit = byKey.get(`${feature}::${bugClass}`);
      cells.push({ feature, bugClass, state: hit?.state ?? 'untested', reason: hit?.reason ?? '' });
    }
  }
  const counts = { tested: 0, untested: 0, blocked: 0, skipped: 0 };
  for (const cell of cells) counts[cell.state] += 1;
  return { cells, counts, total: cells.length, complete: cells.length > 0 && counts.untested === 0 && counts.blocked === 0 };
}

/** Honest one-paragraph coverage statement for UI/report. Never "fully tested" unless the matrix says so. */
export function coverageHonesty(matrix) {
  if (!matrix || !matrix.total) return 'Coverage: nothing recorded yet — no feature has been tested.';
  const { counts, total } = matrix;
  const parts = [`${counts.tested}/${total} feature x bug-class cells tested`];
  if (counts.untested) parts.push(`${counts.untested} untested`);
  if (counts.blocked) parts.push(`${counts.blocked} blocked`);
  if (counts.skipped) parts.push(`${counts.skipped} skipped with reason`);
  return `Coverage: ${parts.join(', ')}.${matrix.complete ? ' Matrix complete.' : ' Not fully tested yet.'}`;
}

function mdList(title, items, render) {
  const rows = list(items).map(render).filter(Boolean);
  return `# ${title}\n\n${rows.length ? rows.join('\n') : '_Nothing recorded yet._'}\n`;
}

/**
 * The hunt workspace files, rendered from recorded state only.
 * Returns { filename: markdown } for the Hunter to persist.
 */
export function huntFiles(state = {}) {
  const s = state && typeof state === 'object' ? state : {};
  const matrix = coverageMatrix(s.coverage ?? {});
  const matrixRows = matrix.cells.map((c) =>
    `| ${c.feature} | ${c.bugClass} | ${c.state} | ${c.reason} |`);
  return {
    'site-map.md': mdList('Site map', s.pages, (p) => `- ${clean(p?.url ?? p, 300)}${p?.title ? ` — ${clean(p.title, 120)}` : ''}`),
    'features.md': mdList('Feature inventory', s.features, (f) => `- ${clean(f?.name ?? f, 200)}${f?.kind ? ` (${clean(f.kind, 60)})` : ''}`),
    'endpoints.md': mdList('Endpoint inventory', s.endpoints, (e) => `- ${clean(e?.method ?? 'GET', 10)} ${clean(e?.url ?? e, 300)}`),
    'coverage-matrix.md': `# Coverage matrix\n\n${coverageHonesty(matrix)}\n\n| Feature | Bug class | State | Reason |\n|---|---|---|---|\n${matrixRows.join('\n')}\n`,
    'leads.md': mdList('Leads board', s.leads, (l) => `- [${clean(l?.status ?? 'open', 30)}] ${clean(l?.title ?? l?.detail ?? l, 300)}`),
    'dead-ends.md': mdList('Dead ends', s.deadEnds, (d) => `- ${clean(d?.what ?? d, 300)}${d?.why ? ` — ${clean(d.why, 200)}` : ''}`),
    'decisions.md': mdList('Decisions', s.decisions, (d) => `- ${clean(d?.what ?? d, 300)}${d?.why ? ` — ${clean(d.why, 200)}` : ''}`),
    'lessons.md': mdList('Lessons (self-improvement)', s.lessons, (l) => `- ${clean(l?.what ?? l, 300)}`),
  };
}
