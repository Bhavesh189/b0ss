/*
  Pure row builders for Settings -> Security sessions (GET /me/sessions).
  This is the screen where the user kicks other devices out, so junk must
  never hide a session or fabricate "This device": a non-array list, a
  null row or an object device/location renders as an empty/coerced row,
  never crashes the panel or reaches React as a child. `current` counts
  only as the exact boolean true the backend sends (a string "true" used
  to label a stranger's session as this device and hide its Revoke
  button), and at most one row is current — the first — so a torn payload
  cannot mark every session unrevocable. A session id only counts in the
  exact shape the revoke route accepts (24 lowercase hex); a row without
  one stays listed with canRevoke off, so junk never reaches the API.
  Duplicate ids keep the first row, so one session never renders twice.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const list = (v) => (Array.isArray(v) ? v : []);

// Runaway-payload brake, not a page size: real sessions are a handful.
const MAX_SESSIONS = 200;
const MAX_DEVICE = 120;
const MAX_LOCATION = 120;
const SESSION_ID = /^[a-f0-9]{24}$/;
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}/;

function dateOrNull(value) {
  if (typeof value !== 'string' || !ISO_PREFIX.test(value)) return null;
  return Number.isNaN(new Date(value).getTime()) ? null : capText(value, 40);
}

function textOrNull(value, max) {
  if (typeof value !== 'string') return null;
  const text = capText(value.trim(), max);
  return text || null;
}

export function sessionRows(data) {
  const seen = new Set();
  const rows = [];
  let currentSeen = false;
  for (const raw of list(data)) {
    if (rows.length >= MAX_SESSIONS) break;
    const row = obj(raw);
    const id = typeof row.id === 'string' && SESSION_ID.test(row.id) ? row.id : null;
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    const current = row.current === true && !currentSeen;
    if (current) currentSeen = true;
    rows.push({
      id,
      // Backend default for a session with no device string.
      device: textOrNull(row.device, MAX_DEVICE) ?? 'Unknown device',
      location: textOrNull(row.location, MAX_LOCATION),
      lastActiveAt: dateOrNull(row.lastActiveAt),
      current,
      canRevoke: Boolean(id) && !current,
    });
  }
  return rows;
}

// Folds after a successful revoke: they run inside setData on whatever is
// cached, so they re-coerce first and never throw on a junk list.
export function withoutSession(data, id) {
  return sessionRows(data).filter((row) => row.id !== id);
}

export function onlyCurrentSession(data) {
  return sessionRows(data).filter((row) => row.current);
}
