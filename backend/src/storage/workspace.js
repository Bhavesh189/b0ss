/**
 * The agent's own workspace — its "computer" on the server.
 *
 * Layout per user: data/users/<userId>/workspace/{hunts/<id>/, files/, reports/, notes/}
 * The agent reads and writes here through tools; uploaded Library files live in
 * workspace/files/ too, so the agent can open what the user shared and the user
 * can download what the agent produced.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config/env.js';
import { errors } from '../lib/errors.js';
import { getStore } from './userData.js';

const MAX_READ_BYTES = 512 * 1024;

export function workspaceRoot(userId) {
  return getStore().userPath(userId, 'workspace');
}

export async function resolveWorkspacePath(userId, relPath) {
  const base = workspaceRoot(userId);
  await getStore().ensureDir(base);
  const full = getStore().resolveInside(base, relPath || '.');
  await getStore().assertNoSymlinkEscape(base, full);
  return full;
}

export async function assertQuota(userId, extraBytes) {
  const used = await getStore().sizeOf(getStore().userRoot(userId));
  if (used + extraBytes > config.USER_QUOTA_BYTES) throw errors.fileTooLarge('Your storage is full');
}

export async function listDir(userId, relPath = '.') {
  const full = await resolveWorkspacePath(userId, relPath);
  const entries = await getStore().list(full);
  return Promise.all(
    entries
      .filter((e) => !e.name.endsWith('.lock') && !e.name.endsWith('.tmp'))
      .map(async (e) => {
        const stat = await fsp.stat(path.join(full, e.name)).catch(() => null);
        return { name: e.name, type: e.isDirectory() ? 'dir' : 'file', size: stat?.size ?? 0 };
      }),
  );
}

export async function readFile(userId, relPath, { maxBytes = MAX_READ_BYTES } = {}) {
  const full = await resolveWorkspacePath(userId, relPath);
  const stat = await fsp.stat(full).catch(() => null);
  if (!stat || !stat.isFile()) throw errors.notFound('File');
  const handle = await fsp.open(full, 'r');
  const buf = Buffer.alloc(Math.min(stat.size, maxBytes));
  await handle.read(buf, 0, buf.length, 0);
  await handle.close();
  return { content: buf.toString('utf8'), size: stat.size, truncated: stat.size > maxBytes };
}

export async function writeFile(userId, relPath, content) {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  await assertQuota(userId, data.length);
  const full = await resolveWorkspacePath(userId, relPath);
  await getStore().writeBuffer(full, data);
  return { path: relPath, size: data.length };
}

export async function deletePath(userId, relPath) {
  const full = await resolveWorkspacePath(userId, relPath);
  if (full === workspaceRoot(userId)) throw errors.validation('Refusing to delete the whole workspace');
  await getStore().remove(full);
}
