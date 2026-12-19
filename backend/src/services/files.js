/**
 * Library files.
 *
 * File bytes live in the user's workspace (workspace/files/…), metadata in the
 * per-user `files` collection. Uploads and files the agent shares from its
 * workspace both show up here. Downloads use short-lived HMAC-signed URLs so the
 * browser can open them without an Authorization header.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { errors } from '../lib/errors.js';
import { id, signedUrl, verifySignedPath } from '../lib/crypto.js';
import { pageArray, newestFirst, parseLimit, isoOrNull, cursorDateKey } from '../lib/pagination.js';
import { userData, getStore } from '../storage/userData.js';
import { resolveWorkspacePath, assertQuota, workspaceRoot } from '../storage/workspace.js';

const DOWNLOAD_TTL_SECONDS = 60 * 60; // links in a page stay valid for an hour

const strOf = (v) => (typeof v === 'string' ? v : '');

export function kindFromMime(mime = '', name = '') {
  const m = strOf(mime).toLowerCase();
  const ext = path.extname(strOf(name)).toLowerCase();
  if (m === 'application/pdf' || ext === '.pdf') return 'pdf';
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (/spreadsheet|excel|csv/.test(m) || ['.csv', '.xlsx', '.xls'].includes(ext)) return 'sheet';
  if (/presentation|powerpoint/.test(m) || ['.pptx', '.ppt', '.key'].includes(ext)) return 'slides';
  if (/word|document|text\/|markdown|rtf|json/.test(m) || ['.doc', '.docx', '.md', '.txt'].includes(ext)) return 'doc';
  return 'other';
}

/** Strip anything that could be a path or a control character from a display name. */
export function cleanFileName(name) {
  const base = path.basename(String(name || 'file')).replace(/[\u0000-\u001f<>:"|?*\\]/g, '_').trim();
  return (base || 'file').slice(0, 180);
}

export function toFile(userId, meta) {
  // Junk fields in a valid-id row read as empty/zero, never crash the
  // list or reach the client as objects (see memory.js textOf).
  const name = strOf(meta.name);
  const kind = strOf(meta.kind) || 'other';
  return {
    id: meta.id,
    name,
    kind,
    mimeType: strOf(meta.mimeType),
    size: Number.isFinite(meta.size) && meta.size >= 0 ? meta.size : 0,
    url: signedUrl(`/files/${meta.id}/download/${userId}`, DOWNLOAD_TTL_SECONDS),
    source: typeof meta.source === 'string' ? meta.source : 'upload',
    category: typeof meta.category === 'string' && meta.category ? meta.category : categoryOf(strOf(meta.workspacePath), name, kind),
    chatId: typeof meta.chatId === 'string' ? meta.chatId : null,
    previewable: isPreviewable(meta),
    // Cycle 21: report language state rides on the canonical report's
    // metadata (legacy reports have none -> English). Summary only;
    // full status/translations come from the report-language endpoint.
    ...(meta.reportLanguage && typeof meta.reportLanguage === 'object' ? {
      reportLanguage: {
        active: typeof meta.reportLanguage.active === 'string' ? meta.reportLanguage.active : 'en',
        canonicalPath: typeof meta.reportLanguage.canonicalPath === 'string' ? meta.reportLanguage.canonicalPath : strOf(meta.workspacePath) || null,
        stale: Object.values(meta.reportLanguage.translations ?? {})
          .some((t) => t && typeof t === 'object' && t.code === meta.reportLanguage.active && t.stale),
      },
    } : {}),
    createdAt: isoOrNull(meta.createdAt) ?? isoOrNull(meta.updatedAt),
    updatedAt: isoOrNull(meta.updatedAt),
  };
}

/** Library sections: what kind of thing the agent produced. */
export function categoryOf(relPath = '', name = '', kind = '') {
  const top = String(relPath).split('/')[0];
  const map = { reports: 'report', logs: 'log', screenshots: 'screenshot', exports: 'export', evidence: 'evidence', notes: 'note', scripts: 'script' }; // evidence/<chat>/media/* -> evidence category (elite report media)
  if (map[top]) return map[top];
  if (kind === 'image') return 'image';
  if (/\.log$/i.test(name)) return 'log';
  if (kind === 'pdf' || /\.md$/i.test(name)) return 'report';
  return 'file';
}

const TEXT_PREVIEW = /^(text\/|application\/json)/;
export function isPreviewable(meta) {
  return meta.kind === 'image' || meta.kind === 'video' || meta.kind === 'pdf' || TEXT_PREVIEW.test(strOf(meta.mimeType)) || /\.(md|txt|log|json|csv)$/i.test(strOf(meta.name));
}

export async function listFiles(userId, { q, cursor, limit, chatId, category }) {
  let items = await userData(userId).files.all();
  if (q) {
    const needle = String(q).toLowerCase();
    items = items.filter((f) => strOf(f.name).toLowerCase().includes(needle) || strOf(f.category).toLowerCase().includes(needle));
  }
  if (chatId) items = items.filter((f) => f.chatId === chatId);
  if (category) items = items.filter((f) => (typeof f.category === 'string' && f.category ? f.category : categoryOf(strOf(f.workspacePath), strOf(f.name), strOf(f.kind))) === category);
  const key = (f) => cursorDateKey(f.updatedAt, f.id);
  items.sort((a, b) => newestFirst(key(a), key(b)));
  const page = pageArray(items, {
    cursor,
    limit: parseLimit(limit),
    keyOf: key,
    compare: newestFirst,
  });
  return { items: page.items.map((f) => toFile(userId, f)), nextCursor: page.nextCursor };
}

export async function saveUpload(userId, { originalname, mimetype, buffer }) {
  await assertQuota(userId, buffer.length);
  const fileId = id('file');
  const name = cleanFileName(originalname);
  const rel = `files/${fileId}${path.extname(name).slice(0, 12)}`;
  const full = await resolveWorkspacePath(userId, rel);
  await getStore().writeBuffer(full, buffer);
  const now = new Date().toISOString();
  const meta = {
    id: fileId,
    name,
    mimeType: mimetype || 'application/octet-stream',
    kind: kindFromMime(mimetype, name),
    size: buffer.length,
    workspacePath: rel,
    source: 'upload',
    createdAt: now,
    updatedAt: now,
  };
  await userData(userId).files.insert(meta);
  return toFile(userId, meta);
}

/** Puts a file the agent wrote into the user's Library (no copy: it points at the workspace path). */
export async function shareWorkspaceFile(userId, relPath, { name, mimeType, chatId = null } = {}) {
  const full = await resolveWorkspacePath(userId, relPath);
  const stat = await fsp.stat(full).catch(() => null);
  if (!stat?.isFile()) throw errors.notFound('File');
  const files = userData(userId).files;
  const now = new Date().toISOString();
  const existing = (await files.find((f) => f.workspacePath === relPath))[0];
  const displayName = cleanFileName(name || path.basename(relPath));
  const mime = mimeType || guessMime(displayName);
  if (existing) {
    const updated = await files.patch(existing.id, { size: stat.size, updatedAt: now, name: displayName, mimeType: mime, ...(chatId && !existing.chatId && { chatId }) });
    return toFile(userId, updated);
  }
  const meta = {
    id: id('file'),
    name: displayName,
    mimeType: mime,
    kind: kindFromMime(mime, displayName),
    size: stat.size,
    workspacePath: relPath,
    source: 'agent',
    category: categoryOf(relPath, displayName, kindFromMime(mime, displayName)),
    chatId,
    createdAt: now,
    updatedAt: now,
  };
  await files.insert(meta);
  return toFile(userId, meta);
}

export function guessMime(name) {
  const ext = path.extname(name).toLowerCase();
  return (
    {
      '.md': 'text/markdown',
      '.txt': 'text/plain',
      '.json': 'application/json',
      '.pdf': 'application/pdf',
      '.html': 'text/html',
      '.csv': 'text/csv',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.log': 'text/plain',
      '.xml': 'text/plain',
      '.har': 'application/json',
      '.webm': 'video/webm',
      '.mp4': 'video/mp4',
    }[ext] || 'application/octet-stream'
  );
}

/** Text preview of a Library file (first 200 KB), for .md/.txt/.log/.json/.csv. */
export async function previewText(userId, fileId, { maxBytes = 200_000 } = {}) {
  const meta = await userData(userId).files.get(fileId);
  if (!meta) throw errors.notFound('File');
  if (meta.kind === 'image' || meta.kind === 'pdf' || !isPreviewable(meta)) throw errors.validation('This file has no text preview', { field: 'fileId' });
  const full = await resolveWorkspacePath(userId, meta.workspacePath);
  const fh = await fsp.open(full, 'r').catch(() => null);
  if (!fh) throw errors.notFound('File');
  try {
    const buf = Buffer.alloc(Math.min(maxBytes, meta.size || maxBytes));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return { id: meta.id, name: meta.name, mimeType: meta.mimeType, text: buf.subarray(0, bytesRead).toString('utf8'), truncated: (meta.size ?? 0) > bytesRead };
  } finally {
    await fh.close();
  }
}

// Agent output folders that go to the Library by themselves.
export const AUTO_SAVE_DIRS = ['reports', 'logs', 'screenshots', 'exports', 'evidence', 'notes'];
const SKIP_AUTO = /(^|\/)(\.|tmp\/|scratch\/|node_modules\/)/;

/** Should a file the agent wrote be auto-saved to the Library? Everything except scratch. */
export function shouldAutoSave(relPath) {
  const p = String(relPath).replace(/^\.\//, '');
  return Boolean(p) && !SKIP_AUTO.test(p) && !p.startsWith('/');
}

export async function deleteFile(userId, fileId) {
  const files = userData(userId).files;
  const meta = await files.get(fileId);
  if (!meta) throw errors.notFound('File');
  await files.remove(fileId);
  // Uploaded bytes go too; agent-written files stay in the workspace (the agent may still need them).
  if (meta.source === 'upload') await getStore().remove(await resolveWorkspacePath(userId, meta.workspacePath));
}

export async function resolveAttachments(userId, ids = []) {
  if (!ids.length) return [];
  const all = await userData(userId).files.all();
  return ids.map((fid) => {
    const meta = all.find((f) => f.id === fid);
    if (!meta) throw errors.validation('Attachment not found', { field: 'attachmentIds' });
    return { id: meta.id, name: meta.name, size: meta.size, mimeType: meta.mimeType };
  });
}

export function attachmentWithUrl(userId, a) {
  return { ...a, url: signedUrl(`/files/${a.id}/download/${userId}`, DOWNLOAD_TTL_SECONDS) };
}

/** Short-lived download link for one file (what GET /files/:id/download returns). */
export async function downloadUrl(userId, fileId) {
  const meta = await userData(userId).files.get(fileId);
  if (!meta) throw errors.notFound('File');
  const url = signedUrl(`/files/${fileId}/download/${userId}`, 300);
  return { url, expiresAt: new Date(Date.now() + 300_000).toISOString() };
}

/** Used by the unauthenticated download route after the signature is checked. */
export async function openSignedDownload(fileId, userId, exp, sig) {
  const signedPath = `/files/${fileId}/download/${userId}`;
  if (!verifySignedPath(signedPath, exp, sig)) throw errors.forbidden('This download link has expired');
  const meta = await userData(userId).files.get(fileId);
  if (!meta) throw errors.notFound('File');
  const full = await resolveWorkspacePath(userId, meta.workspacePath);
  return { full, meta };
}

// ---- avatars -------------------------------------------------------------

// saveAvatar mints avatar-<ts>.<ext>; legacy keys are plain filenames.
// Anything path-like, spaced or oversized is junk, not a file to sign —
// the signer fails closed (null) so every caller (toUser, admin
// payments, support inbox) falls back to the Google photo instead of
// signing a "[object Object]" or always-404 URL over it.
const AVATAR_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
export const isAvatarKey = (key) => typeof key === 'string' && AVATAR_KEY.test(key) && !key.includes('..');

function avatarOwnerId(user) {
  const raw = user?._id;
  if (typeof raw === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(raw)) return raw;
  // Mongoose ObjectId (document or lean row); junk objects never qualify.
  if (raw && typeof raw.toHexString === 'function' && /^[a-f0-9]{24}$/i.test(String(raw))) return String(raw);
  return null;
}

export function publicAvatarUrl(user) {
  const owner = avatarOwnerId(user);
  if (!owner || !isAvatarKey(user?.avatarKey)) return null;
  return signedUrl(`/media/avatars/${owner}/${encodeURIComponent(user.avatarKey)}`, 7 * 86400);
}

export async function saveAvatar(user, { buffer }) {
  // Cycle 22 hardening: the user's own profile picture goes through
  // the same pipeline as the B0SS avatar — format sniffed from bytes
  // (never the client MIME type), dimension/pixel caps, EXIF/metadata
  // stripped, square master when ffmpeg is available. SVG rejected.
  const { processAvatarImage } = await import('./avatarImage.js');
  const processed = await processAvatarImage(buffer, { variants: false });
  const variant = processed.variants[0];
  const key = `avatar-${Date.now()}.${variant.format === 'jpeg' ? 'jpg' : variant.format}`;
  await getStore().writeBuffer(getStore().userPath(String(user._id), `profile/${key}`), variant.buffer);
  // Only a real minted key names a file to remove; a junk stored key
  // must never steer the delete at another path.
  if (isAvatarKey(user.avatarKey)) await getStore().remove(getStore().userPath(String(user._id), `profile/${user.avatarKey}`));
  user.avatarKey = key;
  await user.save();
}

export function avatarFile(userId, key, exp, sig) {
  const p = `/media/avatars/${userId}/${encodeURIComponent(key)}`;
  if (!verifySignedPath(p, exp, sig)) throw errors.forbidden('This link has expired');
  if (!/^avatar-\d+\.(png|jpe?g|webp|gif)$/.test(key)) throw errors.notFound('Avatar');
  return getStore().userPath(userId, `profile/${key}`);
}

export { workspaceRoot };
