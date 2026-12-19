/*
  Pure view builder for Admin -> Overview (GET /admin/stats).
  The payload can be partial or from an older build, so junk must never
  crash the tab or print NaN: a headline count that is not a real
  non-negative integer reads unknown (null -> "—"), never a fabricated
  zero. Chart rows only count with a real calendar date/month; junk
  rows drop out instead of labelling the axis with garbage, a duplicate
  date keeps its first row (one day, one point), and series are capped
  at the backend spans (90 days, 12 months) and sorted oldest first.
*/

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const list = (v) => (Array.isArray(v) ? v : []);

// Backend spans: adminStats daily is 7/30/90 days, monthly is 12 months.
const MAX_DAYS = 90;
const MAX_MONTHS = 12;
// No real count approaches this; the cap keeps a junk huge number from
// blowing up the stat card / chart axis. Valid counts pass exact.
const MAX_COUNT = 1_000_000_000;

function countOrNull(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? Math.min(value, MAX_COUNT)
    : null;
}

// Chart points keep series continuity: junk reads 0, as in usageRows.
function countOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(Math.floor(value), MAX_COUNT)
    : 0;
}

function counts(value, keys) {
  const group = obj(value) ?? {};
  return Object.fromEntries(keys.map((key) => [key, countOrNull(group[key])]));
}

function dayOrNull(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) return null;
  return value;
}

function monthOrNull(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}-01T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 7) !== value) return null;
  return value;
}

// One row per real date/month, oldest first, most recent `max` kept.
function series(value, keyName, keyOf, countNames, max) {
  const seen = new Set();
  const rows = [];
  for (const entry of list(value)) {
    const row = obj(entry);
    const key = row ? keyOf(row[keyName]) : null;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const out = { [keyName]: key };
    for (const name of countNames) out[name] = countOrZero(row[name]);
    rows.push(out);
  }
  rows.sort((a, b) => (a[keyName] < b[keyName] ? -1 : 1));
  return rows.slice(-max);
}

export function adminOverview(data) {
  const raw = obj(data);
  if (!raw) return null;
  return {
    totals: counts(raw.totals, ['users', 'guests', 'google', 'emailOnly']),
    newUsers: counts(raw.newUsers, ['today', 'week', 'month']),
    active: counts(raw.active, ['last24h', 'last7d', 'last30d']),
    daily: series(raw.daily, 'date', dayOrNull, ['signups', 'logins'], MAX_DAYS),
    monthly: series(raw.monthly, 'month', monthOrNull, ['signups', 'guests'], MAX_MONTHS),
    inboxOpen: countOrNull(raw.inboxOpen),
  };
}
