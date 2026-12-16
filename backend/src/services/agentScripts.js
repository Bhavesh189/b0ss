/**
 * Agent-written scripts — the agent writes its own small scripts, runs
 * them in the sandbox, and reuses/improves them across hunts.
 *
 * Scripts live in the user's own workspace, scripts/<name>, so they show
 * up in the Library "All files" view (workspaceBrowser lists the workspace
 * generically) and in the Library itself (files.js maps the scripts/
 * folder to the `script` category; writeScript shares each script there).
 *
 * Safety: the name is a single safe file name (no traversal), the content
 * is capped at 64 KB, and only the listed interpreters may run a script.
 * Scripts run INSIDE the sandbox via runSandboxed with the script's
 * workspace path as the first argument — the sandbox only ever executes a
 * verified workspace script path, never a blanket shell — and every
 * target-like argument still passes the scope + SSRF gate
 * (assertSandboxScope inside runSandboxed) exactly like any tool run.
 * Scripts therefore get no network beyond the sandbox scope gate.
 *
 * Interpreter note: the sandbox image ships /bin/sh (Alpine busybox) plus
 * bash, python3 and node (backend/tools/Dockerfile, human-hunter round),
 * so .sh/.bash/.py/.js scripts all run in the sandbox now.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getStore } from '../storage/userData.js';
import { workspaceRoot, writeFile, listDir } from '../storage/workspace.js';
import { runSandboxed } from './sandbox.js';
import { shareWorkspaceFile } from './files.js';

export const MAX_SCRIPT_BYTES = 64 * 1024;
export const SCRIPTS_DIR = 'scripts';
export const SCRIPT_META_NAME = '.meta.json';

/** Extension -> interpreter. Only these may ever run a script. */
export const SCRIPT_LANGUAGES = Object.freeze({
  sh: 'sh',
  bash: 'bash',
  py: 'python3',
  js: 'node',
});

export function validateScriptName(raw) {
  const name = String(raw ?? '').trim();
  const m = name.match(/^([A-Za-z0-9][A-Za-z0-9._-]{0,63})\.(sh|bash|py|js)$/);
  if (!m) {
    return { ok: false, error: `Refused script name: ${name.slice(0, 80)} — use one safe file name ending .sh, .bash, .py or .js (no folders, no "..")` };
  }
  return { ok: true, name, language: SCRIPT_LANGUAGES[m[2]], extension: m[2] };
}

export function scriptWorkspacePath(name) {
  return `/workspace/${SCRIPTS_DIR}/${name}`;
}

function metaPath(userId) {
  return path.join(workspaceRoot(userId), SCRIPTS_DIR, SCRIPT_META_NAME);
}

async function readScriptMeta(userId) {
  // Guarded (Cycle 17): corrupt metadata quarantines + throws instead
  // of reading as {} and being overwritten empty on the next write.
  return getStore().readJsonGuarded(metaPath(userId), {}, {
    validate: (doc) => Boolean(doc) && typeof doc === 'object' && !Array.isArray(doc),
  });
}

async function writeScriptMeta(userId, meta) {
  const dir = path.join(workspaceRoot(userId), SCRIPTS_DIR);
  await getStore().ensureDir(dir);
  await getStore().writeBuffer(metaPath(userId), Buffer.from(JSON.stringify(meta, null, 2), 'utf8'));
}

/**
 * Writes (or overwrites — reuse/improve across hunts) a script.
 * Overwriting bumps the version and keeps the version note.
 */
export async function writeScript(userId, { name, content, note, chatId = null } = {}) {
  const valid = validateScriptName(name);
  if (!valid.ok) return { ok: false, error: valid.error };
  const text = String(content ?? '');
  if (Buffer.byteLength(text, 'utf8') > MAX_SCRIPT_BYTES) {
    return { ok: false, error: `Refused: script is ${Buffer.byteLength(text, 'utf8')} bytes, over the ${MAX_SCRIPT_BYTES / 1024} KB cap — split it into smaller scripts` };
  }
  if (!text.trim()) return { ok: false, error: 'Refused: empty script' };
  const rel = `${SCRIPTS_DIR}/${valid.name}`;
  await writeFile(userId, rel, text);
  // Locked meta read-modify-write: parallel script writes cannot lose
  // each other's version records.
  const { meta, prev } = await getStore().withLock(metaPath(userId), async () => {
    const meta = await readScriptMeta(userId);
    const prev = meta[valid.name];
    const now = new Date().toISOString();
    meta[valid.name] = {
      name: valid.name,
      language: valid.language,
      version: (prev?.version ?? 0) + 1,
      note: note ? String(note).slice(0, 500) : (prev?.note ?? null),
      updatedAt: now,
      createdAt: prev?.createdAt ?? now,
    };
    await writeScriptMeta(userId, meta);
    return { meta, prev };
  });
  // Library: scripts are agent output the user should be able to open.
  const shared = await shareWorkspaceFile(userId, rel, { chatId }).catch(() => null);
  return {
    ok: true,
    name: valid.name,
    path: rel,
    language: valid.language,
    version: meta[valid.name].version,
    size: Buffer.byteLength(text, 'utf8'),
    ...(shared && { libraryFileId: shared.id }),
    ...(prev && { note: `Reused "${valid.name}": updated to version ${meta[valid.name].version} (was ${prev.version})` }),
  };
}

/** Scripts the agent has, with their versions — for reuse across hunts. */
export async function listScripts(userId) {
  const meta = await readScriptMeta(userId);
  const entries = await listDir(userId, SCRIPTS_DIR).catch(() => []);
  return entries
    .filter((e) => e.type === 'file' && !e.name.startsWith('.'))
    .map((e) => {
      const m = meta[e.name];
      const valid = validateScriptName(e.name);
      return {
        name: e.name,
        path: `${SCRIPTS_DIR}/${e.name}`,
        language: m?.language ?? (valid.ok ? valid.language : null),
        version: m?.version ?? 1,
        size: e.size,
        updatedAt: m?.updatedAt ?? null,
        note: m?.note ?? null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Runs a script inside the sandbox. `execFn` is injectable so tests can
 * stub Docker out (same pattern as the sandbox tests). Target args are
 * scope-gated inside runSandboxed; a script that touches an out-of-scope
 * target is refused before any container starts.
 */
export async function runScript(userId, { name, args = [], chatId = null, execFn } = {}) {
  const valid = validateScriptName(name);
  if (!valid.ok) return { ok: false, error: valid.error };
  const meta = await readScriptMeta(userId);
  const full = path.join(workspaceRoot(userId), SCRIPTS_DIR, valid.name);
  const st = await fsp.stat(full).catch(() => null);
  if (!st?.isFile()) return { ok: false, error: `No script named ${valid.name}. Write it first with write_script.` };
  const interpreter = meta[valid.name]?.language ?? valid.language;
  const scriptPath = scriptWorkspacePath(valid.name);
  const res = await runSandboxed({
    userId,
    chatId,
    command: interpreter,
    args: [scriptPath, ...args.map(String)],
    workspaceDir: workspaceRoot(userId),
    scriptPath,
    ...(execFn && { execFn }),
  });
  return { ...res, script: valid.name, language: interpreter, version: meta[valid.name]?.version ?? 1 };
}
