/*
  Pure row builders for the War Room (attack graph, chains, recon map,
  timeline, findings, authz matrix). The payload can be partial or from
  an older build: a null row, an object where a label belongs, a string
  CVSS score, or non-array steps/cells must render as an empty/coerced
  row, never crash the page or reach React as a child. Type, severity,
  relation, status and cell state are whitelisted to the CSS classes
  and i18n keys that exist; chatId must be a safe route segment before
  it becomes a link; a date only counts when it is a real ISO
  timestamp. Node/chain ids are made unique (a missing or duplicate id
  gets a synthetic one) so selection, layout and React keys never
  reuse another row — but only a real, first-seen id is usable, so
  delete/confirm actions stay disabled for junk rows and junk never
  reaches the API.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const list = (v) => (Array.isArray(v) ? v : []);
const text = (v, max = 200) => capText(
  typeof v === 'string' ? v : (typeof v === 'number' && Number.isFinite(v) ? String(v) : ''), max);

const NODE_TYPES = ['asset', 'endpoint', 'tech', 'finding'];
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
const RELATIONS = ['hosts', 'exposes', 'uses', 'leads_to', 'chains_with', 'affects'];
const FINDING_STATUSES = ['suspected', 'confirmed'];
const CHAIN_STATUSES = ['proposed', 'confirmed', 'rejected'];
const TIMELINE_KINDS = ['start', 'done', 'error', 'gap'];
const AUTHZ_STATES = ['unknown', 'allowed', 'denied', 'leak', 'suspected'];
// Backend caps: 2000 graph nodes, 10 chain steps, 60 timeline steps,
// 250 authz rows. These are runaway-payload brakes, not page sizes.
const MAX_NODES = 2000;
const MAX_EDGES = 6000;
const MAX_CHAINS = 500;
const MAX_TARGETS = 200;
const MAX_STEPS = 20;
const MAX_TIMELINE = 200;
const MAX_FINDINGS = 500;
const MAX_AUTHZ_ROWS = 250;
const MAX_HUNTS = 200;
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,80}$/;
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}/;

function dateOrNull(value) {
  if (typeof value !== 'string' || !ISO_PREFIX.test(value)) return null;
  return Number.isNaN(new Date(value).getTime()) ? null : capText(value, 40);
}

export function countOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function severityOrNull(value) {
  return SEVERITIES.includes(value) ? value : null;
}

// A CVSS score only counts as a real number in range: a string score
// used to reach .toFixed() in render and crash the findings tab.
function scoreOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10 ? value : null;
}

function severityForScore(score) {
  if (score === 0) return 'none';
  if (score < 4) return 'low';
  if (score < 7) return 'medium';
  if (score < 9) return 'high';
  return 'critical';
}

// Real first-seen id stays; missing/duplicate ids get a synthetic one
// that cannot collide with — or shadow — any real id in the list, so
// `reserved` carries every raw id up front.
function uniqueId(rawId, index, seen, reserved = new Set()) {
  if (rawId && !seen.has(rawId)) {
    seen.add(rawId);
    return { id: rawId, idUsable: true };
  }
  let id = `row-${index}`;
  while (seen.has(id) || reserved.has(id)) id = `${id}-x`;
  seen.add(id);
  return { id, idUsable: false };
}

function reservedIds(rows, field, max) {
  const reserved = new Set();
  for (const value of list(rows).slice(0, max)) {
    const id = text(obj(value)[field], 300);
    if (id) reserved.add(id);
  }
  return reserved;
}

export function nodeRow(value, index = 0, seen = new Set(), reserved = new Set()) {
  const node = obj(value);
  const { id, idUsable } = uniqueId(text(node.id, 80), index, seen, reserved);
  const chatId = typeof node.chatId === 'string' ? node.chatId : '';
  const cvssScore = scoreOrNull(node.cvssScore);
  const cvssSeverity = SEVERITIES.includes(node.cvssSeverity) || node.cvssSeverity === 'none'
    ? node.cvssSeverity
    : (cvssScore != null ? severityForScore(cvssScore) : null);
  return {
    key: id,
    id,
    idUsable,
    type: NODE_TYPES.includes(node.type) ? node.type : 'asset',
    label: text(node.label, 300),
    target: text(node.target, 200) || null,
    severity: severityOrNull(node.severity),
    status: FINDING_STATUSES.includes(node.status) ? node.status : null,
    evidence: text(node.evidence, 4000),
    fileIds: list(node.fileIds)
      .filter((f) => typeof f === 'string' && SAFE_SEGMENT.test(f))
      .slice(0, 10),
    chatId: SAFE_SEGMENT.test(chatId) ? chatId : null,
    cvssVector: text(node.cvssVector, 200) || null,
    cvssScore,
    cvssSeverity,
    createdAt: dateOrNull(node.createdAt),
    updatedAt: dateOrNull(node.updatedAt),
  };
}

export function nodeRows(data, max = MAX_NODES) {
  const seen = new Set();
  const reserved = reservedIds(data, 'id', max);
  return list(data).slice(0, max).map((node, i) => nodeRow(node, i, seen, reserved));
}

export function edgeRows(data) {
  const seen = new Set();
  const reserved = reservedIds(data, 'id', MAX_EDGES);
  return list(data).slice(0, MAX_EDGES).map((value, i) => {
    const edge = obj(value);
    const { id } = uniqueId(text(edge.id, 80), i, seen, reserved);
    return {
      key: id,
      id,
      from: text(edge.from, 80),
      to: text(edge.to, 80),
      relation: RELATIONS.includes(edge.relation) ? edge.relation : 'leads_to',
    };
  });
}

export function chainRows(data) {
  const seen = new Set();
  const reserved = reservedIds(data, 'id', MAX_CHAINS);
  return list(data).slice(0, MAX_CHAINS).map((value, i) => {
    const chain = obj(value);
    const { id, idUsable } = uniqueId(text(chain.id, 80), i, seen, reserved);
    return {
      key: id,
      id,
      idUsable,
      title: text(chain.title, 200),
      impact: text(chain.impact, 2000),
      // The badge always renders, so junk severity reads as info (the
      // backend's own floor); junk status reads as null so no label
      // lies and no confirm/reject action is offered for it.
      severity: severityOrNull(chain.severity) ?? 'info',
      status: CHAIN_STATUSES.includes(chain.status) ? chain.status : null,
      steps: list(chain.steps)
        .filter((s) => typeof s === 'string' && s)
        .map((s) => capText(s, 80))
        .slice(0, MAX_STEPS),
    };
  });
}

export function targetRows(data) {
  const seen = new Set();
  const rows = [];
  for (const value of list(data).slice(0, MAX_TARGETS)) {
    const row = obj(value);
    const target = text(row.target, 200);
    if (!target || seen.has(target)) continue;
    seen.add(target);
    rows.push({
      key: target,
      target,
      assets: countOrZero(row.assets),
      findings: countOrZero(row.findings),
      worst: severityOrNull(row.worst),
    });
  }
  return rows;
}

export function graphView(data) {
  const graph = obj(data);
  return {
    targets: targetRows(graph.targets),
    nodes: nodeRows(graph.nodes),
    edges: edgeRows(graph.edges),
    chains: chainRows(graph.chains),
  };
}

/*
  Mutations fold back over the raw cached payload without trusting its
  shape: a non-array nodes/edges/chains or a chain with non-array steps
  must not throw inside setData and take the page down with it.
*/
export function removeNodeFromGraph(current, nodeId) {
  const graph = obj(current);
  return {
    ...graph,
    nodes: list(graph.nodes).filter((n) => obj(n).id !== nodeId),
    edges: list(graph.edges).filter((e) => obj(e).from !== nodeId && obj(e).to !== nodeId),
    chains: list(graph.chains).filter((c) => !list(obj(c).steps).includes(nodeId)),
  };
}

export function mergeChain(current, updated) {
  const graph = obj(current);
  const next = obj(updated);
  const nextId = typeof next.id === 'string' ? next.id : '';
  return {
    ...graph,
    chains: list(graph.chains).map((c) => (nextId && obj(c).id === nextId ? { ...obj(c), ...next } : c)),
  };
}

export function timelineRows(data) {
  return list(data).slice(0, MAX_TIMELINE).map((value, i) => {
    const step = obj(value);
    return {
      key: `step-${i}`,
      kind: TIMELINE_KINDS.includes(step.kind) ? step.kind : 'step',
      label: text(step.label, 300),
      at: dateOrNull(step.at),
    };
  });
}

/*
  Hunt picker options: hunts that touched this target first, then every
  other hunt. `nodes` are coerced node rows (chatId already a safe
  segment or null); `chats` is the raw chats payload — a null row or an
  object title coerces away instead of crashing the picker. Title
  display cleanup (own-domain links) stays with the page.
*/
export function huntOptions(nodes, chats) {
  const titles = new Map();
  for (const chat of list(chats)) {
    const row = obj(chat);
    const id = typeof row.id === 'string' ? row.id : '';
    if (id && SAFE_SEGMENT.test(id) && !titles.has(id)) titles.set(id, text(row.title, 300));
  }
  const options = [];
  const seen = new Set();
  const push = (id) => {
    if (!id || seen.has(id) || options.length >= MAX_HUNTS) return;
    seen.add(id);
    options.push({ id, title: titles.get(id) ?? '' });
  };
  for (const node of list(nodes)) {
    const chatId = obj(node).chatId;
    if (typeof chatId === 'string' && SAFE_SEGMENT.test(chatId)) push(chatId);
  }
  for (const id of titles.keys()) push(id);
  return options;
}

export function authzView(data) {
  const view = obj(data);
  const seen = new Set();
  const reserved = reservedIds(view.rows, 'resourceKey', MAX_AUTHZ_ROWS);
  const rows = list(view.rows).slice(0, MAX_AUTHZ_ROWS).map((value, i) => {
    const row = obj(value);
    const { id: key } = uniqueId(text(row.resourceKey, 300), i, seen, reserved);
    return {
      key,
      method: text(row.method, 20),
      host: text(row.host, 300),
      pathTemplate: text(row.pathTemplate, 500),
      ownerActor: text(row.ownerActor, 80),
      sensitivity: text(row.sensitivity, 80),
      cells: list(row.cells).slice(0, 8).map((cellValue, j) => {
        const cell = obj(cellValue);
        return {
          key: `cell-${j}`,
          actor: text(cell.actor, 80),
          state: AUTHZ_STATES.includes(cell.state) ? cell.state : 'unknown',
          stale: cell.stale === true,
          closed: cell.closed === true,
        };
      }),
    };
  });
  const summary = view.summary && typeof view.summary === 'object' && !Array.isArray(view.summary)
    ? {
      allowed: countOrZero(view.summary.allowed),
      denied: countOrZero(view.summary.denied),
      leak: countOrZero(view.summary.leak),
      suspected: countOrZero(view.summary.suspected),
      unknown: countOrZero(view.summary.unknown),
    }
    : null;
  return { rows, summary };
}

export function findingsView(data) {
  const view = obj(data);
  const summary = view.summary && typeof view.summary === 'object' && !Array.isArray(view.summary)
    ? { confirmed: countOrZero(view.summary.confirmed), suspected: countOrZero(view.summary.suspected) }
    : null;
  return { items: nodeRows(view.items, MAX_FINDINGS), summary };
}

// CVSS calculator result: no real score in range, no result — the page
// shows its "enter a vector" line instead of crashing on .toFixed().
export function cvssResult(data) {
  const result = obj(data);
  const score = scoreOrNull(result.score);
  if (score == null) return null;
  return {
    score,
    severity: SEVERITIES.includes(result.severity) || result.severity === 'none'
      ? result.severity
      : severityForScore(score),
    vector: text(result.vector, 200),
  };
}
