/*
  Pure row builders for the scheduled-hunts list. The payload can be
  partial or from an older build: a null row, an object where a title
  belongs, or non-array items must render as an empty/coerced row,
  never crash the page or reach React as a child. Status is
  whitelisted to the two states the backend returns; anything else
  reads as paused, so a junk row never claims a next run. A date only
  counts when it is a real ISO timestamp.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const list = (v) => (Array.isArray(v) ? v : []);
const text = (v, max = 200) => capText(
  typeof v === 'string' ? v : (typeof v === 'number' && Number.isFinite(v) ? String(v) : ''), max);

const STATUSES = ['active', 'paused'];
const MAX_SCHEDULES = 200;
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}/;

function dateOrNull(value) {
  if (typeof value !== 'string' || !ISO_PREFIX.test(value)) return null;
  return Number.isNaN(new Date(value).getTime()) ? null : capText(value, 40);
}

export function scheduleRow(value, index = 0) {
  const schedule = obj(value);
  const id = text(schedule.id, 80);
  return {
    // Unique even when ids duplicate or go missing, so React never
    // reuses another schedule's row (and its busy state).
    key: id ? `${id}#${index}` : `row-${index}`,
    id,
    title: text(schedule.title, 300),
    // A junk/empty cadence label falls back to the raw cron, like the
    // backend's null cadenceLabel always did.
    cadence: text(schedule.cadenceLabel, 120) || text(schedule.cron, 120),
    status: STATUSES.includes(schedule.status) ? schedule.status : 'paused',
    nextRunAt: dateOrNull(schedule.nextRunAt),
  };
}

export function scheduleRows(data) {
  return list(data).slice(0, MAX_SCHEDULES).map((schedule, i) => scheduleRow(schedule, i));
}

/*
  Fold pause/resume/delete results back into the loaded payload.
  Works on the raw API shape (the page keeps it in useAsync state) but
  never trusts it: a junk current list yields a renderable one, and a
  next schedule without a usable id changes nothing.
*/
export function replaceSchedule(current, next) {
  const items = list(current);
  const item = obj(next);
  if (!text(item.id, 80)) return items;
  return items.map((s) => (obj(s).id === item.id ? item : s));
}

export function removeSchedule(current, scheduleId) {
  return list(current).filter((s) => obj(s).id !== scheduleId);
}
