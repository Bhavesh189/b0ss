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
import { pageArray, newestFirst, parseLimit } from '../lib/pagination.js';
import { userData, getStore } from '../storage/userData.js';
import { resolveWorkspacePath, assertQuota, workspaceRoot } from '../storage/workspace.js';

const DOWNLOAD_TTL_SECONDS = 60 * 60; // links in a page stay valid for an hour

export function kindFromMime(mime = '', name = '') {
  const m = mime.toLowerCase();
  const ext = path.extname(name).toLowerCase();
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
  return {
    id: meta.id,
    name: meta.name,
    kind: meta.kind,
    mimeType: meta.mimeType,
    size: meta.size,
    url: signedUrl(`/files/${meta.id}/download/${userId}`, DOWNLOAD_TTL_SECONDS),
    updatedAt: meta.updatedAt,
  };
}

export async function listFiles(userId, { q, cursor, limit }) {
  let items = await userData(userId).files.all();
  if (q) {
    const needle = String(q).toLowerCase();
    items = items.filter((f) => f.name.toLowerCase().includes(needle));
  }
  items.sort((a, b) => newestFirst(`${a.updatedAt}|${a.id}`, `${b.updatedAt}|${b.id}`));
  const page = pageArray(items, {
    cursor,
    limit: parseLimit(limit),
    keyOf: (f) => `${f.updatedAt}|${f.id}`,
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
export async function shareWorkspaceFile(userId, relPath, { name, mimeType } = {}) {
  const full = await resolveWorkspacePath(userId, relPath);
  const stat = await fsp.stat(full).catch(() => null);
  if (!stat?.isFile()) throw errors.notFound('File');
  const files = userData(userId).files;
  const now = new Date().toISOString();
  const existing = (await files.find((f) => f.workspacePath === relPath))[0];
  const displayName = cleanFileName(name || path.basename(relPath));
  const mime = mimeType || guessMime(displayName);
  if (existing) {
    const updated = await files.patch(existing.id, { size: stat.size, updatedAt: now, name: displayName, mimeType: mime });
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
    }[ext] || 'application/octet-stream'
  );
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

export function publicAvatarUrl(user) {
  return signedUrl(`/media/avatars/${user._id}/${encodeURIComponent(user.avatarKey)}`, 7 * 86400);
}

export async function saveAvatar(user, { buffer, mimetype }) {
  if (!/^image\/(png|jpeg|webp|gif)$/.test(mimetype || '')) throw errors.validation('Avatar must be a PNG, JPEG, WebP or GIF image', { field: 'avatar' });
  const key = `avatar-${Date.now()}.${mimetype.split('/')[1]}`;
  await getStore().writeBuffer(getStore().userPath(String(user._id), `profile/${key}`), buffer);
  if (user.avatarKey) await getStore().remove(getStore().userPath(String(user._id), `profile/${user.avatarKey}`));
  user.avatarKey = key;
  await user.save();
}

export function avatarFile(userId, key, exp, sig) {
  const p = `/media/avatars/${userId}/${encodeURIComponent(key)}`;
  if (!verifySignedPath(p, exp, sig)) throw errors.forbidden('This link has expired');
  if (!/^avatar-\d+\.(png|jpeg|webp|gif)$/.test(key)) throw errors.notFound('Avatar');
  return getStore().userPath(userId, `profile/${key}`);
}

export { workspaceRoot };
