/*
  Pure row builders for the Goals page. The payload can be partial or
  from an older build: a null row, an object where a title belongs, or
  a junk status must render as an empty/coerced row, never crash the
  page or reach React as a child. Status is whitelisted to the chip
  classes that exist (legacy names map to 'open', like the backend);
  progress is always a real 0-100 integer for the bar and its
  aria-valuenow; chatId must be a safe route segment before it becomes
  a link; a date only counts when it is a real ISO timestamp, so junk
  runAt cannot shadow the due date with a blank "Runs".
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
  const id = text(goal.id, 80);
  const chatId = text(goal.chatId, 80);
  return {
    // Unique even when ids duplicate or go missing, so React never
    // reuses another goal's card (and its busy state).
    key: id ? `${id}#${index}` : `row-${index}`,
    id,
    title: text(goal.title, 300),
    target: text(goal.target, 300),
    reason: text(goal.reason, 500),
    nextStep: text(goal.nextStep, 500),
    outcome: text(goal.outcome, 500),
    status: STATUSES.includes(goal.status) ? goal.status : (LEGACY_STATUS[goal.status] ?? 'open'),
    progress: progress(goal.progress),
    creatorKind: CREATOR_KINDS.includes(creator.kind) ? creator.kind : 'user',
    creatorLabel: text(creator.label, 80),
    chatId: SAFE_SEGMENT.test(chatId) ? chatId : '',
    runAt: dateOrNull(goal.runAt),
    dueDate: dateOrNull(goal.dueDate),
    lastRunAt: dateOrNull(goal.lastRunAt),
  };
}

export function goalRows(data) {
  return list(data).slice(0, MAX_GOALS).map((goal, i) => goalRow(goal, i));
}

/*
  Fold pause/resume/create/delete results back into the loaded payload.
  Works on the raw API shape (the page keeps it in useAsync state) but
  never trusts it: a junk current list yields a renderable one, and a
  next goal without a usable id changes nothing.
*/
export function replaceGoal(current, next) {
  const items = list(current);
  const item = obj(next);
  if (!text(item.id, 80)) return items;
  return items.map((g) => (obj(g).id === item.id ? item : g));
}

export function removeGoal(current, goalId) {
  return list(current).filter((g) => obj(g).id !== goalId);
}

export function prependGoal(current, goal) {
  return [obj(goal), ...list(current)];
}
