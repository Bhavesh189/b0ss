/**
 * Files on B0SS's chat messages.
 *
 * When the agent writes a file in its workspace during a turn (file_write,
 * write_report) or explicitly hands one over (share_file), that file is
 * attached to the reply it sends at the end of the turn, so the chat shows a
 * file chip the user can open in the viewer.
 *
 * Stored on the message as `attachments: [{ path, name, mimeType, kind, size }]`:
 *  - `path` is ALWAYS workspace-relative (normalised with the same rules as
 *    Library -> All files: no "..", no absolute paths, no hidden names, no
 *    symlinks), never an absolute server path;
 *  - the file must exist and be a real file inside THIS user's workspace at
 *    the moment it is attached; reading it later goes through
 *    GET /v1/workspace/content, which checks everything again with the
 *    session's own userId, so a path can never reach another user's files.
 *
 * Library uploads attached to the user's own messages keep their older shape
 * ({ id, name, size, mimeType } + a signed url); `isPathAttachment` tells
 * the two apart.
 */
import path from 'node:path';
import { logger } from '../lib/logger.js';
import { guessMime, kindFromMime, cleanFileName, shouldAutoSave } from './files.js';
import { normalizeRelPath, statWorkspaceFile } from './workspaceBrowser.js';

/** At most this many file chips on one reply (the newest writes win). */
export const MAX_MESSAGE_FILES = 10;

export const isPathAttachment = (a) => Boolean(a && typeof a.path === 'string' && !a.id);

/**
 * Which workspace files a finished tool call produced, as workspace-relative
 * paths. Pure (no disk access): the paths are validated when attached.
 * Scratch (tmp/, scratch/, dot files) is never attached unless shared on purpose.
 */
export function filesFromToolCall(name, args = {}, result = {}) {
  if (!result || result.ok === false || result.error || result.waiting) return [];
  if (name === 'file_write') return args.path && shouldAutoSave(args.path) ? [String(args.path)] : [];
  if (name === 'share_file') return args.path ? [String(args.path)] : [];
  if (name === 'write_report') return [result.markdownPath, result.pdfPath].filter(Boolean).map(String);
  return [];
}

/** Adds paths to the turn's list: no duplicates (a re-written file moves to the end), capped. */
export function addTurnFiles(list = [], paths = []) {
  const out = [...list];
  for (const raw of paths) {
    const p = String(raw).replace(/\\/g, '/').replace(/^(\.\/)+/, '');
    const at = out.indexOf(p);
    if (at !== -1) out.splice(at, 1);
    out.push(p);
  }
  return out.slice(-MAX_MESSAGE_FILES);
}

/** The attachment record for one workspace file, or throws (400/404) if the path isn't safe or isn't there. */
export async function describeWorkspaceFile(userId, rawPath) {
  const rel = normalizeRelPath(rawPath);
  const { st } = await statWorkspaceFile(userId, rel);
  const name = cleanFileName(path.basename(rel));
  const mimeType = guessMime(name);
  return { path: rel, name, mimeType, kind: kindFromMime(mimeType, name), size: st.size };
}

/**
 * Attachment records for the files of one turn. A file that was removed or
 * fails the safety checks is skipped (logged), never fatal for the reply.
 */
export async function buildMessageAttachments(userId, paths = []) {
  const out = [];
  for (const p of addTurnFiles([], paths)) {
    try {
      out.push(await describeWorkspaceFile(userId, p));
    } catch (err) {
      logger.debug({ err: err.message }, 'turn file not attached');
    }
  }
  return out;
}

/** What the client sees for a path attachment (whitelisted fields only). */
export function toPathAttachment(a) {
  return { path: a.path, name: a.name, mimeType: a.mimeType, kind: a.kind ?? kindFromMime(a.mimeType, a.name), size: a.size };
}
