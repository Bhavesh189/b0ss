/*
  Pure row builders for the Feed page (disclosed bugs credited to B0SS).
  The payload can be partial or from an older build: a null row, an
  object where a title belongs, or a junk severity must render as an
  empty/coerced row, never crash the Feed or reach React as a child.
  Severity is whitelisted to the chip classes that exist; anything else
  is 'none'. Only real booleans count for opt-out/admin-hidden, so a
  junk truthy value can never hide or expose a report by accident.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const list = (v) => (Array.isArray(v) ? v : []);
const num = (v) => {
  if (typeof v !== 'number' && typeof v !== 'string') return 0;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};
const text = (v, max = 200) => capText(
  typeof v === 'string' ? v : (typeof v === 'number' && Number.isFinite(v) ? String(v) : ''), max);

const SEVERITIES = ['critical', 'high', 'medium', 'low'];
const MAX_ITEMS = 100;
const MAX_STEPS = 50;

function timelineRows(value) {
  return list(value)
    .slice(0, MAX_STEPS)
    .map((step) => {
      const s = obj(step);
      return { label: text(s.label, 120), at: text(s.at, 40) };
    })
    .filter((s) => s.label)
    .map((s, i) => ({ key: `step-${i}`, ...s }));
}

export function feedRow(value, index = 0) {
  const item = obj(value);
  const id = text(item.id, 80);
  const platformName = text(item.platformName, 60);
  return {
    // Unique even when ids duplicate or go missing, so React never
    // reuses another report's row (and its expanded timeline).
    key: id ? `${id}#${index}` : `row-${index}`,
    id,
    title: text(item.title, 300),
    priority: text(item.priority, 8),
    program: text(item.program, 120) || platformName,
    platformName,
    severity: SEVERITIES.includes(item.severity) ? item.severity : 'none',
    disclosedAt: text(item.disclosedAt, 40),
    publicUrl: text(item.publicUrl, 2048),
    timeline: timelineRows(item.timeline),
    mine: item.mine === true,
    optedOut: item.optedOut === true,
    hiddenByAdmin: item.hiddenByAdmin === true,
  };
}

const rows = (value) => list(value).slice(0, MAX_ITEMS).map((item, i) => feedRow(item, i));

export function feedView(data) {
  const view = obj(data);
  return {
    items: rows(view.items),
    mine: rows(view.mine),
    awaitingDisclosure: num(view.awaitingDisclosure),
  };
}

/*
  Fold an opt-out toggle result back into the loaded payload. Works on
  the raw API shape (the page keeps it in useAsync state) but never
  trusts it: junk current/next yields renderable lists, an opted-out or
  admin-hidden report leaves the public list, and opting back in only
  re-adds it when it is not already there and not admin-hidden.
*/
export function mergeFeedItem(current, next) {
  const cur = obj(current);
  const item = obj(next);
  const id = text(item.id, 80);
  const items = list(cur.items);
  const mine = list(cur.mine).map((m) => (obj(m).id === item.id && id ? { ...obj(m), ...item } : m));
  let nextItems = items;
  if (id && item.optedOut === true) {
    nextItems = items.filter((i) => obj(i).id !== item.id);
  } else if (id && item.hiddenByAdmin !== true && !items.some((i) => obj(i).id === item.id)) {
    nextItems = [{ ...item, mine: true }, ...items];
  }
  return { ...cur, items: nextItems, mine };
}
