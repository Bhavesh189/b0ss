/*
  Pure row builders for the Goals page. The payload can be partial or
  from an older build: a null row, an object where a title belongs, or
  a junk status must render as an empty/coerced row, never crash the
  page or reach React as a child. Status is whitelisted to the chip
  classes that exist (legacy names map to 'open', like the backend);
  progress is always a real 0-100 integer for the bar and its
  aria-valuenow; the goal id and chatId must be safe route segments
  before they become a pause/delete route or a link (same rule the
  backend idParam enforces), so only a safe id keeps its actions and
  a duplicate id is one goal, one card; a date only counts when it is
  a real ISO timestamp, so junk runAt cannot shadow the due date with
  a blank "Runs". Text caps match the backend create/update limits,
  so a valid reason/outcome is never silently truncated.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const list = (v) => (Array.isArray(v) ? v : []);
const text = (v, max = 200) => capText(
  typeof v === 'string' ? v : (typeof v === 'number' && Number.isFinite(v) ? String(v) : ''), max);

const STATUSES = ['open', 'in_progress', 'paused', 'done'];
// Null-prototype: a junk status like 'constructor' must not resolve
// through Object.prototype into the row.
const LEGACY_STATUS = Object.assign(Object.create(null), { 'on-track': 'open', 'needs-attention': 'open' });
const CREATOR_KINDS = ['user', 'subagent', 'agent'];
const MAX_GOALS = 200;
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,80}$/;
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}/;

const safeId = (v) => (typeof v === 'string' && SAFE_SEGMENT.test(v) ? v : '');

function progress(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, Math.round(n)));
}

function dateOrNull(value) {
  if (typeof value !== 'string' || !ISO_PREFIX.test(value)) return null;
  return Number.isNaN(new Date(value).getTime()) ? null : capText(value, 40);
}

export function goalRow(value, index = 0) {
  const goal = obj(value);
  const creator = obj(goal.createdBy);
  const creatorKind = CREATOR_KINDS.includes(creator.kind) ? creator.kind : 'user';
  const id = safeId(goal.id);
  const chatId = safeId(goal.chatId);
  return {
    // Unique even when ids go missing, so React never reuses another
    // goal's card (and its busy state).
    key: id ? `${id}#${index}` : `row-${index}`,
    id,
    // Pause/resume/delete only for a row whose id can reach the route.
    canAct: Boolean(id),
    title: text(goal.title, 200),
    target: text(goal.target, 300),
    reason: text(goal.reason, 1000),
    nextStep: text(goal.nextStep, 500),
    outcome: text(goal.outcome, 2000),
    status: STATUSES.includes(goal.status) ? goal.status : (LEGACY_STATUS[goal.status] ?? 'open'),
    progress: progress(goal.progress),
    creatorKind,
    // Backend fallback: a sub-agent with no usable label still reads
    // as a sub-agent, never a dangling "by ".
    creatorLabel: text(creator.label, 80) || (creatorKind === 'subagent' ? 'Sub-agent' : ''),
    chatId,
    runAt: dateOrNull(goal.runAt),
    dueDate: dateOrNull(goal.dueDate),
    lastRunAt: dateOrNull(goal.lastRunAt),
  };
}

export function goalRows(data) {
  const seen = new Set();
  const rows = [];
  for (const [index, value] of list(data).slice(0, MAX_GOALS).entries()) {
    const row = goalRow(value, index);
    // A duplicate id would render two cards pausing/deleting one goal.
    if (row.id && seen.has(row.id)) continue;
    if (row.id) seen.add(row.id);
    rows.push(row);
  }
  return rows;
}

/*
  Fold pause/resume/create/delete results back into the loaded payload.
  Works on the raw API shape (the page keeps it in useAsync state) but
  never trusts it: a junk current list yields a renderable one, and a
  next goal without a safe id changes nothing. Duplicates of the acted
  id fold into the one row, and the list stays capped.
*/
export function replaceGoal(current, next) {
  const items = list(current);
  const item = obj(next);
  const id = safeId(item.id);
  if (!id) return items;
  let placed = false;
  const out = [];
  for (const g of items) {
    if (obj(g).id === id) {
      if (!placed) { out.push(item); placed = true; }
    } else {
      out.push(g);
    }
  }
  return out;
}

export function removeGoal(current, goalId) {
  const items = list(current);
  if (!safeId(goalId)) return items;
  return items.filter((g) => obj(g).id !== goalId);
}

export function prependGoal(current, goal) {
  const items = list(current);
  const item = obj(goal);
  const id = safeId(item.id);
  if (!id) return items;
  return [item, ...items.filter((g) => obj(g).id !== id)].slice(0, MAX_GOALS);
}
