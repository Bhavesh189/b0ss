/**
 * "All files" — a read-only browser over the user's whole agent workspace
 * (data/users/<userId>/workspace/…): everything the agent downloaded, wrote or
 * was given, not just the files it shared to the Library.
 *
 * Used by the Library's "All files" tab and by the agent's own list_dir tool.
 *
 * Safety rules (every path comes from a client or the model):
 *  - paths are workspace-relative: no absolute paths, no "..", no NUL, no
 *    hidden segments ("." files are internal bookkeeping);
 *  - symlinks are never listed or followed, and the real path of anything we
 *    open must stay inside the user's workspace root;
 *  - lock / temp files from atomic writes are hidden;
 *  - one user only: the userId always comes from the session or job context.
 *
 * Nothing secret lives in the workspace (vault secrets and platform tokens are
 * encrypted in MongoDB, never on disk here), but the filters above keep it
 * that way even if a stray file appears.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { errors } from '../lib/errors.js';
import { signedUrl, verifySignedPath } from '../lib/crypto.js';
import { encodeCursor, decodeCursor, parseBoundedLimit } from '../lib/pagination.js';
import { userData } from '../storage/userData.js';
import { resolveWorkspacePath, workspaceRoot } from '../storage/workspace.js';
import { guessMime, kindFromMime, isPreviewable, cleanFileName } from './files.js';

const MAX_PATH_CHARS = 500;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
const DOWNLOAD_TTL_SECONDS = 300;

/** Names that are internal plumbing, never shown to anyone. */
export function isHiddenName(name) {
  const n = String(name);
  return n.startsWith('.') || n.endsWith('.lock') || n.endsWith('.tmp');
}

/**
 * Normalises a client/model supplied path to a clean workspace-relative POSIX
 * path ('' = the root). Throws a validation error on anything suspicious
 * instead of silently "fixing" it.
 */
export function normalizeRelPath(raw) {
  if (raw === undefined || raw === null) return '';
  const p = String(raw).replace(/\\/g, '/').trim();
  if (p.length > MAX_PATH_CHARS) throw errors.validation('Path is too long', { field: 'path' });
  if (p.includes('\0')) throw errors.validation('Invalid path', { field: 'path' });
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.startsWith('~')) throw errors.validation('Use a path inside the workspace', { field: 'path' });
  const parts = p.split('/').filter((s) => s !== '' && s !== '.');
  for (const s of parts) {
    if (s === '..') throw errors.validation('Path is outside the workspace', { field: 'path' });
    if (isHiddenName(s)) throw errors.notFound('Folder or file');
  }
  return parts.join('/');
}

/** Resolves a normalised path and proves its real location is inside the root. */
async function resolveSafe(userId, rel) {
  const full = await resolveWorkspacePath(userId, rel || '.'); // lexical + symlink-escape check
  // Refuse a symlink anywhere on the way (even one pointing back inside):
  // the workspace only ever contains real files and folders.
  let cursor = full;
  const root = workspaceRoot(userId);
  while (cursor !== root && cursor.startsWith(root)) {
    const st = await fsp.lstat(cursor).catch(() => null);
    if (st?.isSymbolicLink()) throw errors.notFound('Folder or file');
    cursor = path.dirname(cursor);
  }
  return full;
}

/** Breadcrumbs for a path: [{ name: 'workspace', path: '' }, { name: 'reports', path: 'reports' }]. */
export function breadcrumbsOf(rel) {
  const crumbs = [{ name: 'workspace', path: '' }];
  let acc = '';
  for (const part of rel ? rel.split('/') : []) {
    acc = acc ? `${acc}/${part}` : part;
    crumbs.push({ name: part, path: acc });
  }
  return crumbs;
}

/**
 * One folder of the workspace, folders first, then files A–Z.
 * Paginated with an opaque offset cursor. Uploaded Library files (stored as
 * files/<fileId>.<ext>) also carry their Library display name as `label`.
 */
export async function listWorkspace(userId, { path: rawPath, cursor, limit } = {}) {
  const rel = normalizeRelPath(rawPath);
  const dir = await resolveSafe(userId, rel);
  const st = await fsp.lstat(dir).catch(() => null);
  if (rel && !st) throw errors.notFound('Folder');
  if (st && !st.isDirectory()) throw errors.validation('That is a file, not a folder', { field: 'path' });

  const entries = st ? await fsp.readdir(dir, { withFileTypes: true }) : [];
  const visible = entries.filter((e) => !isHiddenName(e.name) && (e.isDirectory() || e.isFile())); // symlinks/sockets dropped
  visible.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));

  // Same plain-decimal bar as every other capped list: the route hands us
  // the raw query string, and Number() would turn '2.5' into a fractional
  // page size whose nextCursor offset the next page then rejects, '-5'
  // into 1 and junk into the default — all silently.
  const size = parseBoundedLimit(limit, { fallback: DEFAULT_LIMIT, max: MAX_LIMIT });
  const decoded = decodeCursor(cursor);
  if (decoded !== null && (typeof decoded !== 'object' || Array.isArray(decoded) || !Number.isSafeInteger(decoded.o) || decoded.o < 0)) {
    throw errors.validation('Invalid cursor', { field: 'cursor' });
  }
  const start = decoded?.o ?? 0;
  const page = visible.slice(start, start + size);

  // Library names for uploads, so "files/file_ab12.pdf" reads as "scope.pdf".
  const library = rel === 'files' || rel === '' ? await userData(userId).files.all() : [];
  const labelOf = (p) => library.find((f) => f.workspacePath === p)?.name ?? null;

  const items = await Promise.all(
    page.map(async (e) => {
      const itemPath = rel ? `${rel}/${e.name}` : e.name;
      const info = await fsp.stat(path.join(dir, e.name)).catch(() => null);
      if (e.isDirectory()) return { name: e.name, path: itemPath, type: 'dir', size: null, updatedAt: info?.mtime?.toISOString() ?? null };
      const mimeType = guessMime(e.name);
      const kind = kindFromMime(mimeType, e.name);
      return {
        name: e.name,
        label: labelOf(itemPath),
        path: itemPath,
        type: 'file',
        size: info?.size ?? 0,
        updatedAt: info?.mtime?.toISOString() ?? null,
        mimeType,
        kind,
        previewable: isPreviewable({ kind, mimeType, name: e.name }),
      };
    }),
  );

  const next = start + size < visible.length ? encodeCursor({ o: start + size }) : null;
  return { path: rel, breadcrumbs: breadcrumbsOf(rel), items, total: visible.length, nextCursor: next };
}

/** Checks a path is an existing, real, visible file in the workspace. */
export async function statWorkspaceFile(userId, rel) {
  return statFile(userId, rel);
}

async function statFile(userId, rel) {
  if (!rel) throw errors.validation('Pick a file', { field: 'path' });
  const full = await resolveSafe(userId, rel);
  const st = await fsp.lstat(full).catch(() => null);
  if (!st || !st.isFile()) throw errors.notFound('File');
  return { full, st };
}

const signedPathFor = (userId, rel) => `/workspace-files/${userId}/${Buffer.from(rel, 'utf8').toString('base64url')}`;

/** Short-lived signed download link for one workspace file (same model as Library downloads). */
export async function workspaceDownloadUrl(userId, rawPath) {
  const rel = normalizeRelPath(rawPath);
  await statFile(userId, rel);
  return { url: signedUrl(signedPathFor(userId, rel), DOWNLOAD_TTL_SECONDS), expiresAt: new Date(Date.now() + DOWNLOAD_TTL_SECONDS * 1000).toISOString() };
}

/** Used by the unauthenticated signed route: checks the signature, then the path again. */
export async function openWorkspaceDownload(userId, encoded, exp, sig) {
  if (!verifySignedPath(`/workspace-files/${userId}/${encoded}`, exp, sig)) throw errors.forbidden('This download link has expired');
  const rel = normalizeRelPath(Buffer.from(String(encoded), 'base64url').toString('utf8'));
  const { full } = await statFile(userId, rel);
  const name = cleanFileName(path.basename(rel));
  return { full, meta: { name, mimeType: guessMime(name) } };
}

/** Small text preview of a workspace file (first 200 KB) for the All files view. */
export async function previewWorkspaceText(userId, rawPath, { maxBytes = 200_000 } = {}) {
  const rel = normalizeRelPath(rawPath);
  const { full, st } = await statFile(userId, rel);
  const name = path.basename(rel);
  const mimeType = guessMime(name);
  const kind = kindFromMime(mimeType, name);
  if (kind === 'image' || kind === 'pdf' || !isPreviewable({ kind, mimeType, name })) throw errors.validation('This file has no text preview', { field: 'path' });
  const fh = await fsp.open(full, 'r');
  try {
    const buf = Buffer.alloc(Math.min(maxBytes, st.size || 0));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return { path: rel, name, mimeType, text: buf.subarray(0, bytesRead).toString('utf8'), truncated: st.size > bytesRead };
  } finally {
    await fh.close();
  }
}

/** Most a single /workspace/content request will read (the viewer caps text at 1 MB itself). */
export const MAX_CONTENT_BYTES = 25 * 1024 * 1024;

/** Types the content route may label as themselves; everything else goes out as bytes. */
const SAFE_CONTENT_TYPE = /^(image\/(png|jpeg|gif|webp)|video\/(webm|mp4)|application\/pdf|application\/json|text\/(plain|markdown|csv))$/; // video: elite report media recordings (Cycle 20)

/**
 * The bytes of one workspace file for the in-chat file viewer (an
 * authenticated route: the session's userId, never a client-supplied one).
 * `limit` reads only the first N bytes (text previews). Returns what the
 * route needs to stream it: { full, name, mimeType, size, end } where `end`
 * is the last byte to send (inclusive), or -1 for an empty file.
 */
export async function openWorkspaceContent(userId, rawPath, { limit } = {}) {
  const rel = normalizeRelPath(rawPath);
  const { full, st } = await statFile(userId, rel);
  const name = cleanFileName(path.basename(rel));
  const guessed = guessMime(name);
  // Byte limit, plain decimal only (0 = zero bytes). Number() coercion
  // turned limit=0 into "whole file" and '2.5' into a fractional end the
  // route then streamed with a non-integer Content-Length.
  let cap = MAX_CONTENT_BYTES;
  if (limit !== undefined && limit !== null && limit !== '') {
    const text = typeof limit === 'number' ? String(limit) : typeof limit === 'string' ? limit : '';
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
      throw errors.validation('limit must be a non-negative integer', { field: 'limit' });
    }
    cap = Math.min(MAX_CONTENT_BYTES, Number(text));
  } else if (st.size > MAX_CONTENT_BYTES) {
    throw errors.fileTooLarge('This file is too large to preview. Download it instead.');
  }
  return {
    full,
    path: rel,
    name,
    // HTML, SVG and unknown types are never labelled as such (no rendering on our origin)
    mimeType: SAFE_CONTENT_TYPE.test(guessed) ? guessed : guessed.startsWith('text/') ? 'text/plain' : 'application/octet-stream',
    size: st.size,
    end: Math.min(st.size, cap) - 1,
  };
}
