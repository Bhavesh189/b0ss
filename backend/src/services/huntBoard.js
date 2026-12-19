/**
 * Per-hunt leads / hypotheses board (hunter-team round).
 *
 * Specialists (and the parent agent) post leads — "what if I change
 * this?" hypotheses about a target — onto one board per hunt. The parent
 * ranks them, assigns or escalates the promising ones, drops the dead
 * ends (with a reason, so they are never re-tested blind), and chains
 * two or more leads into a War Room chain when they combine into a
 * bigger impact.
 *
 * Storage: one JSON file per hunt, data/users/<userId>/hunts/<chatId>/board.json
 * (see userData().huntBoard). No playbook import here on purpose: an
 * unknown playbookId is recorded as-is, so this module stays
 * dependency-light for the coordinator wiring it into tools.js/agent.js.
 */
import { errors } from '../lib/errors.js';
import { id } from '../lib/crypto.js';
import { userData } from '../storage/userData.js';
import { appendHuntLog } from './huntLog.js';
import { addNode, proposeChain } from './warroom.js';

export const LEAD_STATUSES = ['open', 'assigned', 'escalated', 'chained', 'confirmed', 'refuted', 'dropped'];
export const SEVERITY_GUESSES = ['critical', 'high', 'medium', 'low', 'info'];

const MAX_TITLE_CHARS = 120;
const MAX_HYPOTHESIS_CHARS = 500;
const MAX_TARGET_CHARS = 200;
const MAX_EVIDENCE_CHARS = 500;
const MAX_REASON_CHARS = 300;

const clean = (v, max) =>
  String(v ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

const board = (userId, chatId) => userData(userId).huntBoard(chatId);

/**
 * Posts a lead to a hunt's board (status 'open'). Title and hypothesis
 * are required; severityGuess defaults to 'info'. An unknown playbookId
 * is allowed and recorded as-is. A hunt-log failure never fails the post.
 */
export async function postLead(
  userId,
  { chatId, specialist = '', family = '', playbookId = '', title, hypothesis, target = '', evidence = '', severityGuess } = {},
) {
  const t = clean(title, MAX_TITLE_CHARS);
  if (!t) throw errors.validation('A lead title is required', { field: 'title' });
  const h = clean(hypothesis, MAX_HYPOTHESIS_CHARS);
  if (!h) throw errors.validation('A hypothesis is required', { field: 'hypothesis' });
  const sev = severityGuess ?? 'info';
  if (!SEVERITY_GUESSES.includes(sev)) throw errors.validation('Unknown severity guess', { field: 'severityGuess' });
  const now = new Date().toISOString();
  const lead = {
    id: id('lead'),
    chatId,
    specialist: clean(specialist, 80),
    family: clean(family, 80),
    playbookId: clean(playbookId, 80),
    title: t,
    hypothesis: h,
    target: clean(target, MAX_TARGET_CHARS),
    evidence: clean(evidence, MAX_EVIDENCE_CHARS),
    severityGuess: sev,
    status: 'open',
    chainId: null,
    assignee: null,
    reason: null,
    createdAt: now,
    updatedAt: now,
  };
  await board(userId, chatId).insert(lead);
  await appendHuntLog(userId, chatId, { kind: 'lead', leadId: lead.id, title: lead.title, specialist: lead.specialist, playbookId: lead.playbookId }).catch(() => {});
  return lead;
}

/** All leads for a hunt, newest last; optional status filter. Returns [] when none. */
export async function listLeads(userId, chatId, { status } = {}) {
  const leads = await board(userId, chatId).all();
  return status ? leads.filter((l) => l.status === status) : leads;
}

/** One lead, or null when it does not exist. */
export async function getLead(userId, chatId, leadId) {
  return (await board(userId, chatId).get(leadId)) ?? null;
}

/**
 * Changes a lead's status (escalation = 'escalated'; assignment =
 * 'assigned' + assignee). Dropping without a non-empty reason throws
 * validation. Only the fields given are patched.
 */
export async function updateLead(userId, { chatId, leadId, status, reason, assignee } = {}) {
  if (!LEAD_STATUSES.includes(status)) throw errors.validation('Unknown lead status', { field: 'status' });
  const r = reason === undefined || reason === null ? null : clean(reason, MAX_REASON_CHARS);
  if (status === 'dropped' && !r) throw errors.validation('A reason is required to drop a lead', { field: 'reason' });
  const existing = await board(userId, chatId).get(leadId);
  if (!existing) throw errors.notFound('Lead');
  const changes = { status, updatedAt: new Date().toISOString() };
  if (assignee !== undefined) changes.assignee = assignee === null ? null : clean(assignee, 80);
  if (reason !== undefined) changes.reason = r;
  return board(userId, chatId).patch(leadId, changes);
}

// ---- ranking (pure, no I/O) ------------------------------------------------

const SEV_SCORE = Object.assign(Object.create(null), { critical: 40, high: 30, medium: 20, low: 10, info: 0 });
const STATUS_BONUS = Object.assign(Object.create(null), { open: 5, assigned: 5, escalated: 10, chained: 0, confirmed: 0, refuted: -100, dropped: -100 });
const CHANGE_WORDS = ['change', 'inject', 'replace', 'remove', 'bypass', 'replay', 'swap'];

/**
 * Scores each lead — severityGuess + status bonus + 10 when evidence is
 * present + 5 when the hypothesis names a concrete change — and returns
 * a NEW array sorted by score desc, each item with an added `score`
 * field. Ties keep newest-first order.
 */
export function rankLeads(leads) {
  const scored = (leads ?? []).map((lead, index) => {
    const hyp = String(lead?.hypothesis ?? '').toLowerCase();
    const score =
      (SEV_SCORE[lead?.severityGuess] ?? 0) +
      (STATUS_BONUS[lead?.status] ?? 0) +
      (String(lead?.evidence ?? '').trim() ? 10 : 0) +
      (CHANGE_WORDS.some((w) => hyp.includes(w)) ? 5 : 0);
    return { lead, score, index };
  });
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const at = a.lead?.createdAt ?? '';
    const bt = b.lead?.createdAt ?? '';
    if (at !== bt) return at < bt ? 1 : -1; // newest first on ties
    return b.index - a.index;
  });
  return scored.map(({ lead, score }) => ({ ...lead, score }));
}

// ---- chaining ----------------------------------------------------------------

/**
 * Chains two or more leads into a War Room chain: one finding node per
 * lead (label = lead title, severity = the lead's severity guess,
 * evidence = evidence + hypothesis), then proposeChain over those nodes
 * in lead order. Every lead is marked 'chained' with the chain id.
 * Throws validation for < 2 leads or a dropped/refuted lead, notFound
 * for a missing lead.
 */
export async function chainLeads(userId, { chatId, leadIds, title, impact = '', rationale = '', severity } = {}) {
  if (!Array.isArray(leadIds) || leadIds.length < 2) throw errors.validation('A chain needs at least two leads', { field: 'leadIds' });
  const leads = [];
  for (const leadId of leadIds) {
    const lead = await getLead(userId, chatId, leadId);
    if (!lead) throw errors.notFound('Lead');
    leads.push(lead);
  }
  if (leads.some((l) => l.status === 'dropped' || l.status === 'refuted')) {
    throw errors.validation('Dropped or refuted leads cannot be chained', { field: 'leadIds' });
  }
  const nodes = [];
  for (const lead of leads) {
    // addNode returns { node, created }; tolerate a bare node too.
    const res = await addNode(
      userId,
      {
        type: 'finding',
        label: lead.title,
        target: lead.target,
        severity: SEVERITY_GUESSES.includes(lead.severityGuess) ? lead.severityGuess : 'info',
        status: 'suspected',
        evidence: [lead.evidence, lead.hypothesis].filter(Boolean).join(' — '),
      },
      { chatId, createdBy: 'hunt-team' },
    );
    nodes.push(res?.node ?? res);
  }
  const chain = await proposeChain(
    userId,
    { title, steps: nodes.map((n) => n.id), impact, rationale, severity },
    { chatId, createdBy: 'hunt-team' },
  );
  const now = new Date().toISOString();
  const updated = [];
  for (const lead of leads) {
    updated.push(await board(userId, chatId).patch(lead.id, { status: 'chained', chainId: chain.id, updatedAt: now }));
  }
  await appendHuntLog(userId, chatId, { kind: 'lead-chain', chainId: chain.id, leadIds: [...leadIds], title: chain.title }).catch(() => {});
  return { chain, nodes, leads: updated };
}
