/*
  Pure preview coercion for PreviewModal. The loader payload can be
  partial or from an older build: unbounded text must not freeze the
  modal rendering markdown/<pre>, a blank or junk image url must read
  as "no preview" instead of an empty modal, and every loaded result
  is keyed to its file so the previous file's text never flashes under
  the next file's title. Backend previews cap at 200 KB; the char cap
  here matches that bound for junk payloads that ignore it.
*/

import { capText } from '../../utils/format.js';

export const MAX_PREVIEW_CHARS = 200_000;
const MAX_URL_CHARS = 8192;

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

export function previewName(file) {
  const name = obj(file).name;
  return capText(typeof name === 'string' ? name : '', 300);
}

export function isMarkdownName(name) {
  return typeof name === 'string' && /\.md$/i.test(name);
}

/*
  Identity of the file a result belongs to. Library files key by id,
  workspace files by path; name/kind/size/date break ties for rows
  missing both. '' means no file (modal closed).
*/
export function previewKey(file) {
  if (!file || typeof file !== 'object' || Array.isArray(file)) return '';
  const part = (v, max) => capText(typeof v === 'string' ? v : '', max);
  const ident = part(file.id, 80) || part(file.path, 500) || part(file.name, 300);
  return [part(file.kind, 20), ident, part(file.name, 300),
    typeof file.size === 'number' && Number.isFinite(file.size) ? String(file.size) : '',
    part(file.updatedAt, 40)].join('\u0000');
}

export function previewResult(file, res) {
  const kind = obj(file).kind;
  const payload = obj(res);
  if (kind === 'pdf') return { text: null, url: null, truncated: false, empty: true };
  if (kind === 'image') {
    const raw = typeof payload.url === 'string' ? payload.url.trim() : '';
    const url = raw && raw.length <= MAX_URL_CHARS ? raw : null;
    return { text: null, url, truncated: false, empty: !url };
  }
  const raw = typeof payload.text === 'string' ? payload.text : null;
  const truncated = payload.truncated === true || (raw !== null && raw.length > MAX_PREVIEW_CHARS);
  const text = raw === null ? null : raw.slice(0, MAX_PREVIEW_CHARS);
  return { text, url: null, truncated, empty: text === null || text === '' };
}
