/**
 * Per-hunt leads store (hunter-depth round, Bhavesh 2026-12-07).
 *
 * A human hunter collects leads as they go — an endpoint seen in a JS file,
 * a leaked key in a comment, a parameter that changed a response, an archived
 * URL — and works through them instead of forgetting them. This module is
 * that store: one per hunt (chat), persisted in the per-user data layer
 * (hunts/<chatId>/leads.json), never in Mongo.
 *
 * A lead is followed up or explicitly dropped with a reason; it is never
 * silently left open. The guard reads the open leads before it lets a hunt
 * end on "coverage complete" (see agent.js), and the agent reads them every
 * phase (leadsBlock) so a lead found in phase 1 is still on the table in
 * phase 5.
 *
 * Hypotheses live in the target notes (reasoningLoop.js) and in the hunt log
 * (kind 'hypothesis'); this module reads the hunt-log side of them, which is
 * hunt-scoped, so an old open hypothesis from a previous hunt on the same
 * target never blocks this one.
 */
import crypto from 'node:crypto';
import { userData } from '../storage/userData.js';
import { readHuntLog } from './huntLog.js';
import { hostOf } from './scope.js';
import { scoreExtractedLead } from './huntPriority.js';
import { budgetedLines } from './contextCost.js';

export const LEAD_KINDS = ['endpoint', 'api-key', 'param', 'comment', 'url', 'hypothesis'];
export const LEAD_STATUSES = ['open', 'followed', 'dropped'];

/** Most promising first: a leaked key or a concrete endpoint beats a comment hint. */
const KIND_PRIORITY = Object.assign(Object.create(null), { 'api-key': 1, endpoint: 1, param: 2, comment: 2, url: 3, hypothesis: 2 });

const leadsStore = (userId, chatId) => userData(userId).huntLeads(chatId);

function clean(text, max) {
  return String(text ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * Adds a lead, or returns the existing open one when the same artefact was
 * already recorded (kind + target + detail). A lead the agent already
 * followed or dropped is not re-opened by a second sighting.
 */
export async function addLead(userId, chatId, { kind, target, detail, value = null, source = null, priority = null } = {}) {
  if (!LEAD_KINDS.includes(kind)) throw new Error(`Unknown lead kind: ${kind}`);
  const t = clean(target, 500);
  const d = clean(detail, 500);
  if (!t || !d) throw new Error('A lead needs a target and a detail');
  const lead = {
    id: `lead_${crypto.randomBytes(6).toString('hex')}`,
    kind,
    target: t,
    detail: d,
    ...(value ? { value: String(value).slice(0, 500) } : {}),
    source: clean(source, 80) || null,
    status: 'open',
    priority: Number.isInteger(priority) ? Math.max(1, Math.min(3, priority)) : (KIND_PRIORITY[kind] ?? 3),
    at: new Date().toISOString(),
  };
  const existing = await leadsStore(userId, chatId).update((items) => {
    // Supervisor widen loop guard: a followed/dropped lead is not
    // re-opened by a second sighting of the same artefact.
    const hit = items.find((x) => x.kind === kind && x.target === t && x.detail === d);
    if (hit) return hit;
    items.push(lead);
    return null;
  });
  return existing ?? lead;
}

/** All leads for a hunt, oldest first. */
export async function listLeads(userId, chatId) {
  return leadsStore(userId, chatId).all();
}

/**
 * Open leads, most promising first. Without a priority context this is the
 * legacy order (priority, then OLDEST first — verify the oldest open lead
 * before opening new work, hunt-4 fix), unchanged. With a context (Cycle 4)
 * leads order by orderingScore: kind + explicit priority signal, bounded
 * program economics, ageing bonus (1/day, cap 12) and failure penalties —
 * returned as copies carrying priorityScore/reasons, never mutated in place.
 */
export function sortOpenLeads(leads, priorityContext = null) {
  const open = (leads ?? []).filter((l) => l?.status === 'open');
  if (!priorityContext) {
    return open.sort((a, b) => (a.priority ?? 3) - (b.priority ?? 3) || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  }
  return open
    .map((lead, index) => {
      const priority = scoreExtractedLead(lead, priorityContext);
      return {
        lead: {
          ...lead,
          priorityScore: priority.score,
          priorityReasons: priority.reasons,
          orderingScore: priority.orderingScore,
          ageBonus: priority.ageBonus,
        },
        index,
      };
    })
    .sort((a, b) => b.lead.orderingScore - a.lead.orderingScore
      || (KIND_PRIORITY[a.lead.kind] ?? 3) - (KIND_PRIORITY[b.lead.kind] ?? 3)
      || (a.lead.priority ?? 3) - (b.lead.priority ?? 3)
      || (a.lead.at < b.lead.at ? -1 : a.lead.at > b.lead.at ? 1 : 0)
      || a.index - b.index)
    .map(({ lead }) => lead);
}

export async function openLeads(userId, chatId, priorityContext = null) {
  return sortOpenLeads(await listLeads(userId, chatId), priorityContext);
}

/** The single most promising open lead, or null. Pure over a list, for tests. */
export function nextLead(leads, priorityContext = null) {
  return sortOpenLeads(leads, priorityContext)[0] ?? null;
}

/**
 * Marks a lead followed (the agent tested its target). A dropped lead stays
 * dropped — testing a dead end again does not resurrect it.
 */
export async function followLead(userId, chatId, leadId) {
  return leadsStore(userId, chatId).update((items) => {
    const lead = items.find((x) => x.id === leadId);
    if (!lead || lead.status !== 'open') return null;
    lead.status = 'followed';
    lead.followedAt = new Date().toISOString();
    return { ...lead };
  });
}

/**
 * Drops a lead. The reason is REQUIRED — a dropped lead with no reason is
 * how a hunter re-tests the same dead end next week (same rule as
 * reasoningLoop.dropLead).
 */
export async function dropLeadStore(userId, chatId, leadId, reason) {
  if (!clean(reason, 300)) throw new Error('A reason is required to drop a lead');
  return leadsStore(userId, chatId).update((items) => {
    const lead = items.find((x) => x.id === leadId);
    if (!lead || lead.status !== 'open') return null;
    lead.status = 'dropped';
    lead.reason = clean(reason, 300);
    lead.droppedAt = new Date().toISOString();
    return { ...lead };
  });
}

/**
 * Reopens a dropped lead (Cycle 25 user option). The drop reason stays
 * on the record as history; reopening needs its own reason so the
 * ledger never shows a lead bouncing without a why.
 */
export async function reopenLeadStore(userId, chatId, leadId, reason) {
  if (!clean(reason, 300)) throw new Error('A reason is required to reopen a lead');
  return leadsStore(userId, chatId).update((items) => {
    const lead = items.find((x) => x.id === leadId);
    if (!lead || lead.status !== 'dropped') return null;
    lead.status = 'open';
    lead.reopenedAt = new Date().toISOString();
    lead.reopenReason = clean(reason, 300);
    return { ...lead };
  });
}

// ---------------------------------------------------------------------------
// Hypotheses of THIS hunt (from the hunt log, hunt-scoped)
// ---------------------------------------------------------------------------

/**
 * Open hypotheses this hunt recorded (record_hypothesis writes kind
 * 'hypothesis' entries with the chat id). Latest status per identical text
 * wins, newest first — the same rule as reasoningLoop.readHypotheses, but
 * scoped to this hunt instead of the target note.
 */
export async function openHuntHypotheses(userId, chatId) {
  const lines = await readHuntLog(userId, chatId).catch(() => []);
  const byText = new Map();
  let order = 0;
  for (const line of lines) {
    if (line?.kind !== 'hypothesis' || typeof line.hypothesis !== 'string') continue;
    order += 1;
    byText.set(line.hypothesis.trim(), { hypothesis: line.hypothesis.trim(), status: line.status ?? 'open', reason: line.reason ?? null, target: line.target ?? null, order });
  }
  return [...byText.values()].filter((h) => h.status === 'open').sort((a, b) => b.order - a.order);
}

/**
 * Everything still open in a hunt: leads from the store + hypotheses from
 * the hunt log. The guard calls this before it lets a hunt end.
 */
export async function openHuntItems(userId, chatId) {
  const [leads, hypotheses] = await Promise.all([openLeads(userId, chatId), openHuntHypotheses(userId, chatId)]);
  return { leads, hypotheses, count: leads.length + hypotheses.length };
}

// ---------------------------------------------------------------------------
// Following up: did a tool call test a lead's target?
// ---------------------------------------------------------------------------

/** The URL/host a tool call actually hit, for the tools that test a target. */
function callTarget(call) {
  const args = call?.args ?? {};
  const raw = args.url ?? args.target ?? args.host ?? args.domain ?? '';
  return String(raw ?? '');
}

/**
 * Whether one settled tool call tested a lead. Pure, exported for tests.
 * - endpoint / url lead: the call fetched that URL (same host + path).
 * - param lead: the fetched URL carries that parameter name.
 * - comment lead: the call fetched the file the comment came from.
 * - api-key lead: the call's arguments carry the key value itself (the
 *   agent used the key) — fetching any page on the host does NOT count.
 * Only successful calls count (ok !== false); a refused/failed call proved
 * nothing about the lead.
 */
export function leadTestedBy(lead, call) {
  if (!lead || call?.ok === false) return false;
  const url = callTarget(call);
  if (!url) return false;
  const leadHost = hostOf(lead.target);
  const callHost = hostOf(url);
  if (lead.kind === 'api-key') {
    const value = String(lead.value ?? '');
    if (!value) return false;
    return JSON.stringify(call.args ?? '').includes(value);
  }
  if (!leadHost || !callHost || leadHost !== callHost) return false;
  if (lead.kind === 'param') {
    try {
      const params = new URL(url.includes('://') ? url : `https://${url}`).searchParams;
      // The parameter name lives in detail (discover_params stores it there);
      // value is checked too, in case a caller put the name there instead.
      return params.has(lead.detail) || (typeof lead.value === 'string' && params.has(lead.value));
    } catch {
      return url.includes(`${lead.detail}=`);
    }
  }
  if (lead.kind === 'comment') return url === lead.target;
  // endpoint / url / hypothesis: same host and same path (or the lead's exact URL).
  try {
    const leadUrl = new URL(lead.target.includes('://') ? lead.target : `https://${lead.target}`);
    const callUrl = new URL(url.includes('://') ? url : `https://${url}`);
    return leadUrl.pathname === callUrl.pathname || url === lead.target;
  } catch {
    return url === lead.target;
  }
}

/**
 * Marks every open lead a round of settled tool calls tested as followed.
 * Returns the leads that flipped, so the caller can say so in the hunt log.
 */
export async function markTestedLeads(userId, chatId, calls) {
  const open = await openLeads(userId, chatId);
  if (!open.length || !(calls ?? []).length) return [];
  const flipped = [];
  await leadsStore(userId, chatId).update((items) => {
    for (const item of items) {
      if (item.status !== 'open') continue;
      if ((calls ?? []).some((c) => leadTestedBy(item, c))) {
        item.status = 'followed';
        item.followedAt = new Date().toISOString();
        flipped.push({ ...item });
      }
    }
    return flipped;
  });
  return flipped;
}

// ---------------------------------------------------------------------------
// Prompt blocks
// ---------------------------------------------------------------------------

export const LEADS_BLOCK_MAX_CHARS = 1600;

/**
 * What the agent is told every phase: its open leads (with ids, so it can
 * drop one with a reason) and its open hypotheses from this hunt. '' when
 * there is nothing open.
 */
export function leadsBlock(leads, hypotheses, { maxChars = LEADS_BLOCK_MAX_CHARS, priorityContext = null } = {}) {
  const open = sortOpenLeads(leads ?? [], priorityContext);
  const hyps = (hypotheses ?? []).filter((h) => h?.hypothesis);
  if (!open.length && !hyps.length) return '';
  const short = (s) => (s.length > 140 ? `${s.slice(0, 137)}…` : s);
  // Cycle 24: priority-budgeted — header + top leads (blockers) survive,
  // tail leads drop with a visible count + retrieval by id.
  const lines = [{
    text: 'Your open leads for this hunt — follow each one up, or drop it with a reason (drop_lead). Never leave a lead open when you end a hunt:',
    required: true, priority: 100, key: 'leads-head',
  }];
  open.forEach((l, i) => lines.push({
    text: `- [${l.id}] (${l.kind}) ${short(l.target)} — ${short(l.detail)}${l.source ? ` (found by ${l.source})` : ''}`,
    required: i < 3, priority: 95 - Math.min(i, 40), key: `lead:${l.id}`,
  }));
  if (hyps.length) {
    lines.push({ text: 'Your open hypotheses for this hunt:', priority: 70, key: 'hyps-head' });
    hyps.forEach((h, i) => lines.push({
      text: `- ${short(h.hypothesis)}${h.target ? ` (on ${short(h.target)})` : ''}`,
      priority: 69 - Math.min(i, 30), key: `hyp:${i}`,
    }));
  }
  return budgetedLines(lines, {
    maxChars, label: 'leads block',
    retrievalHint: 'full lead list by id via list_leads',
  }).text;
}
