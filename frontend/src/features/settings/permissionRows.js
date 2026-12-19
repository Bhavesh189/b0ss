/*
  Pure row builders for Settings -> Permissions (GET /permissions). The
  payload can be partial or from an older build, and this screen is the
  one place the user checks what B0SS may do on its own — so junk must
  never read as permission. A toggle only counts when it is a real
  boolean; anything else ("false", 1, {}) falls back to that toggle's
  safe default instead of Boolean() truthiness showing auto-run or
  active scanning as ON. Grants coerce like every other settings list:
  a non-array list, a null row or an object label renders as an
  empty/coerced row, never crashes the panel or reaches React as a
  child. A grant id only counts in the exact shape the revoke route
  accepts (24 lowercase hex); a row without one stays listed with its
  revoke action off, so junk never reaches the API.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const list = (v) => (Array.isArray(v) ? v : []);

// Runaway-payload brake, not a page size: real grants are a handful.
const MAX_GRANTS = 200;
const MAX_LABEL = 200;
const GRANT_ID = /^[a-f0-9]{24}$/;
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}/;

function dateOrNull(value) {
  if (typeof value !== 'string' || !ISO_PREFIX.test(value)) return null;
  return Number.isNaN(new Date(value).getTime()) ? null : capText(value, 40);
}

/*
  One { id, checked } per known toggle definition, in definition order.
  Unknown ids in the payload are ignored; a missing or junk value reads
  as the definition's default, which matches the backend defaults.
*/
export function permissionToggles(data, definitions) {
  const toggles = obj(obj(data).toggles);
  return list(definitions)
    .filter((def) => typeof obj(def).id === 'string' && obj(def).id)
    .map((def) => ({
      id: def.id,
      checked: typeof toggles[def.id] === 'boolean' ? toggles[def.id] : Boolean(def.defaultValue),
    }));
}

export function grantRow(value, index = 0) {
  const grant = obj(value);
  const id = typeof grant.id === 'string' && GRANT_ID.test(grant.id) ? grant.id : '';
  return {
    // Unique even when ids duplicate or go missing, so React never
    // reuses another grant's row.
    key: id ? `${id}#${index}` : `row-${index}`,
    id,
    label: capText(typeof grant.label === 'string' ? grant.label.trim() : '', MAX_LABEL),
    date: dateOrNull(grant.grantedAt),
  };
}

export function grantRows(data) {
  return list(obj(data).grants).slice(0, MAX_GRANTS).map((grant, i) => grantRow(grant, i));
}

/*
  Fold a toggle flip / grant revoke back into the loaded payload. Works
  on the raw API shape (the section keeps it in useAsync state) but
  never trusts it: a junk current payload yields a renderable one
  instead of throwing inside setData after the server already saved.
*/
export function withToggle(data, id, value) {
  const base = obj(data);
  if (typeof id !== 'string' || !id || typeof value !== 'boolean') return { ...base };
  return { ...base, toggles: { ...obj(base.toggles), [id]: value } };
}

export function withoutGrant(data, id) {
  const base = obj(data);
  return { ...base, grants: list(base.grants).filter((item) => obj(item).id !== id) };
}
