/**
 * Human-like reasoning loop (gap 4).
 *
 * A human hunter does not just run tools: before each phase they form a
 * short hypothesis ("this endpoint takes an id → test IDOR"), follow the
 * leads that pan out, and write down why they dropped the ones that did
 * not. At phase boundaries they reflect: what was confirmed, what was
 * refuted, what is still open, and what to test next.
 *
 * This module is the persistence + prompt side of that loop. It adds NO
 * extra LLM calls: the hypothesis and reflect text fold into the existing
 * turn flow (system prompt / phase-boundary system message), and the
 * records persist in the agent-home target files (gap 3) and, when a hunt
 * is running, in the hunt log — never in Mongo.
 *
 * The agent is expected to write hypotheses in its own reply text and the
 * coordinator wires the calls into agent.js runTurn (see the snippets in
 * human-hunter-code-b.md); this module only stores, reads back, and
 * summarises them. reflectPhase is a pure function, so the reflect step
 * costs no tokens at all.
 */
import { errors } from '../lib/errors.js';
import { upsertTargetNote, readTargetNote, targetSlug } from './agentMemory.js';
import { appendHuntLog } from './huntLog.js';

export const HYPOTHESIS_STATUSES = ['open', 'confirmed', 'refuted', 'dropped'];
export const MAX_HYPOTHESIS_CHARS = 500;
export const MAX_REASON_CHARS = 300;
export const HYPOTHESIS_BLOCK_MAX_CHARS = 2000;

function clean(text, max) {
  return String(text ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function validateHypothesis({ target, phase, hypothesis, status, reason }) {
  const h = clean(hypothesis, MAX_HYPOTHESIS_CHARS);
  if (!h) throw errors.validation('A hypothesis is required', { field: 'hypothesis' });
  const p = clean(phase, 80);
  if (!p) throw errors.validation('A phase is required', { field: 'phase' });
  if (!HYPOTHESIS_STATUSES.includes(status)) throw errors.validation('Unknown hypothesis status', { field: 'status' });
  return { target, phase: p, hypothesis: h, status, reason: clean(reason, MAX_REASON_CHARS) };
}

/** One hypothesis line as stored in the target note (parseable by readHypotheses). */
function hypothesisLine({ phase, hypothesis, status, reason }) {
  return `- [${status}] (phase ${phase}) ${hypothesis}${reason ? ` — ${reason}` : ''}`;
}

/**
 * Records a hypothesis for a target (append-only; a later record of the
 * same text with a new status supersedes it on read-back). Persists to
 * targets/<slug>.md and, when chatId is given, to the hunt log.
 */
export async function recordHypothesis(userId, { target, phase, hypothesis, status = 'open', reason = null, chatId = null } = {}) {
  const rec = validateHypothesis({ target, phase, hypothesis, status, reason });
  await upsertTargetNote(userId, rec.target, hypothesisLine(rec));
  if (chatId) {
    await appendHuntLog(userId, chatId, { kind: 'hypothesis', phase: rec.phase, hypothesis: rec.hypothesis, status: rec.status, reason: rec.reason || null, target: targetSlug(rec.target) });
  }
  return { ...rec, date: new Date().toISOString().slice(0, 10) };
}

/**
 * Drops a lead. The reason is REQUIRED — a dropped lead with no reason is
 * how a hunter re-tests the same dead end next week. Throws validation
 * when the reason is missing or empty.
 */
export async function dropLead(userId, { target, phase, hypothesis, reason, chatId = null } = {}) {
  if (!clean(reason, MAX_REASON_CHARS)) throw errors.validation('A reason is required to drop a lead', { field: 'reason' });
  return recordHypothesis(userId, { target, phase, hypothesis, status: 'dropped', reason, chatId });
}

/** Appends a status change for an existing hypothesis (confirmed / refuted / open). */
export async function updateHypothesis(userId, { target, phase, hypothesis, status, reason = null, chatId = null } = {}) {
  if (status === 'dropped' && !clean(reason, MAX_REASON_CHARS)) {
    throw errors.validation('A reason is required to drop a lead', { field: 'reason' });
  }
  return recordHypothesis(userId, { target, phase, hypothesis, status, reason, chatId });
}

const HYPOTHESIS_LINE_RE = /^-\s*\[(open|confirmed|refuted|dropped)\](?:\s+\(phase\s+([^)]+)\))?\s+(.+?)(?:\s+—\s+(.*))?\s*$/;

/**
 * Reads back the hypotheses for a target from its note file. When the
 * same hypothesis text was recorded more than once, the LATEST status
 * wins (append-only log, newest last). Returns newest-first.
 */
export async function readHypotheses(userId, target) {
  const note = await readTargetNote(userId, target).catch(() => '');
  const byText = new Map();
  let order = 0;
  for (const line of note.split('\n')) {
    const m = line.match(HYPOTHESIS_LINE_RE);
    if (!m) continue;
    order += 1;
    byText.set(m[3].trim(), {
      phase: (m[2] ?? '').trim() || null,
      hypothesis: m[3].trim(),
      status: m[1],
      reason: (m[4] ?? '').trim() || null,
      order,
    });
  }
  return [...byText.values()].sort((a, b) => b.order - a.order);
}

/**
 * PURE reflect step: summarises one phase's hypotheses with no LLM call.
 * `hypotheses` is the readHypotheses() list (optionally pre-filtered to a
 * phase). Returns the summary object the coordinator hands to the agent
 * as a system message at the phase boundary.
 */
export function reflectPhase(phase, hypotheses = []) {
  const list = (hypotheses ?? []).filter((h) => h && typeof h.hypothesis === 'string');
  const count = (status) => list.filter((h) => h.status === status).length;
  const droppedReasons = list.filter((h) => h.status === 'dropped').map((h) => ({ hypothesis: h.hypothesis, reason: h.reason || 'no reason recorded' }));
  const stillOpen = list.filter((h) => h.status === 'open').map((h) => h.hypothesis);
  const confirmed = list.filter((h) => h.status === 'confirmed').map((h) => h.hypothesis);
  const summary = [
    `Phase ${phase}: ${list.length} hypotheses — ${count('confirmed')} confirmed, ${count('refuted')} refuted, ${count('dropped')} dropped, ${count('open')} still open.`,
    confirmed.length ? `Confirmed: ${confirmed.join('; ')}` : '',
    droppedReasons.length ? `Dropped (do not re-test without a new angle): ${droppedReasons.map((d) => `${d.hypothesis} (${d.reason})`).join('; ')}` : '',
    stillOpen.length ? `Still open — test next: ${stillOpen.join('; ')}` : 'Nothing still open.',
  ]
    .filter(Boolean)
    .join('\n');
  return {
    phase: String(phase),
    total: list.length,
    open: count('open'),
    confirmed: count('confirmed'),
    refuted: count('refuted'),
    dropped: count('dropped'),
    droppedReasons,
    stillOpen,
    confirmedList: confirmed,
    summary,
  };
}

/**
 * Prompt block for a turn/phase: the open hypotheses plus why leads were
 * dropped, so the agent does not re-test a dead end. Capped so it stays
 * cheap to include. Returns '' when there is nothing to say.
 */
export function hypothesisBlock(phase, hypotheses = [], { maxChars = HYPOTHESIS_BLOCK_MAX_CHARS } = {}) {
  const list = (hypotheses ?? []).filter((h) => h && typeof h.hypothesis === 'string');
  if (!list.length) return '';
  // One over-long hypothesis must not evict the dropped-lead reasons.
  const short = (h) => (h.length > 300 ? `${h.slice(0, 297)}…` : h);
  const lines = [`Your working hypotheses for phase ${phase}:`];
  for (const h of list.filter((x) => x.status === 'open')) lines.push(`- [open] ${short(h.hypothesis)}`);
  for (const h of list.filter((x) => x.status === 'confirmed')) lines.push(`- [confirmed] ${short(h.hypothesis)}`);
  const dropped = list.filter((x) => x.status === 'dropped');
  if (dropped.length) {
    lines.push('Leads you already dropped — do not re-test them without a new angle:');
    for (const h of dropped) lines.push(`- ${short(h.hypothesis)} (dropped: ${short(h.reason || 'no reason recorded')})`);
  }
  const block = lines.join('\n');
  return block.length <= maxChars ? block : `${block.slice(0, maxChars - 20).replace(/\n[^\n]*$/, '')}\n…(trimmed)`;
}

/**
 * Phase-boundary reflect instruction: pushed as a system message when a
 * non-stop hunt starts a new phase. Tells the agent to state, in its own
 * words, what was confirmed / refuted / dropped and what it will test
 * next — one short paragraph, no tool calls needed to produce it.
 */
export function reflectPrompt(phase) {
  // Stall fix (hunt 4, phase 6): the old wording invited a tool-free
  // reflection paragraph, and the model repeated it for a whole phase.
  // Reflection now happens THROUGH tool calls: record outcomes, then test.
  return (
    `Phase ${String(phase)} boundary — do NOT reply with a reflection paragraph. Your next message MUST contain at least one tool call. ` +
    `First record the last phase's outcomes with tools: which hypotheses were confirmed, which were refuted, and drop each dead lead with its reason (drop_lead) so you never re-test a dead end. ` +
    `Then, in the same turn, start testing the single most promising untested lead (get_playbook for its class, then http_fetch / differential_test / browser_open against it). ` +
    `A text-only reply here counts as a stall and burns a keep-hunting nudge.`
  );
}
