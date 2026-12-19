/*
  Pure row builders for the Library (shared files + All files workspace
  browser). The payload can be partial or from an older build: a null
  row, an object where a name belongs, or non-array items/breadcrumbs
  must render as an empty/coerced row, never crash the page or reach
  React as a child. Kind and category are whitelisted to the badge
  colours and i18n keys that exist; chatId must be a safe route segment
  before it becomes a link; a date only counts when it is a real ISO
  timestamp. A row without a usable id/path keeps its place in the list
  but the page disables its actions, so junk never reaches the API.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const list = (v) => (Array.isArray(v) ? v : []);
const text = (v, max = 200) => capText(
  typeof v === 'string' ? v : (typeof v === 'number' && Number.isFinite(v) ? String(v) : ''), max);
// A path is an address, not display text: a numeric/object path is junk,
// never a folder to open or a file to download.
const pathText = (v) => capText(typeof v === 'string' ? v : '', 500);

const KINDS = ['pdf', 'doc', 'sheet', 'slides', 'video', 'image', 'audio', 'other'];
const CATEGORIES = ['report', 'log', 'screenshot', 'image', 'export', 'evidence', 'note', 'file'];
// Library pages accumulate as the user loads more, so the cap is a
// runaway-payload brake, not a page size. Workspace pages are one
// folder page at a time.
const MAX_FILES = 2000;
const MAX_WORKSPACE_ROWS = 200;
const MAX_CRUMBS = 50;
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,80}$/;
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}/;

function dateOrNull(value) {
  if (typeof value !== 'string' || !ISO_PREFIX.test(value)) return null;
  return Number.isNaN(new Date(value).getTime()) ? null : capText(value, 40);
}

function sizeOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

export function fileRow(value, index = 0) {
  const file = obj(value);
  const id = text(file.id, 80);
  // Route segment, not display text: only a real string id links out.
  const chatId = typeof file.chatId === 'string' ? file.chatId : '';
  return {
    // Unique even when ids duplicate or go missing, so React never
    // reuses another file's row.
    key: id ? `${id}#${index}` : `row-${index}`,
    id,
    name: text(file.name, 300),
    kind: KINDS.includes(file.kind) ? file.kind : 'other',
    category: CATEGORIES.includes(file.category) ? file.category : null,
    source: file.source === 'agent' ? 'agent' : null,
    chatId: SAFE_SEGMENT.test(chatId) ? chatId : null,
    size: sizeOrNull(file.size),
    updatedAt: dateOrNull(file.updatedAt),
    previewable: file.previewable === true,
  };
}

export function fileRows(data) {
  return list(data).slice(0, MAX_FILES).map((file, i) => fileRow(file, i));
}

/*
  Files grouped by the hunt that made them (hunt groups first, then
  other agent files, then uploads — the order the page always used).
  `chats` is the raw chats payload for hunt titles; a junk chat row or
  object title coerces to '' and the page shows its fallback label.
  Title display cleanup (own-domain links) stays with the page.
*/
export function groupFiles(rows, chats) {
  const titles = new Map();
  for (const chat of list(chats)) {
    const row = obj(chat);
    const id = typeof row.id === 'string' ? row.id : '';
    if (id && SAFE_SEGMENT.test(id) && !titles.has(id)) titles.set(id, text(row.title, 300));
  }
  const byKey = new Map();
  for (const file of list(rows)) {
    const row = obj(file);
    const bucket = row.chatId ? 'hunt' : row.source === 'agent' ? 'other' : 'uploads';
    const key = bucket === 'hunt' ? `hunt:${row.chatId}` : bucket;
    if (!byKey.has(key)) {
      byKey.set(key, {
        key,
        bucket,
        chatId: bucket === 'hunt' ? row.chatId : null,
        title: bucket === 'hunt' ? (titles.get(row.chatId) ?? '') : '',
        files: [],
      });
    }
    byKey.get(key).files.push(row);
  }
  const groups = [...byKey.values()];
  return [...groups.filter((g) => g.bucket === 'hunt'), ...groups.filter((g) => g.bucket !== 'hunt')];
}

/*
  Fold upload/delete results back into the loaded payload. Works on the
  raw API shape (the page keeps it in usePagedList state) but never
  trusts it: a junk current list yields a renderable one, and an upload
  result without a usable id adds no broken row.
*/
export function prependFile(current, uploaded) {
  const items = list(current);
  const item = obj(uploaded);
  if (!text(item.id, 80)) return items;
  return [item, ...items];
}

export function removeFile(current, fileId) {
  return list(current).filter((f) => obj(f).id !== fileId);
}

export function workspaceRow(value, index = 0) {
  const item = obj(value);
  const path = pathText(item.path);
  return {
    key: path ? `${path}#${index}` : `row-${index}`,
    type: item.type === 'dir' ? 'dir' : 'file',
    name: text(item.name, 300),
    // Uploads are stored under an id; label is the name the user gave.
    label: text(item.label, 300),
    path,
    kind: KINDS.includes(item.kind) ? item.kind : 'other',
    size: sizeOrNull(item.size),
    updatedAt: dateOrNull(item.updatedAt),
    previewable: item.previewable === true,
  };
}

export function workspaceRows(data) {
  return list(data).slice(0, MAX_WORKSPACE_ROWS).map((item, i) => workspaceRow(item, i));
}

export function crumbRows(data) {
  return list(data).slice(0, MAX_CRUMBS).map((value, i) => {
    const crumb = obj(value);
    const path = pathText(crumb.path);
    return { key: `${path}#${i}`, name: text(crumb.name, 300), path };
  });
}

export function countOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
