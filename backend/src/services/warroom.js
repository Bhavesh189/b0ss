/**
 * War Room — the attack graph of a user's hunts.
 *
 * Nodes are what B0SS found: assets (domains, hosts), endpoints, technologies
 * and findings (with a severity and the evidence behind it). Edges say how
 * they connect ("hosts", "exposes", "leads_to"). Chains are the agent's
 * proposals for combining findings into one bigger impact (e.g. an open
 * redirect + an OAuth token leak = account takeover).
 *
 * Everything here is written by the agent's tools (add_graph_node,
 * link_findings, propose_chain); the user reads it in the War Room and may
 * confirm/reject a chain or delete a node. Stored per user (warroom/*.json).
 *
 * The hunt timeline is not stored twice: it is read from the hunt's own
 * event log (the same live status steps the avatar panel shows).
 */
import { errors } from '../lib/errors.js';
import { id } from '../lib/crypto.js';
import { baseScore } from '../lib/cvss.js';
import { userData } from '../storage/userData.js';
import { isoOrNull } from '../lib/pagination.js';
import { readEvents } from '../storage/eventLog.js';

export const NODE_TYPES = ['asset', 'endpoint', 'tech', 'finding'];
export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
export const RELATIONS = ['hosts', 'exposes', 'uses', 'leads_to', 'chains_with', 'affects'];
const SEV_RANK = Object.assign(Object.create(null), { info: 0, low: 1, medium: 2, high: 3, critical: 4 });
const MAX_NODES = 2000;

const clean = (v, max) => String(v ?? '').trim().slice(0, max);

/** Root target for grouping: "api.dev.example.com" -> "example.com" (good enough for a map). */
export function rootTarget(label) {
  const host = clean(label, 300).replace(/^[a-z]+:\/\//i, '').split(/[/?#:]/)[0].toLowerCase();
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return host;
  const parts = host.split('.').filter(Boolean);
  if (parts.length <= 2) return host;
  const sld = parts[parts.length - 2];
  // co.uk / com.au style suffixes keep three labels.
  return (sld.length <= 3 && parts[parts.length - 1].length === 2 ? parts.slice(-3) : parts.slice(-2)).join('.');
}

const HOSTISH = /^([a-z]+:\/\/)?[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?([/?#].*)?$/i;

/**
 * Which recon map a node belongs to: the explicit target, else its parent's,
 * else the host in its label, else the latest target of this hunt.
 */
async function pickTarget(userId, nodes, { input, label, type, chatId }) {
  const explicit = clean(input.target, 200).toLowerCase();
  if (explicit) return rootTarget(explicit);
  if (input.parentId) {
    const parent = await nodes.get(input.parentId);
    if (parent) return parent.target;
  }
  if (type === 'asset' || HOSTISH.test(label)) return rootTarget(label);
  const recent = (await nodes.all()).filter((n) => !chatId || n.chatId === chatId).sort((a, b) => ((a.updatedAt ?? a.createdAt) < (b.updatedAt ?? b.createdAt) ? 1 : -1))[0];
  return recent?.target ?? 'unsorted';
}

/** Shared node shape for the War Room API (graph, findings list). */
export function toNode(n) {
  const isFinding = n.type === 'finding';
  return {
    id: n.id,
    type: n.type,
    label: n.label,
    target: n.target,
    severity: isFinding ? n.severity ?? 'info' : null,
    status: n.status ?? null,
    evidence: n.evidence ?? '',
    fileIds: n.fileIds ?? [],
    chatId: n.chatId ?? null,
    createdBy: n.createdBy ?? null,
    cvssVector: isFinding ? n.cvssVector ?? null : null,
    cvssScore: isFinding ? n.cvssScore ?? null : null,
    cvssSeverity: isFinding ? n.cvssSeverity ?? null : null,
    createdAt: isoOrNull(n.createdAt),
    updatedAt: isoOrNull(n.updatedAt) ?? isoOrNull(n.createdAt),
  };
}

/**
 * Validates an optional CVSS vector for a finding node. Returns the stored
 * fields ({ cvssVector, cvssScore, cvssSeverity }) or null when no vector
 * was given. An invalid vector is a validation error, never stored.
 */
function cvssFields(input) {
  const raw = input?.cvssVector;
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > 200) throw errors.validation('cvssVector must be a CVSS:3.1 vector string', { field: 'cvssVector' });
  const scored = baseScore(raw);
  return { cvssVector: scored.vector, cvssScore: scored.score, cvssSeverity: scored.severity };
}

/** Adds a node, or updates the existing one with the same type + label (agents repeat themselves). */
export async function addNode(userId, input, { chatId = null, createdBy = null } = {}) {
  const type = NODE_TYPES.includes(input.type) ? input.type : null;
  if (!type) throw errors.validation(`type must be one of ${NODE_TYPES.join(', ')}`, { field: 'type' });
  const label = clean(input.label, 300);
  if (!label) throw errors.validation('label is required', { field: 'label' });
  const severity = type === 'finding' ? (SEVERITIES.includes(input.severity) ? input.severity : 'info') : null;
  const nodes = userData(userId).graphNodes;
  const target = await pickTarget(userId, nodes, { input, label, type, chatId });
  const now = new Date().toISOString();
  const existing = (await nodes.find((n) => n.type === type && n.label.toLowerCase() === label.toLowerCase() && n.target === target))[0];
  const evidence = clean(input.evidence, 4000);
  const fileIds = (Array.isArray(input.fileIds) ? input.fileIds : []).filter((f) => /^file_[A-Za-z0-9_-]+$/.test(f)).slice(0, 10);
  // CVSS only applies to findings; other node types ignore the vector.
  const cvss = type === 'finding' ? cvssFields(input) : null;
  if (existing) {
    const patch = { updatedAt: now };
    if (evidence) patch.evidence = evidence;
    if (severity) patch.severity = severity;
    if (input.status) patch.status = clean(input.status, 20);
    if (fileIds.length) patch.fileIds = [...new Set([...(existing.fileIds ?? []), ...fileIds])];
    if (cvss) Object.assign(patch, cvss);
    return { node: toNode(await nodes.patch(existing.id, patch)), created: false };
  }
  if ((await nodes.all()).length >= MAX_NODES) throw errors.validation('The War Room graph is full. Delete old nodes first.', { field: 'label' });
  const node = { id: id('node'), type, label, target, severity, status: type === 'finding' ? clean(input.status, 20) || 'suspected' : null, evidence, fileIds, chatId, createdBy, createdAt: now, updatedAt: now, ...(cvss ?? {}) };
  await nodes.insert(node);
  // Optional parent: "this endpoint is on that host".
  if (input.parentId) await linkNodes(userId, { from: input.parentId, to: node.id, relation: type === 'finding' ? 'affects' : 'hosts' }).catch(() => {});
  return { node: toNode(node), created: true };
}

export async function linkNodes(userId, { from, to, relation = 'leads_to', note = '' }) {
  if (from === to) throw errors.validation('A node cannot link to itself', { field: 'to' });
  const nodes = await userData(userId).graphNodes.all();
  if (!nodes.some((n) => n.id === from) || !nodes.some((n) => n.id === to)) throw errors.validation('Both nodes must exist (use the ids add_graph_node returned)', { field: 'from' });
  const rel = RELATIONS.includes(relation) ? relation : 'leads_to';
  const edges = userData(userId).graphEdges;
  const dup = (await edges.find((e) => e.from === from && e.to === to && e.relation === rel))[0];
  if (dup) return dup;
  const edge = { id: id('edge'), from, to, relation: rel, note: clean(note, 500), createdAt: new Date().toISOString() };
  await edges.insert(edge);
  return edge;
}

/** Combined severity of a chain: at least its worst step, or what the agent argued for. */
export function combinedSeverity(steps, claimed) {
  const worst = steps.reduce((m, s) => Math.max(m, SEV_RANK[s.severity] ?? 0), 0);
  const want = SEV_RANK[claimed] ?? worst;
  const rank = Math.max(worst, want);
  return Object.keys(SEV_RANK).find((k) => SEV_RANK[k] === rank);
}

export async function proposeChain(userId, { title, steps, impact, rationale = '', severity }, { chatId = null, createdBy = null } = {}) {
  const t = clean(title, 200);
  if (!t) throw errors.validation('title is required', { field: 'title' });
  if (!Array.isArray(steps) || steps.length < 2) throw errors.validation('A chain needs at least two finding ids, in order', { field: 'steps' });
  const nodes = await userData(userId).graphNodes.all();
  const resolved = steps.slice(0, 10).map((sid) => nodes.find((n) => n.id === sid));
  if (resolved.some((n) => !n)) throw errors.validation('Every step must be a node id from add_graph_node', { field: 'steps' });
  const chain = {
    id: id('chain'),
    title: t,
    steps: resolved.map((n) => n.id),
    impact: clean(impact, 2000),
    rationale: clean(rationale, 2000),
    severity: combinedSeverity(resolved, severity),
    status: 'proposed',
    chatId,
    createdBy,
    createdAt: new Date().toISOString(),
  };
  await userData(userId).chains.insert(chain);
  // Draw the chain on the graph too.
  for (let i = 1; i < resolved.length; i += 1) await linkNodes(userId, { from: resolved[i - 1].id, to: resolved[i].id, relation: 'chains_with' }).catch(() => {});
  return chain;
}

export async function setChainStatus(userId, chainId, status) {
  if (!['proposed', 'confirmed', 'rejected'].includes(status)) throw errors.validation('Unknown chain status', { field: 'status' });
  const c = await userData(userId).chains.patch(chainId, { status });
  if (!c) throw errors.notFound('Chain');
  return c;
}

export async function deleteNode(userId, nodeId) {
  if (!(await userData(userId).graphNodes.remove(nodeId))) throw errors.notFound('Node');
  await userData(userId).graphEdges.removeWhere((e) => e.from === nodeId || e.to === nodeId);
  await userData(userId).chains.removeWhere((c) => c.steps.includes(nodeId));
}

/** Everything the War Room page draws. `target` narrows it to one recon map. */
export async function getGraph(userId, { target } = {}) {
  const d = userData(userId);
  const [allNodes, allEdges, allChains] = await Promise.all([d.graphNodes.all(), d.graphEdges.all(), d.chains.all()]);
  const targets = {};
  for (const n of allNodes) {
    const t = (targets[n.target] ??= { target: n.target, assets: 0, findings: 0, worst: null, updatedAt: n.updatedAt ?? n.createdAt });
    if (n.type === 'finding') {
      t.findings += 1;
      if (!t.worst || SEV_RANK[n.severity] > SEV_RANK[t.worst]) t.worst = n.severity;
    } else t.assets += 1;
    if ((n.updatedAt ?? n.createdAt) > t.updatedAt) t.updatedAt = n.updatedAt ?? n.createdAt;
  }
  const nodes = target ? allNodes.filter((n) => n.target === target) : allNodes;
  const ids = new Set(nodes.map((n) => n.id));
  return {
    targets: Object.values(targets).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)),
    nodes: nodes.map(toNode),
    edges: allEdges.filter((e) => ids.has(e.from) && ids.has(e.to)),
    chains: allChains.filter((c) => c.steps.some((s) => ids.has(s))).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)),
  };
}

/** Short hunt timeline from the hunt's event log: start, each distinct step, end. */
export async function huntTimeline(userId, chatId, { max = 60 } = {}) {
  const events = await readEvents(userId, chatId, 0).catch(() => []);
  const out = [];
  let last = '';
  for (const e of events) {
    if (e.type === 'user_message') out.push({ at: e.at, kind: 'start', label: e.data?.message?.meta?.source && e.data.message.meta.source !== 'user' ? `Started by ${e.data.message.meta.source}` : 'Hunt started' });
    else if (e.type === 'status' && e.data?.label && e.data.label !== last && e.data.state !== 'idle') {
      last = e.data.label;
      out.push({ at: e.at, kind: e.data.state ?? 'step', label: e.data.label });
    } else if (e.type === 'done') out.push({ at: e.at, kind: 'done', label: 'Finished' });
    else if (e.type === 'error') out.push({ at: e.at, kind: 'error', label: e.data?.error?.code === 'cancelled' ? 'Stopped' : 'Failed' });
  }
  return out.length > max ? [...out.slice(0, 5), { at: null, kind: 'gap', label: `${out.length - max} more steps` }, ...out.slice(-(max - 6))] : out;
}
