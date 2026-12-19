/*
  Pure row builders for Settings -> Memory (GET /memories). The payload
  can be partial or from an older build: non-array items, a null row, or
  an object where the remembered text belongs must render as an
  empty/coerced row, never crash the panel or reach React as a child.
  An id only counts when it is a safe route segment (backend ids look
  like mem_...); a row without one stays listed but the panel disables
  its edit/delete actions, so junk never reaches the API. Content is
  capped at the backend's own create limit (4000), so a real memory is
  never truncated for display or editing.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const list = (v) => (Array.isArray(v) ? v : []);

// The panel asks for 50; the cap is a runaway-payload brake, not a page size.
const MAX_MEMORIES = 200;
const MAX_CONTENT = 4000;
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,80}$/;
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}/;

function dateOrNull(value) {
  if (typeof value !== 'string' || !ISO_PREFIX.test(value)) return null;
  return Number.isNaN(new Date(value).getTime()) ? null : capText(value, 40);
}

export function memoryRow(value, index = 0) {
  const memory = obj(value);
  const id = typeof memory.id === 'string' && SAFE_SEGMENT.test(memory.id) ? memory.id : '';
  return {
    // Unique even when ids duplicate or go missing, so React never
    // reuses another memory's row (or its open editor).
    key: id ? `${id}#${index}` : `row-${index}`,
    id,
    content: capText(typeof memory.content === 'string' ? memory.content : '', MAX_CONTENT),
    date: dateOrNull(memory.updatedAt) ?? dateOrNull(memory.createdAt),
  };
}

export function memoryRows(data) {
  return list(obj(data).items).slice(0, MAX_MEMORIES).map((memory, i) => memoryRow(memory, i));
}

/*
  Fold an edit/delete back into the loaded payload. Works on the raw API
  shape (the panel keeps it in useAsync state) but never trusts it: a
  junk current payload yields a renderable one instead of throwing
  inside setData after the server already saved the change.
*/
export function withMemoryContent(data, id, content) {
  const base = obj(data);
  const text = capText(typeof content === 'string' ? content : '', MAX_CONTENT);
  return {
    ...base,
    items: list(base.items).map((item) => (obj(item).id === id ? { ...obj(item), content: text } : item)),
  };
}

export function withoutMemory(data, id) {
  const base = obj(data);
  return { ...base, items: list(base.items).filter((item) => obj(item).id !== id) };
}
