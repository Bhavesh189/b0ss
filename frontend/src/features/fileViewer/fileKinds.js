/*
  fileKinds.js
  ---------------------------------------------------------------------------
  Pure helpers for agent file chips and the file viewer (no React, no DOM).
  Unit-tested in test/fileViewer.test.mjs.

  - viewerKind(): how the viewer shows a file: 'markdown' | 'code' | 'text' |
    'image' | 'pdf' | 'binary'. Decided by the extension first (the server
    labels most code files as plain bytes), then the MIME type.
  - languageOf(): the code language label + highlighter key for a file name.
  - typeLabel(): the short type shown on a chip ("Markdown", "PDF", "Log"…).
  - previewPlan(): what to fetch for a preview (full file, first 1 MB, or
    nothing: too big / not previewable -> Download only).
  - asMarkdown(): "Copy as Markdown" for a text file (Markdown as is,
    anything else as a fenced code block).
  - libraryLink(): the Library -> All files deep link for a workspace path.
*/

/** Text previews stop here (the rest is one Download away). */
export const TEXT_PREVIEW_BYTES = 1024 * 1024;
/** Images / PDFs bigger than this are not loaded into the page. */
export const BINARY_PREVIEW_BYTES = 20 * 1024 * 1024;

const extOf = (name = '') => {
  const base = String(name).split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
};

// extension -> [label, highlighter language]
// Null-prototype maps: the extension comes from a file name (agent/target
// evidence), so "x.constructor" / "x.__proto__" must not resolve through
// Object.prototype and pose as a code file with an undefined label.
const CODE = Object.assign(Object.create(null), {
  js: ['JavaScript', 'js'], mjs: ['JavaScript', 'js'], cjs: ['JavaScript', 'js'], jsx: ['JavaScript', 'js'],
  ts: ['TypeScript', 'js'], tsx: ['TypeScript', 'js'],
  json: ['JSON', 'json'], har: ['JSON', 'json'],
  py: ['Python', 'py'], rb: ['Ruby', 'py'], sh: ['Shell', 'sh'], bash: ['Shell', 'sh'], zsh: ['Shell', 'sh'],
  go: ['Go', 'c'], rs: ['Rust', 'c'], java: ['Java', 'c'], kt: ['Kotlin', 'c'], c: ['C', 'c'], h: ['C', 'c'], cpp: ['C++', 'c'], cs: ['C#', 'c'], php: ['PHP', 'c'], swift: ['Swift', 'c'],
  html: ['HTML', 'markup'], htm: ['HTML', 'markup'], xml: ['XML', 'markup'], svg: ['SVG', 'markup'],
  css: ['CSS', 'css'], scss: ['CSS', 'css'],
  yml: ['YAML', 'sh'], yaml: ['YAML', 'sh'], toml: ['TOML', 'sh'], ini: ['INI', 'sh'], env: ['Config', 'sh'],
  sql: ['SQL', 'sql'], graphql: ['GraphQL', 'c'],
});
const TEXT = Object.assign(Object.create(null), { txt: 'Text', log: 'Log', csv: 'CSV', tsv: 'TSV', out: 'Text', conf: 'Text' });
const IMAGE = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);
const VIDEO = new Set(['webm', 'mp4']); // elite report media recordings

/** @returns {'markdown'|'code'|'text'|'image'|'pdf'|'video'|'binary'} */
export function viewerKind(name, mimeType = '') {
  const ext = extOf(name);
  // A stored MIME type may carry Content-Type parameters ("application/pdf;
  // charset=binary" from an upload header) — the type is what precedes ';'.
  const mime = String(mimeType ?? '').toLowerCase().split(';', 1)[0].trim();
  if (ext === 'md' || ext === 'markdown' || mime === 'text/markdown') return 'markdown';
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (IMAGE.has(ext) || /^image\/(png|jpeg|gif|webp)$/.test(mime)) return 'image';
  if (VIDEO.has(ext) || /^video\/(webm|mp4)$/.test(mime)) return 'video';
  if (CODE[ext]) return 'code';
  if (TEXT[ext] || mime.startsWith('text/')) return 'text';
  return 'binary';
}

/** { label, lang } for code files; null otherwise. */
export function languageOf(name) {
  const hit = CODE[extOf(name)];
  return hit ? { label: hit[0], lang: hit[1] } : null;
}

/** Short type label for a chip / the viewer header. */
export function typeLabel(name, mimeType = '') {
  const kind = viewerKind(name, mimeType);
  const ext = extOf(name);
  if (kind === 'markdown') return 'Markdown';
  if (kind === 'pdf') return 'PDF';
  // An image matched by MIME can carry any extension at all ("a.<200 chars>"
  // with image/png) — only a real image extension names the chip.
  if (kind === 'image') return IMAGE.has(ext) ? ext.toUpperCase().replace('JPEG', 'JPG') : 'Image';
  if (kind === 'video') return 'Video';
  if (kind === 'code') return languageOf(name).label;
  if (kind === 'text') return TEXT[ext] ?? 'Text';
  // The extension is agent/target-controlled: keep the chip to a short
  // alphanumeric tag (no newlines/control chars breaking the chip layout).
  const tag = ext.replace(/[^a-z0-9]/g, '').toUpperCase().slice(0, 6);
  return tag || 'File';
}

/** Is this a text-like file (Copy / Copy as Markdown make sense)? */
export const isTextKind = (kind) => kind === 'markdown' || kind === 'code' || kind === 'text';

/**
 * What the viewer should load.
 * @returns {{ load: 'none' | 'full' | 'head', limit?: number, reason?: 'too_large' | 'unsupported' }}
 */
export function previewPlan({ name, mimeType, size }) {
  const kind = viewerKind(name, mimeType);
  const bytes = Number.isFinite(size) ? size : 0;
  if (kind === 'binary') return { load: 'none', reason: 'unsupported' };
  if (isTextKind(kind)) return bytes > TEXT_PREVIEW_BYTES ? { load: 'head', limit: TEXT_PREVIEW_BYTES } : { load: 'full' };
  return bytes > BINARY_PREVIEW_BYTES ? { load: 'none', reason: 'too_large' } : { load: 'full' };
}

/** "Copy as Markdown": Markdown stays as written; other text becomes a fenced block. */
export function asMarkdown(text, name) {
  const body = String(text ?? '');
  if (viewerKind(name) === 'markdown') return body;
  // The fence info string comes from the file name (agent/target-controlled):
  // a crafted extension with a newline or backticks would break out of the
  // fence and inject Markdown into whatever the copy is pasted into. Only a
  // plain short language tag survives; anything else fences bare.
  const rawLang = extOf(name);
  const lang = /^[a-z0-9][a-z0-9+#-]{0,15}$/.test(rawLang) ? rawLang : '';
  // A fence longer than any run of backticks inside, so the block can't break
  const longest = Math.max(2, ...[...body.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${lang}\n${body.replace(/\r?\n$/, '')}\n${fence}`;
}

/** Library -> All files, opened at the file's folder with the file picked out. */
export function libraryLink(path, base = '/library') {
  const clean = String(path ?? '').replace(/^\/+/, '');
  const at = clean.lastIndexOf('/');
  const folder = at === -1 ? '' : clean.slice(0, at);
  const params = new URLSearchParams({ view: 'all' });
  if (folder) params.set('path', folder);
  if (clean) params.set('file', clean);
  return `${base}?${params.toString()}`;
}
