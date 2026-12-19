/*
  Pure row builders for Settings -> Connectors (GET /connectors). The
  payload can be partial or from an older build, and this screen is
  where the user links outside accounts — so junk must never crash the
  panel, reach React as a child, or reach the API as a path segment.
  Only a real, first-seen, safe-segment id with a known kind and
  'available' availability keeps its connect/disconnect action; a junk
  row stays listed inert. Status only counts as the exact 'connected'
  the backend sends, so junk never reads as a linked account.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const list = (v) => (Array.isArray(v) ? v : []);
const text = (v, max) => capText(typeof v === 'string' ? v.trim() : '', max);

// Runaway-payload brake, not a page size: real connectors are a dozen.
const MAX_CONNECTORS = 100;
// Backend ids are lowercase words with underscores (google_calendar).
const CONNECTOR_ID = /^[a-z][a-z0-9_]{0,63}$/;
const KINDS = ['armory', 'oauth'];

export function usableConnectorId(value) {
  return typeof value === 'string' && CONNECTOR_ID.test(value) ? value : '';
}

export function connectorRows(data) {
  const seen = new Set();
  const rows = [];
  for (const [index, value] of list(data).slice(0, MAX_CONNECTORS).entries()) {
    const item = obj(value);
    const id = usableConnectorId(item.id);
    // A duplicate id would render two cards acting on one account.
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    const kind = KINDS.includes(item.kind) ? item.kind : '';
    const availability = item.availability === 'available' ? 'available' : 'coming_soon';
    const account = text(item.account, 200);
    rows.push({
      key: id ? `${id}#${index}` : `row-${index}`,
      id,
      name: text(item.name, 80) || id,
      category: text(item.category, 60),
      kind,
      availability,
      description: text(item.description, 300),
      status: item.status === 'connected' ? 'connected' : 'disconnected',
      account: account || null,
      canAct: Boolean(id && kind && availability === 'available'),
    });
  }
  return rows;
}

/*
  Fold a connect result / disconnect back into the loaded list. Works on
  the raw API shape (the section keeps it in useAsync state) but never
  trusts it: a junk current list or result yields a renderable list
  instead of throwing inside setData after the server already saved.
*/
export function withConnector(data, result) {
  const base = list(data);
  const id = usableConnectorId(obj(result).id);
  if (!id) return [...base];
  let replaced = false;
  return base.map((item) => {
    if (!replaced && obj(item).id === id) {
      replaced = true;
      return result;
    }
    return item;
  });
}

export function withDisconnected(data, id) {
  const base = list(data);
  if (!usableConnectorId(id)) return [...base];
  return base.map((item) => (obj(item).id === id ? { ...obj(item), status: 'disconnected', account: null } : item));
}
