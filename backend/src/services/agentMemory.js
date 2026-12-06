/**
 * File-based agent memory (human-like hunter, gap 3).
 *
 * Muse-style memory on disk, per user, instead of Mongo-only facts:
 *
 *   workspace/agent/MEMORY.md            durable learnings, dated sections
 *   workspace/agent/notes/YYYY-MM-DD.md  daily hunt log
 *   workspace/agent/targets/<slug>.md    per-target recon notes, leads, what was tried
 *   workspace/agent/skills/<technique>.md reusable methods the agent writes itself
 *
 * The home lives INSIDE the user's workspace (workspace/agent/) on purpose:
 * the Library's "All files" tab (workspaceBrowser.listWorkspace) lists any
 * visible directory generically and .md files are previewable + downloadable
 * there, so the agent's memory is visible to the user with no extra wiring.
 * A home at data/users/<userId>/agent/ would sit outside the workspace root
 * and could never be listed by that browser.
 *
 * Cost: zero LLM calls. The agent reads the compact block at hunt start
 * (agentMemoryBlock, folded into the existing system prompt) and persists
 * after the hunt (postHuntPersist, folded into the existing single
 * post-hunt memory call in agent.js). Nothing here calls the LLM.
 *
 * Safety: every target/skill name is slugified (no slashes, no "..", no
 * absolute paths — a traversal attempt collapses to a harmless slug), all
 * files are size-capped, and writes go through the store's tmp+rename
 * under a per-file lock, so a crash never leaves a half-written file.
 * Nothing here touches scope.js / sandbox.js or any authorisation check.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { errors } from '../lib/errors.js';
import { getStore } from '../storage/userData.js';
import { workspaceRoot } from '../storage/workspace.js';

/** Relative path of the agent home inside the user's workspace. */
export const AGENT_REL = 'agent';

export const MAX_MEMORY_BYTES = 64 * 1024;
export const MAX_NOTE_BYTES = 32 * 1024;
export const MAX_TARGET_BYTES = 32 * 1024;
export const MAX_SKILL_BYTES = 16 * 1024;
/** Prompt-block budget: the whole block the agent reads at hunt start. */
export const READ_BLOCK_MAX_CHARS = 6000;
export const MAX_SKILLS_IN_BLOCK = 8;

/** Absolute path of the agent home for a user. */
export function agentHomeDir(userId) {
  return path.join(workspaceRoot(userId), AGENT_REL);
}

function memoryFile(userId) {
  return path.join(agentHomeDir(userId), 'MEMORY.md');
}
function noteFile(userId, dateStr) {
  return path.join(agentHomeDir(userId), 'notes', `${dateStr}.md`);
}
function targetFile(userId, slug) {
  return path.join(agentHomeDir(userId), 'targets', `${slug}.md`);
}
function skillFile(userId, slug) {
  return path.join(agentHomeDir(userId), 'skills', `${slug}.md`);
}

/**
 * Turns an arbitrary target/skill name into a safe file slug:
 * lowercase, non-alphanumerics become '-', capped at 80 chars.
 * 'https://api.example.com/x' -> 'https-api-example-com-x';
 * '../../etc/passwd' -> 'etc-passwd' (no traversal survives).
 * Returns null when nothing usable remains.
 */
export function slugifyName(raw) {
  const s = String(raw ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return s || null;
}

/** Slug for a target (URL, host, program name…); throws on empty input. */
export function targetSlug(target) {
  const slug = slugifyName(target);
  if (!slug) throw errors.validation('Target name is empty', { field: 'target' });
  return slug;
}

/** Slug for a skill/technique name; throws on empty input. */
export function skillSlug(name) {
  const slug = slugifyName(name);
  if (!slug) throw errors.validation('Skill name is empty', { field: 'name' });
  return slug;
}

/** 'YYYY-MM-DD' (UTC) for a Date, a 'YYYY-MM-DD' string, or today. */
export function dateString(date = new Date()) {
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) throw errors.validation('Invalid date', { field: 'date' });
  return d.toISOString().slice(0, 10);
}

function cleanLine(text, maxLen = 500) {
  return String(text ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

async function readIfExists(file) {
  return fsp.readFile(file, 'utf8').catch((err) => (err.code === 'ENOENT' ? '' : Promise.reject(err)));
}

async function ensureParent(file) {
  await getStore().ensureDir(path.dirname(file));
}

/**
 * Appends `entry` to a capped file (creating it with `header` first).
 * When the file would grow past maxBytes, the oldest body lines are
 * dropped (the header line is always kept). Exact-duplicate lines are
 * skipped, so a repeated persist never duplicates. Serialised per file
 * with the store lock; the write itself is tmp+rename.
 * Returns true when something was actually appended, false when the
 * entry was empty or already present.
 */
async function appendCapped(file, { header, entry, maxBytes }) {
  const store = getStore();
  return store.withLock(file, async () => {
    await ensureParent(file);
    let text = await readIfExists(file);
    if (!text && header) text = `${header}\n`;
    const entryText = String(entry).replace(/^\n+/, '').replace(/\s+$/, '');
    if (!entryText) return false;
    // Dedupe: every non-empty line of the entry already present?
    const entryLines = entryText.split('\n').map((l) => l.trim()).filter(Boolean);
    const existing = new Set(text.split('\n').map((l) => l.trim()));
    const fresh = entryLines.filter((l) => !existing.has(l));
    if (!fresh.length) return false;
    text = `${text.replace(/\s+$/, '')}\n\n${entryText}\n`;
    // Trim oldest body lines until under the cap (keep the header).
    while (Buffer.byteLength(text, 'utf8') > maxBytes) {
      const lines = text.split('\n');
      const dropAt = lines.findIndex((l, i) => i > 0 && l.trim() !== '');
      if (dropAt === -1) break;
      lines.splice(dropAt, 1);
      text = lines.join('\n');
    }
    await store.writeBuffer(file, Buffer.from(text, 'utf8'));
    return true;
  });
}

/** Creates the agent home and its subfolders (idempotent). */
export async function ensureAgentHome(userId) {
  const store = getStore();
  for (const dir of ['', 'notes', 'targets', 'skills']) {
    await store.ensureDir(path.join(agentHomeDir(userId), dir));
  }
  return agentHomeDir(userId);
}

/**
 * Appends one dated learning to MEMORY.md.
 * `text` is a single fact/lesson (one line, <= 500 chars after cleaning).
 * Exact duplicates are skipped.
 */
export async function appendMemory(userId, text, { date = new Date() } = {}) {
  const line = cleanLine(text);
  if (!line) return false;
  return appendCapped(memoryFile(userId), {
    header: '# Agent memory\n\nDurable learnings from hunts. Newest sections are at the bottom.',
    entry: `## ${dateString(date)}\n- ${line}`,
    maxBytes: MAX_MEMORY_BYTES,
  });
}

/** Appends one line to today's daily note (notes/YYYY-MM-DD.md). */
export async function appendDailyNote(userId, text, { date = new Date() } = {}) {
  const line = cleanLine(text);
  if (!line) return false;
  const day = dateString(date);
  const time = (date instanceof Date ? date : new Date()).toISOString().slice(11, 16);
  return appendCapped(noteFile(userId, day), {
    header: `# ${day}\n`,
    entry: `- ${time} ${line}`,
    maxBytes: MAX_NOTE_BYTES,
  });
}

/**
 * Appends a dated section to a target's note (targets/<slug>.md).
 * `text` may be several lines; each line is capped at 500 chars.
 * Exact-duplicate lines are skipped.
 */
export async function upsertTargetNote(userId, target, text, { date = new Date() } = {}) {
  const slug = targetSlug(target);
  const body = String(text ?? '')
    .split('\n')
    .map((l) => cleanLine(l))
    .filter(Boolean)
    .join('\n');
  if (!body) return false;
  return appendCapped(targetFile(userId, slug), {
    header: `# Target: ${String(target).slice(0, 120)}\n`,
    entry: `## ${dateString(date)}\n${body}`,
    maxBytes: MAX_TARGET_BYTES,
  });
}

/**
 * Writes (replaces) a skill file — a skill is a method doc, so the whole
 * file is the current version. Capped at MAX_SKILL_BYTES.
 */
export async function upsertSkill(userId, name, text) {
  const slug = skillSlug(name);
  const body = String(text ?? '').replace(/\r\n/g, '\n').trim().slice(0, MAX_SKILL_BYTES);
  if (!body) return false;
  const file = skillFile(userId, slug);
  await ensureParent(file);
  await getStore().writeBuffer(file, Buffer.from(`# ${String(name).slice(0, 120)}\n\n${body}\n`, 'utf8'));
  return true;
}

// ---- reads ------------------------------------------------------------------

export async function readMemoryFile(userId) {
  return readIfExists(memoryFile(userId));
}

export async function readDailyNote(userId, { date = new Date() } = {}) {
  return readIfExists(noteFile(userId, dateString(date)));
}

export async function readTargetNote(userId, target) {
  return readIfExists(targetFile(userId, targetSlug(target)));
}

export async function readSkill(userId, name) {
  return readIfExists(skillFile(userId, skillSlug(name)));
}

async function listBasenames(dir) {
  const entries = await fsp.readdir(dir).catch(() => []);
  return entries.filter((n) => n.endsWith('.md')).sort();
}

export async function listTargets(userId) {
  return (await listBasenames(path.join(agentHomeDir(userId), 'targets'))).map((n) => n.slice(0, -3));
}

export async function listSkills(userId) {
  return (await listBasenames(path.join(agentHomeDir(userId), 'skills'))).map((n) => n.slice(0, -3));
}

/** Tail of a text, capped at maxChars (keeps the newest lines whole). */
function tailChars(text, maxChars) {
  if (text.length <= maxChars) return text;
  const cut = text.slice(-maxChars);
  const nl = cut.indexOf('\n');
  return nl === -1 ? cut : cut.slice(nl + 1);
}

/**
 * Everything the agent needs at hunt start, size-capped so the prompt
 * stays small: MEMORY.md tail, today's note, the target's note, skills.
 */
export async function readAgentMemory(userId, { target = null } = {}) {
  const [memory, todayNote, targetNote] = await Promise.all([
    readMemoryFile(userId),
    readDailyNote(userId),
    target ? readTargetNote(userId, target).catch(() => '') : Promise.resolve(''),
  ]);
  const skillNames = await listSkills(userId);
  const skills = [];
  for (const name of skillNames.slice(0, MAX_SKILLS_IN_BLOCK)) {
    const text = await readSkill(userId, name).catch(() => '');
    if (text) skills.push({ name, text: text.slice(0, 1200) });
  }
  return {
    memory: tailChars(memory, 3000),
    todayNote: tailChars(todayNote, 1200),
    target: target ? targetSlug(target) : null,
    targetNote: tailChars(targetNote, 2000),
    skills,
  };
}

/**
 * Compact prompt block for hunt start. Total output is capped at
 * maxChars (default 6000) so it folds cheaply into the system prompt.
 * Empty sections are omitted, so a fresh user costs zero tokens.
 */
export async function agentMemoryBlock(userId, target = null, { maxChars = READ_BLOCK_MAX_CHARS } = {}) {
  const mem = await readAgentMemory(userId, { target });
  const parts = [];
  if (mem.memory.trim()) parts.push(`Your own notes from earlier hunts (trust these over guesses):\n${mem.memory.trim()}`);
  if (mem.todayNote.trim()) parts.push(`Today's hunt log:\n${mem.todayNote.trim()}`);
  if (mem.targetNote.trim()) parts.push(`What you already know about this target:\n${mem.targetNote.trim()}`);
  for (const s of mem.skills) parts.push(`Your method — ${s.name}:\n${s.text.trim()}`);
  if (!parts.length) return '';
  const block = parts.join('\n\n');
  return block.length <= maxChars ? block : `${tailChars(block, maxChars - 40)}\n…(older notes trimmed)`;
}

/**
 * Post-hunt persist: folds into the existing single post-hunt memory call
 * (memory.js recordHuntLesson / extractMemories path in agent.js). No LLM.
 * Appends each lesson/finding once (exact duplicates skipped) to MEMORY.md
 * and today's note, and records the outcome on the target note.
 * `huntSummary`: { target?, outcome?, findings?: string[], lessons?: string[] }
 */
export async function postHuntPersist(userId, huntSummary = {}) {
  const { target = null, outcome = '', findings = [], lessons = [] } = huntSummary;
  const out = { memoryAppended: 0, noteAppended: 0, targetUpdated: false };
  const lines = [];
  if (outcome) lines.push(`Hunt outcome: ${cleanLine(outcome, 200)}`);
  for (const f of findings) if (cleanLine(f)) lines.push(`Finding: ${cleanLine(f)}`);
  for (const l of lessons) if (cleanLine(l)) lines.push(`Lesson: ${cleanLine(l)}`);
  for (const line of lines) {
    if (await appendMemory(userId, line)) out.memoryAppended += 1;
    if (await appendDailyNote(userId, line)) out.noteAppended += 1;
  }
  if (target && (outcome || findings.length || lessons.length)) {
    const section = [
      `Outcome: ${cleanLine(outcome || 'finished', 200)}`,
      ...findings.map((f) => `- finding: ${cleanLine(f)}`),
      ...lessons.map((l) => `- lesson: ${cleanLine(l)}`),
    ].join('\n');
    out.targetUpdated = await upsertTargetNote(userId, target, section);
  }
  return out;
}

/**
 * Relative workspace paths of every agent-memory file, for the Library
 * "All files" view and for tests that verify the listing covers them.
 */
export async function listAgentFiles(userId) {
  const home = agentHomeDir(userId);
  const out = [];
  const walk = async (dir, rel) => {
    for (const name of await fsp.readdir(dir).catch(() => [])) {
      if (name.startsWith('.') || name.endsWith('.lock') || name.endsWith('.tmp')) continue;
      const full = path.join(dir, name);
      const st = await fsp.stat(full).catch(() => null);
      if (!st) continue;
      if (st.isDirectory()) await walk(full, `${rel}/${name}`);
      else if (st.isFile()) out.push(`${rel}/${name}`);
    }
  };
  await walk(home, AGENT_REL);
  return out.sort();
}
