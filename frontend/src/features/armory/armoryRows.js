/*
  Pure row builders for the Armory (platforms, programs, reports, scope).
  The payload can be partial or from an older build: a null platform /
  program / report / scope row, an object where a name belongs, or
  non-array credentialFields/scopes must render as an empty/coerced
  row, never crash the page or reach React as a child. Status, program
  and report state and severity are whitelisted to the CSS classes and
  i18n keys that exist; a date only counts when it is a real ISO
  timestamp; token/program URLs only survive as safe https links.
  Ids are made unique (a missing, duplicate or unsafe id gets a
  synthetic one) so React keys never reuse another row — but only a
  real, first-seen, safe-segment id is usable, so connect / test /
  unlink / login / scope actions stay disabled for junk rows and junk
  never reaches the API as a path segment.
*/

import { capText } from '../../utils/format.js';
import { safeUrl } from '../../utils/url.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const list = (v) => (Array.isArray(v) ? v : []);
const text = (v, max = 200) => capText(
  typeof v === 'string' ? v : (typeof v === 'number' && Number.isFinite(v) ? String(v) : ''), max);

const PLATFORM_STATUSES = ['connected', 'disconnected', 'syncing', 'error'];
const PROGRAM_STATES = ['public', 'private', 'open', 'paused', 'closed'];
const REPORT_STATES = ['new', 'triaged', 'needs-more-info', 'resolved', 'duplicate', 'informative', 'not-applicable', 'spam'];
const SEVERITY_LEVELS = ['none', 'info', 'low', 'medium', 'high', 'critical'];
// Runaway-payload brakes, not page sizes: programs/reports accumulate
// as the user loads more pages.
const MAX_PLATFORMS = 50;
const MAX_PROGRAMS = 2000;
const MAX_REPORTS = 2000;
const MAX_SCOPES = 1000;
const MAX_FIELDS = 8;
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,80}$/;
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}/;

function dateOrNull(value) {
  if (typeof value !== 'string' || !ISO_PREFIX.test(value)) return null;
  return Number.isNaN(new Date(value).getTime()) ? null : capText(value, 40);
}

function countOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

// The chip always renders, so junk severity reads as none (the
// backend's own floor) instead of a made-up class and i18n key.
export function severityLevel(value) {
  return SEVERITY_LEVELS.includes(value) ? value : 'none';
}

// Only a real string id that is safe as one API path segment counts;
// a numeric/object/path-like id is junk, never an address to call.
function usableId(value) {
  return typeof value === 'string' && SAFE_SEGMENT.test(value) ? value : '';
}

// Real first-seen id stays; missing/duplicate/unsafe ids get a
// synthetic one that cannot collide with — or shadow — any real id
// in the list, so `reserved` carries every usable raw id up front.
function uniqueId(rawId, index, seen, reserved = new Set()) {
  if (rawId && !seen.has(rawId)) {
    seen.add(rawId);
    return { id: rawId, idUsable: true };
  }
  let id = `row-${index}`;
  while (seen.has(id) || reserved.has(id)) id = `${id}-x`;
  seen.add(id);
  return { id, idUsable: false };
}

function reservedIds(rows, max) {
  const reserved = new Set();
  for (const value of list(rows).slice(0, max)) {
    const id = usableId(obj(value).id);
    if (id) reserved.add(id);
  }
  return reserved;
}

function linkOrNull(value) {
  return typeof value === 'string' && value.length <= 2048 ? safeUrl(value) : null;
}

/*
  Credential fields drive the connect form and the keys of the
  credentials object sent to the API: a junk/duplicate key must never
  become a field (or a "[object Object]" credential), and label/hint/
  placeholder are display text only.
*/
export function credentialFieldRows(data) {
  const seen = new Set();
  const rows = [];
  for (const value of list(data)) {
    if (rows.length >= MAX_FIELDS) break;
    const field = obj(value);
    // __proto__/constructor/prototype pass the shape test but read
    // inherited values out of the form state object, which would make
    // an untouched form read as complete.
    const key = typeof field.key === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(field.key)
      && !['__proto__', 'constructor', 'prototype'].includes(field.key) ? field.key : '';
    if (!key || seen.has(key)) continue;
    seen.add(key);
    rows.push({
      key,
      label: text(field.label, 120) || key,
      type: field.type === 'secret' ? 'secret' : 'text',
      hint: text(field.hint, 300) || null,
      placeholder: text(field.placeholder, 120) || null,
    });
  }
  return rows;
}

export function platformRow(value, index = 0, seen = new Set(), reserved = new Set()) {
  const platform = obj(value);
  const { id, idUsable } = uniqueId(usableId(platform.id), index, seen, reserved);
  const account = obj(platform.account);
  const handle = text(account.handle, 120);
  const counts = platform.counts && typeof platform.counts === 'object' && !Array.isArray(platform.counts)
    ? { programs: countOrZero(platform.counts.programs), reports: countOrZero(platform.counts.reports) }
    : null;
  const lastErrorMessage = text(obj(platform.lastError).message, 500)
    || (typeof platform.lastError === 'string' ? text(platform.lastError, 500) : '');
  const login = obj(platform.login);
  return {
    key: id,
    id,
    idUsable,
    name: text(platform.name, 120) || (idUsable ? id : ''),
    description: text(platform.description, 500),
    // Anything that is not explicitly available reads as coming soon,
    // so junk never offers a connect action.
    availability: platform.availability === 'available' ? 'available' : 'coming_soon',
    status: PLATFORM_STATUSES.includes(platform.status) ? platform.status : 'disconnected',
    tokenUrl: linkOrNull(platform.tokenUrl),
    credentialFields: credentialFieldRows(platform.credentialFields),
    account: handle ? { handle } : null,
    maskedKey: text(platform.maskedKey, 120) || null,
    connectedAt: dateOrNull(platform.connectedAt),
    lastSyncedAt: dateOrNull(platform.lastSyncedAt),
    lastError: lastErrorMessage ? { message: lastErrorMessage } : null,
    counts,
    login: login.supported === true
      ? {
        supported: true,
        saved: login.saved === true,
        username: text(login.username, 120) || null,
        agentLogin: login.agentLogin === 'available' || login.agentLogin === 'coming_soon' ? login.agentLogin : null,
      }
      : null,
  };
}

export function platformRows(data) {
  const seen = new Set();
  const reserved = reservedIds(data, MAX_PLATFORMS);
  return list(data).slice(0, MAX_PLATFORMS).map((platform, i) => platformRow(platform, i, seen, reserved));
}

// Platforms with synced data to browse: available, linked, and with a
// real id that is safe to send back as the list filter.
export function linkedPlatforms(data) {
  return platformRows(data).filter(
    (platform) => platform.idUsable && platform.availability === 'available' && platform.status !== 'disconnected',
  );
}

/*
  Mutations fold back over the raw cached payload without trusting its
  shape: a non-array cache or a junk updated row must not throw inside
  setData and take the page down with it. Render coerces either way.
*/
export function replacePlatform(current, updated) {
  if (!Array.isArray(current)) return current;
  const id = usableId(obj(updated).id);
  if (!id) return current;
  return current.map((item) => (obj(item).id === id ? updated : item));
}

export function markPlatformUnlinked(current, platformId) {
  if (!Array.isArray(current)) return current;
  const id = usableId(platformId);
  if (!id) return current;
  return current.map((item) => (obj(item).id === id
    ? { ...obj(item), status: 'disconnected', account: null, maskedKey: null, connectedAt: null, lastSyncedAt: null, counts: null }
    : item));
}

export function programRow(value, index = 0, seen = new Set(), reserved = new Set()) {
  const program = obj(value);
  const { id, idUsable } = uniqueId(usableId(program.id), index, seen, reserved);
  const range = obj(program.bountyRange);
  const scalar = (v) => (typeof v === 'number' || typeof v === 'string' ? v : null);
  const scopeCounts = obj(program.scopeCounts);
  return {
    key: id,
    id,
    idUsable,
    platform: text(program.platform, 80),
    handle: text(program.handle, 120),
    name: text(program.name, 300),
    url: linkOrNull(program.url),
    // Junk state reads as null so no label lies; the row hides it.
    state: PROGRAM_STATES.includes(program.state) ? program.state : null,
    offersBounties: program.offersBounties === true,
    // formatBounty already distrusts the amounts/currency; keep only
    // the scalar leaves so no object rides along in the row.
    bountyRange: program.bountyRange && typeof program.bountyRange === 'object' && !Array.isArray(program.bountyRange)
      ? { min: scalar(range.min), max: scalar(range.max), currency: text(range.currency, 10) }
      : null,
    scopeCounts: { inScope: countOrZero(scopeCounts.inScope), outOfScope: countOrZero(scopeCounts.outOfScope) },
    updatedAt: dateOrNull(program.updatedAt),
  };
}

export function programRows(data) {
  const seen = new Set();
  const reserved = reservedIds(data, MAX_PROGRAMS);
  return list(data).slice(0, MAX_PROGRAMS).map((program, i) => programRow(program, i, seen, reserved));
}

export function reportRow(value, index = 0, seen = new Set(), reserved = new Set()) {
  const report = obj(value);
  const { id, idUsable } = uniqueId(usableId(report.id), index, seen, reserved);
  return {
    key: id,
    id,
    idUsable,
    platform: text(report.platform, 80),
    programName: text(report.programName, 300),
    title: text(report.title, 500),
    state: REPORT_STATES.includes(report.state) ? report.state : null,
    severity: severityLevel(report.severity),
    updatedAt: dateOrNull(report.updatedAt),
  };
}

export function reportRows(data) {
  const seen = new Set();
  const reserved = reservedIds(data, MAX_REPORTS);
  return list(data).slice(0, MAX_REPORTS).map((report, i) => reportRow(report, i, seen, reserved));
}

export function scopeRows(data) {
  const seen = new Set();
  const reserved = reservedIds(data, MAX_SCOPES);
  return list(data).slice(0, MAX_SCOPES).map((value, i) => {
    const scope = obj(value);
    const { id } = uniqueId(usableId(scope.id), i, seen, reserved);
    return {
      key: id,
      id,
      identifier: text(scope.identifier, 500),
      assetType: text(scope.assetType, 40),
      // Only a real boolean counts: a junk truthy inScope must not
      // present an asset as in scope.
      inScope: scope.inScope === true,
      eligibleForBounty: scope.eligibleForBounty === true,
      maxSeverity: severityLevel(scope.maxSeverity),
      instruction: text(scope.instruction, 1000),
    };
  });
}

// A neutral monogram tile per platform. We don't ship third-party
// logos; swap in official assets here if you get the rights.
const MONOGRAMS = Object.assign(Object.create(null), {
  hackerone: 'h1', bugcrowd: 'bc', intigriti: 'in', yeswehack: 'yw',
  gmail: 'gm', whatsapp: 'wa', linkedin: 'li', instagram: 'ig', facebook: 'fb',
});

// PlatformLogo also renders raw { id, name } from cards/connectors, so
// it coerces here: a junk id never becomes a made-up modifier class
// and a missing/object name never reaches .slice().
export function logoView(platform) {
  const row = obj(platform);
  const id = typeof row.id === 'string' ? row.id : '';
  const name = text(row.name, 120);
  return {
    monogram: MONOGRAMS[id] ?? (name.slice(0, 2).toLowerCase() || '?'),
    classId: /^[a-z0-9-]{1,40}$/.test(id) ? id : null,
  };
}
