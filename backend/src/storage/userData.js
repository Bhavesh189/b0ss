/**
 * Per-user data layer on top of the storage driver.
 *
 * Small per-user collections (chats index, goals, spaces, feed, memories, tasks,
 * schedules, notifications, approvals, file metadata, calls) are stored as one
 * JSON document each: data/users/<id>/<name>.json  ->  { items: [...] }.
 * They are read whole (cached by mtime) and rewritten under a lock. That keeps
 * the code simple and fast for the sizes a single user produces.
 *
 * Bigger, append-heavy data gets its own layout:
 *  - hunts/<chatId>/messages.json   messages of one hunt
 *  - hunts/<chatId>/events.jsonl    every streamed event with a sequence number
 *  - activity/<yyyy-mm>.jsonl       activity + audit log
 *  - workspace/…                    the agent's own files (see workspace.js)
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { FsStore } from './fsStore.js';
import { errors } from '../lib/errors.js';

let store = null;
export function getStore() {
  if (!store) store = new FsStore();
  return store;
}
/** Tests point the store at a temp directory. */
export function setStore(next) {
  store = next;
  cache.clear();
}

// mtime-validated cache so repeated reads in one request don't hit the disk.
const cache = new Map();

const isCollectionDoc = (doc) => Boolean(doc) && typeof doc === 'object'
  && !Array.isArray(doc) && Array.isArray(doc.items);

/**
 * Every row is an object with a non-empty string `id` — that is the
 * invariant every caller relies on (`row.id`, sort keys, get/patch).
 * A legacy/imported/torn row that breaks it (null, primitive, array,
 * missing/numeric id) must not brick the whole collection: it is
 * dropped here, valid rows keep their order, and duplicate ids keep
 * the first row — the one get/patch/remove already resolved to, so
 * lists and lookups agree. Whole-document corruption still
 * quarantines via readJsonGuarded; this is row-level recovery only.
 */
const isRow = (row) => Boolean(row) && typeof row === 'object' && !Array.isArray(row)
  && typeof row.id === 'string' && row.id.length > 0;

function cleanItems(items) {
  const seen = new Set();
  return items.filter((row) => {
    if (!isRow(row) || seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
}

async function readCollectionFile(file) {
  // A quarantined collection must fail closed, never read as empty —
  // the file is gone (moved aside), so the marker check comes first.
  await getStore().assertNotQuarantined(file);
  const stat = await fsp.stat(file).catch(() => null);
  if (!stat) return { items: [] };
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return structuredClone(hit.value);
  const raw = await getStore().readJsonGuarded(file, { items: [] }, { validate: isCollectionDoc });
  const value = { ...raw, items: cleanItems(raw.items) };
  cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  return structuredClone(value);
}

/**
 * A named per-user collection of objects with an `id`.
 * All mutations go through `update`, which holds the file lock for the whole
 * read-modify-write so concurrent writers (API + worker) never lose updates.
 */
export class Collection {
  constructor(userId, name) {
    this.userId = String(userId);
    this.file = getStore().userPath(this.userId, `${name}.json`);
  }

  async all() {
    return (await readCollectionFile(this.file)).items;
  }

  async get(itemId) {
    return (await this.all()).find((x) => x.id === itemId) ?? null;
  }

  async find(predicate) {
    return (await this.all()).filter(predicate);
  }

  /** `mutator(items)` may modify the array in place and/or return a value. */
  async update(mutator) {
    const s = getStore();
    return s.withLock(this.file, async () => {
      // Guarded: corrupt bytes quarantine + throw; the empty fallback
      // is only for a genuinely absent file, so an update can never
      // overwrite the remains of a torn collection with {items: []}.
      const doc = await s.readJsonGuarded(this.file, { items: [] }, { validate: isCollectionDoc });
      const before = JSON.stringify(doc);
      // Mutators see only valid rows, and whatever they leave behind is
      // cleaned again before persisting — junk never reaches disk, and
      // a write self-heals a file that already contained junk rows
      // (the before/after compare sees the cleanup as a change).
      doc.items = cleanItems(doc.items);
      const result = await mutator(doc.items);
      doc.items = cleanItems(doc.items);
      // Skip the whole-document rewrite when nothing changed (read-only
      // patches, no-op removes) — disk + fsync saved on the 1 GB VM.
      if (JSON.stringify(doc) !== before) await s.writeJsonFile(this.file, doc);
      cache.delete(this.file);
      return result;
    });
  }

  async insert(item) {
    // Refuse loudly instead of storing a row every reader would drop.
    if (!isRow(item)) throw errors.validation('A collection row needs a string id', { field: 'id' });
    await this.update((items) => {
      items.push(item);
    });
    return item;
  }

  async patch(itemId, changes) {
    return this.update((items) => {
      const item = items.find((x) => x.id === itemId);
      if (!item) return null;
      Object.assign(item, changes);
      return structuredClone(item);
    });
  }

  async remove(itemId) {
    return this.update((items) => {
      const i = items.findIndex((x) => x.id === itemId);
      if (i === -1) return false;
      items.splice(i, 1);
      return true;
    });
  }

  async removeWhere(predicate) {
    return this.update((items) => {
      const before = items.length;
      for (let i = items.length - 1; i >= 0; i -= 1) if (predicate(items[i])) items.splice(i, 1);
      return before - items.length;
    });
  }

  async clear() {
    // Explicit clear is also explicit quarantine recovery: the marker
    // goes too (quarantined bytes stay on disk for forensics).
    await getStore().remove(this.file);
    await getStore().remove(getStore().quarantineMarkerPath(this.file));
    cache.delete(this.file);
  }
}

/** Convenience accessors so services read like `userData(u).goals.all()`. */
export function userData(userId) {
  const c = (name) => new Collection(userId, name);
  return {
    chats: c('chats'),
    goals: c('goals'),
    feed: c('feed'),
    spaces: c('spaces'),
    graphNodes: c('warroom/nodes'),
    graphEdges: c('warroom/edges'),
    chains: c('warroom/chains'),
    onboarding: c('onboarding'), // the first-run checklist's dismissed flag
    files: c('files'),
    memories: c('memory/items'),
    tasks: c('tasks'),
    schedules: c('schedules'),
    notifications: c('notifications'),
    approvals: c('approvals'),
    calls: c('calls'),
    exports: c('exports'),
    ownedAssets: c('owned-assets'),
    huntScopes: c('hunt-scopes'), // verified public programs, one per hunt (publicPrograms.js)
    huntBindings: c('hunt-bindings'), // one scope source per hunt: owned | armory (scope.js Cycle 13)
    b0ssAvatar: c('b0ss-avatar'), // per-user B0SS avatar state (avatarChange.js Cycle 22)
    pendingToolResults: c('hunts/pending-tool-results'), // tool results the agent never saw (budget-killed turn)
    huntLeads: (chatId) => new Collection(userId, `hunts/${safeSegment(chatId)}/leads`), // extracted artefacts per hunt (hunter-depth round)
    huntLessons: c('hunt-lessons'), // self-tooling: technique -> outcome per target type
    messages: (chatId) => new Collection(userId, `hunts/${safeSegment(chatId)}/messages`),
    huntBoard: (chatId) => new Collection(userId, `hunts/${safeSegment(chatId)}/board`),
  };
}

/** Ids we generate are URL-safe; refuse anything else before it reaches a path. */
export function safeSegment(value) {
  const s = String(value);
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(s)) throw errors.notFound('That item');
  return s;
}

export function huntDir(userId, chatId) {
  return getStore().userPath(userId, path.posix.join('hunts', safeSegment(chatId)));
}

/** Removes everything a user has in storage (used by Reset B0SS and account deletion). */
export async function wipeUserStorage(userId) {
  const root = getStore().userRoot(userId);
  await getStore().remove(root);
  for (const key of cache.keys()) if (key.startsWith(root)) cache.delete(key);
}
