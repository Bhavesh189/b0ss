/**
 * Filesystem storage driver.
 *
 * Everything a user creates while working (hunts, messages, memory, activity,
 * workspace files) lives under DATA_DIR/users/<userId>/ — deliberately outside
 * MongoDB, which only holds account-level data.
 *
 * Guarantees (Cycle 17 storage hardening):
 *  - Path safety: every path is resolved and must stay inside the user's root
 *    (no "../", absolute paths or symlink escapes).
 *  - Crash-safe writes: data is written to a unique temp file, fsynced,
 *    renamed into place, and the directory is fsynced — a crash mid-write
 *    leaves either the old file or the new file, never a torn one. Stale
 *    temp files from a crashed writer are swept under the file lock.
 *  - Owner-token locking: the lock file carries a random owner token and
 *    the holder heartbeats its mtime, so a slow-but-alive writer is never
 *    mistaken for a crashed one. A lock is only broken when its heartbeat
 *    has been silent past `staleMs`, the break is claimed by an atomic
 *    rename and verified against the observed token, and release only
 *    ever removes a lock whose token is still ours — a writer can never
 *    delete another writer's lock. Same-file attempts queue FIFO inside
 *    the process so supervisor workers cannot starve each other; the
 *    file lock still serialises API vs worker across processes.
 *  - Corruption fails closed: an unparseable or shape-invalid JSON file
 *    is quarantined (bytes preserved under a unique `.corrupt-*` name
 *    plus a `.quarantine.json` marker) and every later read/write throws
 *    `storage_corrupt` until a human explicitly restores or discards the
 *    quarantine. Corrupt state is never silently replaced by an empty
 *    document — that is how findings/graphs used to vanish.
 *
 * Production note: this driver needs a persistent disk/volume. Hosts with an
 * ephemeral filesystem (default Render/Railway/Fly containers) lose the data on
 * redeploy — mount a volume at DATA_DIR.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from '../config/env.js';
import { errors } from '../lib/errors.js';

const USER_ID_RE = /^[a-f0-9]{24}$/;
// Locks this async context already holds (per store instance + file):
// re-entering the same file lock would self-deadlock, so it fails fast
// with a clear error instead of hanging until the lock timeout.
const heldLocks = new AsyncLocalStorage();

const rand = () => crypto.randomBytes(8).toString('hex');
const MISSING = Symbol('missing-file');

/** fsync a directory so a rename inside it survives a crash. Best-effort:
 * some filesystems/platforms refuse directory fsync. */
async function fsyncDir(dir) {
  let handle = null;
  try {
    handle = await fsp.open(dir, 'r');
    await handle.sync();
  } catch { /* durability is best-effort where unsupported */ }
  finally { await handle?.close().catch(() => {}); }
}

export function corruptError(file, quarantine = null, reason = 'unparseable JSON') {
  const base = path.basename(file);
  const where = quarantine?.quarantined
    ? ` The original bytes were preserved as ${quarantine.quarantined} beside it.`
    : '';
  const err = errors.conflict(
    `Stored data in ${base} is corrupt (${reason}) and was NOT overwritten.${where} `
    + 'Restore the quarantined copy or explicitly discard the quarantine to start fresh.',
    'storage_corrupt',
  );
  err.details = {
    file: base,
    reason,
    quarantined: quarantine?.quarantined ?? null,
    quarantinedAt: quarantine?.at ?? null,
    recovery: 'restore-or-discard-quarantine',
  };
  err.code = 'storage_corrupt';
  return err;
}

export class FsStore {
  constructor(rootDir = config.DATA_DIR) {
    this.root = path.resolve(rootDir);
    this.lockQueues = new Map(); // file -> promise chain (FIFO, in-process)
    this.lastTmpSweep = new Map(); // file -> ms, throttles sweepStaleTmp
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

  /**
   * Parse a JSON file. Missing file -> fallback. Empty/whitespace or
   * unparseable content is CORRUPTION (a torn write), never a fallback:
   * it throws `storage_corrupt` so no caller can mistake it for "no
   * data yet" and overwrite the remains with an empty document.
   */
  async readJsonFile(file, fallback = null) {
    let text;
    try {
      text = await fsp.readFile(file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return fallback;
      throw err;
    }
    if (!text.trim()) throw corruptError(file, null, 'empty file (torn write)');
    try {
      return JSON.parse(text);
    } catch {
      throw corruptError(file, null, 'unparseable JSON');
    }
  }

  quarantineMarkerPath(file) {
    return `${file}.quarantine.json`;
  }

  /** Marker contents when `file` has an unresolved quarantine, else null. */
  async quarantineStatus(file) {
    try {
      const marker = JSON.parse(await fsp.readFile(this.quarantineMarkerPath(file), 'utf8'));
      return marker && typeof marker === 'object' ? marker : null;
    } catch {
      return null;
    }
  }

  async assertNotQuarantined(file) {
    const marker = await this.quarantineStatus(file);
    if (marker) throw corruptError(file, marker, marker.reason ?? 'quarantined corrupt file');
    return null;
  }

  /**
   * Move a corrupt file aside (bytes preserved, unique name, never
   * overwriting an earlier quarantine) and leave a marker so later
   * reads/writes fail closed until explicit recovery. Idempotent under
   * racing readers: whoever loses the rename race sees the marker.
   */
  async quarantineCorrupt(file, reason = 'unparseable JSON') {
    const existing = await this.quarantineStatus(file);
    if (existing) return existing;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const quarantined = `${path.basename(file)}.corrupt-${stamp}-${rand()}`;
    const dest = path.join(path.dirname(file), quarantined);
    const stat = await fsp.stat(file).catch(() => null);
    try {
      await fsp.rename(file, dest);
    } catch (err) {
      if (err.code === 'ENOENT') {
        // Another reader quarantined it first (or it vanished): the
        // marker, if any, is the truth.
        return this.quarantineStatus(file);
      }
      throw err;
    }
    const marker = {
      file: path.basename(file),
      quarantined,
      at: new Date().toISOString(),
      reason: String(reason).slice(0, 200),
      bytes: stat?.size ?? null,
      recovery: 'restore-or-discard-quarantine',
    };
    await this.writeJsonFile(this.quarantineMarkerPath(file), marker).catch(() => {});
    await fsyncDir(path.dirname(file));
    return marker;
  }

  /**
   * Guarded JSON read for state that must never silently reset:
   * unresolved quarantine -> throw; corrupt bytes or a shape the
   * caller's `validate` rejects -> quarantine + throw. Only a truly
   * absent file (and no marker) yields `fallback`.
   */
  async readJsonGuarded(file, fallback = null, { validate = null } = {}) {
    await this.assertNotQuarantined(file);
    let value;
    try {
      // Sentinel, not undefined: readJsonFile's default parameter would
      // turn an explicit undefined fallback into null and an absent
      // file would then fail shape validation as "corrupt".
      value = await this.readJsonFile(file, MISSING);
    } catch (err) {
      if (err.code === 'storage_corrupt') {
        const marker = await this.quarantineCorrupt(file, err.details?.reason);
        throw corruptError(file, marker, err.details?.reason);
      }
      throw err;
    }
    if (value === MISSING) {
      // Absent — but a quarantine may have landed between the marker
      // check and the read; that must not read as "fresh start".
      await this.assertNotQuarantined(file);
      return fallback;
    }
    if (validate && !validate(value)) {
      const marker = await this.quarantineCorrupt(file, 'unexpected document shape');
      throw corruptError(file, marker, 'unexpected document shape');
    }
    return value;
  }

  /**
   * Explicit recovery from a quarantine, under the file lock:
   *  - 'restore': move the quarantined bytes back (only when no live
   *    file exists — a newer document is never clobbered), clear marker.
   *  - 'discard': clear the marker so a fresh document may be written;
   *    the quarantined bytes stay on disk for forensics.
   * Returns the marker that was resolved, or null when none existed.
   */
  async recoverQuarantine(file, { action = 'discard' } = {}) {
    return this.withLock(file, async () => {
      const marker = await this.quarantineStatus(file);
      if (!marker) return null;
      if (action === 'restore') {
        const name = path.basename(String(marker.quarantined ?? ''));
        if (!name.startsWith(`${path.basename(file)}.corrupt-`)) {
          throw corruptError(file, marker, 'quarantine marker points outside its directory');
        }
        const live = await fsp.stat(file).catch(() => null);
        if (live) {
          throw errors.conflict(
            `A live ${path.basename(file)} already exists; refusing to overwrite it with the quarantined copy.`,
            'storage_corrupt',
          );
        }
        await fsp.rename(path.join(path.dirname(file), name), file);
        await fsyncDir(path.dirname(file));
      } else if (action !== 'discard') {
        throw errors.validation(`Unknown quarantine recovery action: ${action}`);
      }
      await fsp.rm(this.quarantineMarkerPath(file), { force: true });
      await fsyncDir(path.dirname(file));
      return { ...marker, recoveredWith: action };
    });
  }

  /** Atomic durable write: unique tmp -> fsync -> rename -> dir fsync. */
  async writeBuffer(file, data) {
    const dir = path.dirname(file);
    await this.ensureDir(dir);
    const existed = await fsp.stat(file).then(() => true).catch(() => false);
    const tmp = `${file}.${process.pid}.${rand()}.tmp`;
    let handle = null;
    try {
      handle = await fsp.open(tmp, 'wx');
      await handle.writeFile(data);
      await handle.sync();
      await handle.close();
      handle = null;
      await fsp.rename(tmp, file);
      // Directory fsync only when the name is new: replacing an
      // existing file, a crash may revert to the old complete file —
      // safe either way — and skipping it halves fsync cost on the
      // hot graph/findings rewrite path.
      if (!existed) await fsyncDir(dir);
    } catch (err) {
      await handle?.close().catch(() => {});
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  async writeJsonFile(file, value) {
    await this.writeBuffer(file, Buffer.from(JSON.stringify(value), 'utf8'));
  }

  async appendLine(file, obj) {
    await this.ensureDir(path.dirname(file));
    const handle = await fsp.open(file, 'a');
    try {
      await handle.write(`${JSON.stringify(obj)}\n`);
    } finally {
      await handle.close();
    }
  }

  /** Append several objects in one write (one syscall-sized chunk). */
  async appendLines(file, objs) {
    if (!objs.length) return;
    await this.ensureDir(path.dirname(file));
    const handle = await fsp.open(file, 'a');
    try {
      await handle.write(objs.map((o) => `${JSON.stringify(o)}\n`).join(''));
    } finally {
      await handle.close();
    }
  }

  /**
   * Reads a JSONL file, newest lines last. Skips torn lines. Only the
   * last `maxBytes` are read (a partial first line in the window is
   * dropped) so a runaway log can never blow up RAM on the 1 GB VM.
   */
  async readLines(file, { maxBytes = 4_000_000 } = {}) {
    let handle = null;
    try {
      handle = await fsp.open(file, 'r');
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    try {
      const { size } = await handle.stat();
      const start = Math.max(0, size - maxBytes);
      const buf = Buffer.alloc(size - start);
      if (buf.length) await handle.read(buf, 0, buf.length, start);
      let text = buf.toString('utf8');
      if (start > 0) {
        const nl = text.indexOf('\n');
        text = nl === -1 ? '' : text.slice(nl + 1);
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
    } finally {
      await handle.close().catch(() => {});
    }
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

  /** Total bytes used under a directory (usage screen; quota checks use
   * the cached counter in workspace.js, not this walk). Iterative, and
   * lock/temp transients do not count. */
  async sizeOf(dir) {
    let total = 0;
    const stack = [dir];
    while (stack.length) {
      const current = stack.pop();
      for (const entry of await this.list(current)) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile() && !entry.name.endsWith('.lock') && !entry.name.endsWith('.tmp')) {
          total += (await fsp.stat(full).catch((err) => (err.code === 'ENOENT' ? { size: 0 } : Promise.reject(err)))).size;
        }
      }
    }
    return total;
  }

  /** Remove this file's stale `*.tmp` siblings (crashed writers). Only
   * files older than `olderThanMs`, so a live writer's tmp is safe. */
  async sweepStaleTmp(file, { olderThanMs = 3_600_000 } = {}) {
    const dir = path.dirname(file);
    const prefix = `${path.basename(file)}.`;
    let removed = 0;
    for (const entry of await this.list(dir)) {
      if (!entry.isFile() || !entry.name.startsWith(prefix) || !entry.name.endsWith('.tmp')) continue;
      const full = path.join(dir, entry.name);
      const stat = await fsp.stat(full).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > olderThanMs) {
        await fsp.rm(full, { force: true }).catch(() => {});
        removed += 1;
      }
    }
    return removed;
  }

  // ---- locking -----------------------------------------------------------

  async readLockInfo(lock) {
    try {
      const [text, stat] = await Promise.all([
        fsp.readFile(lock, 'utf8').catch(() => ''),
        fsp.stat(lock),
      ]);
      let token = null;
      try { token = JSON.parse(text)?.token ?? null; } catch { /* legacy empty lock */ }
      return { token, mtimeMs: stat.mtimeMs };
    } catch {
      return null; // vanished between checks
    }
  }

  /**
   * Break a lock whose heartbeat has been silent past `staleMs`. The
   * break is claimed by renaming the lock aside (exactly one breaker
   * wins the rename) and verified against the token observed before
   * the rename; if a fresh lock was swapped in during the race window
   * it is put back untouched. Returns true when the way is clear.
   */
  async breakStaleLock(lock, observed) {
    const graveyard = `${lock}.broken-${process.pid}-${rand()}`;
    try {
      await fsp.rename(lock, graveyard);
    } catch {
      return false; // someone else broke/released it first; retry loop
    }
    const moved = await this.readLockInfo(graveyard);
    if (moved && moved.token !== observed.token) {
      // We renamed a DIFFERENT (fresh) lock that replaced the stale one
      // in the race window: restore it if the slot is still free.
      await fsp.rename(graveyard, lock).catch(async () => {
        await fsp.rm(graveyard, { force: true }).catch(() => {});
      });
      return false;
    }
    await fsp.rm(graveyard, { force: true }).catch(() => {});
    return true;
  }

  /**
   * Runs `fn` while holding an exclusive owner-token lock on `file`.
   * The holder heartbeats the lock mtime, so `staleMs` only ever breaks
   * a lock whose owner actually died or froze — a slow writer holding
   * the lock for minutes is safe. Release removes the lock only when
   * its token is still ours; if the lock was broken under us (owner
   * froze past staleMs), that is reported as `storage_lock_lost`
   * instead of silently pretending the write was serialised.
   * Contention past `timeoutMs` throws retryable `storage_busy`.
   */
  async withLock(file, fn, { staleMs = 15000, timeoutMs = 20000 } = {}) {
    const held = heldLocks.getStore();
    if (held?.has(file)) {
      throw errors.conflict(`Storage lock for ${path.basename(file)} is already held by this operation (nested lock)`, 'storage_lock_nested');
    }
    // FIFO queue inside the process: supervisor workers contending for
    // the graph/findings/log lock take turns in arrival order instead
    // of thundering on the lock file and starving each other.
    const queueStarted = Date.now();
    const previous = this.lockQueues.get(file) ?? Promise.resolve();
    let releaseQueue;
    const mine = new Promise((resolve) => { releaseQueue = resolve; });
    const queued = previous.then(() => mine);
    this.lockQueues.set(file, queued);
    try {
      // Queue wait counts toward the timeout: contention must surface
      // as retryable storage_busy, never as an unbounded hang.
      let timer = null;
      const timedOut = await Promise.race([
        previous.catch(() => {}).then(() => false),
        new Promise((resolve) => { timer = setTimeout(() => resolve(true), timeoutMs); }),
      ]);
      clearTimeout(timer);
      if (timedOut) {
        const busy = errors.conflict('Storage is busy, please retry', 'storage_busy');
        busy.details = { retryable: true, waitedMs: timeoutMs, file: path.basename(file) };
        throw busy;
      }
      const remainingMs = Math.max(250, timeoutMs - (Date.now() - queueStarted));
      return await this.withFileLock(file, fn, { staleMs, timeoutMs: remainingMs });
    } finally {
      releaseQueue();
      if (this.lockQueues.get(file) === queued) this.lockQueues.delete(file);
    }
  }

  async withFileLock(file, fn, { staleMs, timeoutMs }) {
    const lock = `${file}.lock`;
    await this.ensureDir(path.dirname(lock));
    const token = rand() + rand();
    const started = Date.now();
    let delay = 5;
    let lockHandle = null;
    for (;;) {
      try {
        lockHandle = await fsp.open(lock, 'wx');
        await lockHandle.writeFile(JSON.stringify({
          token, pid: process.pid, acquiredAt: new Date().toISOString(),
        }));
        // No fsync: lock durability across a crash is meaningless —
        // the stale-heartbeat break is the recovery path.
        break;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        const info = await this.readLockInfo(lock);
        if (!info) continue; // released between open and stat
        if (Date.now() - info.mtimeMs > staleMs) {
          await this.breakStaleLock(lock, info);
          continue;
        }
        if (Date.now() - started > timeoutMs) {
          const busy = errors.conflict('Storage is busy, please retry', 'storage_busy');
          busy.details = { retryable: true, waitedMs: Date.now() - started, file: path.basename(file) };
          throw busy;
        }
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 100);
      }
    }

    // Heartbeat: keep mtime fresh while fn runs, however slow it is.
    // Verify ownership first — never touch another owner's lock. If
    // ours was broken (we froze past staleMs), flag the loss.
    let lockLost = false;
    const heartbeatMs = Math.max(50, Math.min(5000, Math.floor(staleMs / 3)));
    const heartbeat = setInterval(() => {
      this.readLockInfo(lock).then(async (info) => {
        if (!info || info.token !== token) { lockLost = true; return; }
        // utimes through our own fd: if the path was swapped under us
        // this touches the old inode, never the new owner's lock.
        const now = new Date();
        await lockHandle?.utimes(now, now).catch(() => {});
      }).catch(() => {});
    }, heartbeatMs);
    heartbeat.unref?.();

    // Opportunistic crashed-writer tmp sweep, throttled per file so a
    // hot lock (evidence index, hunt log) does not readdir every call.
    if (Date.now() - (this.lastTmpSweep.get(file) ?? 0) > 600_000) {
      this.lastTmpSweep.set(file, Date.now());
      this.sweepStaleTmp(file).catch(() => {});
    }

    const held = new Set(heldLocks.getStore() ?? []);
    held.add(file);
    let result;
    let fnError = null;
    try {
      result = await heldLocks.run(held, fn);
    } catch (err) {
      fnError = err;
    } finally {
      clearInterval(heartbeat);
      await lockHandle?.close().catch(() => {});
      // Safe release: only remove the lock if it is still ours.
      const info = await this.readLockInfo(lock);
      if (info?.token === token) {
        await fsp.rm(lock, { force: true }).catch(() => {});
      } else if (info) {
        lockLost = true;
      }
    }
    if (fnError) throw fnError;
    if (lockLost) {
      const lost = errors.conflict(
        `Storage lock for ${path.basename(file)} was lost mid-write (holder froze past the stale window); the write may not have been serialised`,
        'storage_lock_lost',
      );
      lost.details = { retryable: true, file: path.basename(file) };
      throw lost;
    }
    return result;
  }
}
