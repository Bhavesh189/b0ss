/*
  Pure page builder for Admin -> Feed (GET /admin/feed).
  The payload can be partial or from an older build, so junk must never
  crash the tab, reach React as a child, or reach the hide/show route as
  a path segment. Only a first-seen safe-segment id keeps its toggle; a
  duplicate id is one finding, one row. The verification label comes
  from a closed set: junk verifiedVia shows no label instead of
  fabricating a Bugcrowd verification. Only real booleans count for
  opt-out/admin-hidden, matching the public Feed rows.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const list = (v) => (Array.isArray(v) ? v : []);

// Backend admin list limit (showcase.adminListFeed).
const MAX_ITEMS = 300;
// Backend ids are ObjectId hex; same safe-segment rule as the other
// admin row modules so a path-like id can never reach a route.
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const PRIORITIES = ['P1', 'P2', 'P3', 'P4', 'P5'];

const VERIFIED_LABEL = Object.assign(Object.create(null), {
  hackerone_api: 'verified via HackerOne API',
  bugcrowd_public_page: 'verified via Bugcrowd public page',
});

const safeId = (v) => (typeof v === 'string' && SAFE_ID.test(v) ? v : '');
const text = (v, max) => capText(typeof v === 'string' ? v.trim() : '', max);

function realDate(v) {
  if (typeof v !== 'string' || v.length > 40) return null;
  return Number.isNaN(new Date(v).getTime()) ? null : v;
}

function feedRow(value, index, seen) {
  const item = obj(value);
  if (!item) return null;
  const id = safeId(item.id);
  // A duplicate id would render two rows toggling one finding.
  if (id && seen.has(id)) return null;
  if (id) seen.add(id);
  return {
    key: id ? `${id}#${index}` : `row-${index}`,
    id,
    title: text(item.title, 300),
    priority: PRIORITIES.includes(item.priority) ? item.priority : '',
    program: text(item.program, 120) || text(item.platformName, 60),
    disclosedAt: realDate(item.disclosedAt),
    verifiedLabel: VERIFIED_LABEL[item.verifiedVia] ?? '',
    optedOut: item.optedOut === true,
    hiddenByAdmin: item.hiddenByAdmin === true,
    canToggle: Boolean(id),
  };
}

export function adminFeedPage(data) {
  const page = obj(data) ?? {};
  const seen = new Set();
  const items = [];
  for (const [index, value] of list(page.items).slice(0, MAX_ITEMS).entries()) {
    const row = feedRow(value, index, seen);
    if (row) items.push(row);
  }
  return { items };
}
