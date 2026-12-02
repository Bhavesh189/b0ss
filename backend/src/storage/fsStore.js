/**
 * Filesystem storage driver.
 *
 * Everything a user creates while working (hunts, messages, memory, activity,
 * workspace files) lives under DATA_DIR/users/<userId>/ — deliberately outside
 * MongoDB, which only holds account-level data.
 *
 * Guarantees:
 *  - Path safety: every path is resolved and must stay inside the user's root
 *    (no "../", absolute paths or symlink escapes).
 *  - Atomic writes: data is written to a temp file and renamed into place, so a
 *    crash never leaves a half-written JSON file.
 *  - Cross-process locking: the API and the worker can both write; a lock file
 *    (created with O_EXCL) serialises writers to the same file.
 *
 * Production note: this driver needs a persistent disk/volume. Hosts with an
 * ephemeral filesystem (default Render/Railway/Fly containers) lose the data on
 * redeploy — mount a volume at DATA_DIR.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config/env.js';
import { errors } from '../lib/errors.js';

const USER_ID_RE = /^[a-f0-9]{24}$/;

export class FsStore {
  constructor(rootDir = config.DATA_DIR) {
    this.root = path.resolve(rootDir);
  }

  // ---- paths -------------------------------------------------------------

  userRoot(userId) {
    if (!USER_ID_RE.test(String(userId))) throw errors.server('Invalid user id for storage');
    return path.join(this.root, 'users', String(userId));
  }

  systemRoot() {
    return path.join(this.root, 'system');
  }

  /** Resolves a relative path inside a base directory, rejecting escapes. */
  resolveInside(base, relPath = '') {
    const rel = String(relPath).replace(/\\/g, '/');
    if (rel.includes('\0')) throw errors.validation('Invalid path');
    const full = path.resolve(base, rel.replace(/^\/+/, ''));
    if (full !== base && !full.startsWith(base + path.sep)) throw errors.validation('Path is outside the workspace');
    return full;
  }

  userPath(userId, relPath = '') {
    return this.resolveInside(this.userRoot(userId), relPath);
  }

  /** Extra check for user-controlled paths: the real path must not leave the root via symlinks. */
  async assertNoSymlinkEscape(base, full) {
    let existing = full;
    while (!fs.existsSync(existing) && existing !== base) existing = path.dirname(existing);
    const real = await fsp.realpath(existing).catch(() => existing);
    const realBase = await fsp.realpath(base).catch(() => base);
    if (real !== realBase && !real.startsWith(realBase + path.sep)) throw errors.validation('Path is outside the workspace');
  }

  // ---- low level ---------------------------------------------------------

  async ensureDir(dir) {
    await fsp.mkdir(dir, { recursive: true });
  }

  async readJsonFile(file, fallback = null) {
    try {
      return JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return fallback;
      throw err;
    }
  }

  async writeJsonFile(file, value) {
    await this.ensureDir(path.dirname(file));
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(value));
    await fsp.rename(tmp, file);
  }

  async writeBuffer(file, data) {
    await this.ensureDir(path.dirname(file));
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, file);
  }

  async appendLine(file, obj) {
    await this.ensureDir(path.dirname(file));
    await fsp.appendFile(file, `${JSON.stringify(obj)}\n`);
  }

  /** Reads a JSONL file. Skips a torn last line (possible only after a crash mid-append). */
  async readLines(file) {
    let text;
    try {
      text = await fsp.readFile(file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const out = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        /* torn line */
      }
    }
    return out;
  }

  async remove(target) {
    await fsp.rm(target, { recursive: true, force: true });
  }

  async list(dir) {
    try {
      return await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }

  /** Total bytes used under a directory (for quotas and the usage screen). */
  async sizeOf(dir) {
    let total = 0;
    for (const entry of await this.list(dir)) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) total += await this.sizeOf(full);
      // Temp files and locks come and go while we walk (atomic writes rename
      // `*.tmp` into place): a file that vanished just doesn't count.
      else if (entry.isFile()) total += (await fsp.stat(full).catch((err) => (err.code === 'ENOENT' ? { size: 0 } : Promise.reject(err)))).size;
    }
    return total;
  }

  // ---- locking -----------------------------------------------------------

  /**
   * Runs `fn` while holding an exclusive lock on `file`. Locks older than
   * `staleMs` are considered abandoned (a crashed process) and broken.
   */
  async withLock(file, fn, { staleMs = 15000, timeoutMs = 20000 } = {}) {
    const lock = `${file}.lock`;
    await this.ensureDir(path.dirname(lock));
    const started = Date.now();
    let delay = 5;
    for (;;) {
      try {
        const handle = await fsp.open(lock, 'wx');
        await handle.close();
        break;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        const stat = await fsp.stat(lock).catch(() => null);
        if (stat && Date.now() - stat.mtimeMs > staleMs) {
          await fsp.rm(lock, { force: true });
          continue;
        }
        if (Date.now() - started > timeoutMs) throw errors.server('Storage is busy, please retry');
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 100);
      }
    }
    try {
      return await fn();
    } finally {
      await fsp.rm(lock, { force: true });
    }
  }
}
