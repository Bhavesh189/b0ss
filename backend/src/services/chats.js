/**
 * Hunts (the API calls them chats) and their messages.
 *
 * The chat index lives in the per-user `chats` collection; each hunt's messages
 * in hunts/<chatId>/messages.json; its streamed events in hunts/<chatId>/events.jsonl.
 */
import { errors } from '../lib/errors.js';
import { id } from '../lib/crypto.js';
import { pageArray, newestFirst, oldestFirst, parseLimit, decodeIndexCursor, encodeCursor, isoOrNull, cursorDateKey } from '../lib/pagination.js';
import { userData, huntDir, getStore } from '../storage/userData.js';
import { attachmentWithUrl } from './files.js';
import { isPathAttachment, toPathAttachment } from './messageFiles.js';
import { publishUserEvent } from './userEvents.js';

const strCap = (v, cap) => (typeof v === 'string' ? v.slice(0, cap) : '');

/**
 * A hunt row is a link: only a safe-segment id (the shape id('chat') mints,
 * the route param accepts and the frontend keeps) may leave the backend.
 * cleanItems keeps any non-empty string id, so a legacy/imported/torn row
 * could otherwise emit a path-like id to clients and embed an oversized id
 * in the listChats cursor until page 2 exceeded the decode cap and threw.
 */
const SAFE_CHAT_ID = /^[A-Za-z0-9_-]{1,80}$/;
export const isSafeChatId = (v) => typeof v === 'string' && SAFE_CHAT_ID.test(v);

export function toChat(c) {
  if (!c || typeof c !== 'object' || !isSafeChatId(c.id)) return null;
  // Junk title/preview (legacy/imported/torn row) read as empty, capped at
  // the create/preview limits — never an object reaching React as a child.
  return { id: c.id, title: strCap(c.title, 200), preview: strCap(c.preview, 120), createdAt: isoOrNull(c.createdAt), updatedAt: isoOrNull(c.updatedAt) };
}

/**
 * Emoji reactions. One per side per message: the user reacts to B0SS's
 * replies, B0SS (rarely) reacts to the user's messages. Anything outside this
 * set is rejected, so the UI only ever has to render these.
 */
export const REACTION_EMOJI = Object.freeze(['👍', '❤️', '😂', '😮', '🙏', '🔥', '👀', '✅']);

/** Reaction notes queued for the next agent turn are capped (the newest win). */
const MAX_REACTION_NOTES = 3;

const reactionsOf = (m) => ({ user: m.reactions?.user ?? null, agent: m.reactions?.agent ?? null });

export function toMessage(userId, m) {
  const out = { id: m.id, role: m.role, content: m.content, feedback: m.feedback ?? null, reactions: reactionsOf(m), createdAt: m.createdAt };
  // Library uploads (id + signed url) or files B0SS wrote in its workspace (path only, see messageFiles.js)
  if (m.attachments?.length) out.attachments = m.attachments.map((a) => (isPathAttachment(a) ? toPathAttachment(a) : attachmentWithUrl(userId, a)));
  else if (m.role === 'user') out.attachments = [];
  if (m.choices?.length) out.choices = m.choices.map((c) => ({ id: c.id, label: c.label, reply: c.reply }));
  if (m.replyTo) out.replyTo = { messageId: m.replyTo.messageId, role: m.replyTo.role, snippet: m.replyTo.snippet };
  // The call's spoken line id: the client matches a saved assistant copy
  // to the line it already typed live by lineId, not by text prefix.
  if (m.meta?.lineId) out.lineId = m.meta.lineId;
  // Post-call summary marker: kind-based, so the client chip never
  // depends on matching the summary text (language/wording changes).
  if (m.meta?.kind === 'call_summary') out.kind = 'call_summary';
  // B0SS's predefined (zero-token) replies: the recharge card and the blocked
  // notice both draw from this, so a reload shows the same exchange.
  if (m.notice?.kind === 'recharge' || m.notice?.kind === 'blocked') out.notice = { kind: m.notice.kind, variant: m.notice.variant, language: m.notice.language, dir: m.notice.dir, text: m.notice.text, action: m.notice.action, reason: m.notice.reason, needsGoogle: Boolean(m.notice.needsGoogle), needsAccount: Boolean(m.notice.needsAccount) };
  return out;
}

/** Longest quoted snippet stored on a reply (characters, ellipsis included). */
export const REPLY_SNIPPET_CHARS = 160;

/** One line of a message for a quote: whitespace collapsed, cut to `max` chars with an ellipsis. */
export function replySnippet(text, max = REPLY_SNIPPET_CHARS) {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

/**
 * The quote for a reply, built from the REAL stored message (a client
 * snippet is never trusted). The quoted message must be in this hunt — and,
 * for an edit, before the edited message (everything from it is removed).
 * Throws 400 otherwise. Returns { messageId, role, snippet }.
 */
export async function resolveReplyTo(userId, chatId, messageId, { beforeId = null } = {}) {
  const all = await userData(userId).messages(chatId).all();
  const at = all.findIndex((m) => m.id === messageId);
  const limit = beforeId ? all.findIndex((m) => m.id === beforeId) : -1;
  if (at === -1 || (limit !== -1 && at >= limit)) throw errors.validation('That message is not in this hunt', { field: 'replyToId' });
  const quoted = all[at];
  return { messageId: quoted.id, role: quoted.role, snippet: replySnippet(quoted.content) };
}

/** The short line put before a reply in the agent's context (kept short to save tokens). */
export function replyContextNote(replyTo) {
  const who = replyTo.role === 'assistant' ? 'your' : 'their own';
  return `[The user is replying to ${who} earlier message: "${replyTo.snippet}"]`;
}

/** A user message as the agent sees it: with the quoted message in front when it is a reply. */
export function userTurnContent(m) {
  return m.replyTo ? `${replyContextNote(m.replyTo)}\n${m.content}` : m.content;
}

export async function listChats(userId, { cursor, limit }) {
  // Junk-id rows never page: filtering after paging would shrink pages and
  // let a junk id into the cursor key.
  const items = (await userData(userId).chats.all()).filter((c) => isSafeChatId(c?.id));
  // Junk updatedAt falls back to a real createdAt; fully junk dates page
  // last via the epoch sentinel instead of pinning the chat on top.
  const key = (c) => cursorDateKey(isoOrNull(c.updatedAt) ?? c.createdAt, c.id);
  items.sort((a, b) => newestFirst(key(a), key(b)));
  const page = pageArray(items, { cursor, limit: parseLimit(limit), keyOf: key, compare: newestFirst });
  return { items: page.items.map(toChat), nextCursor: page.nextCursor };
}

export async function createChat(userId, { title } = {}) {
  const now = new Date().toISOString();
  const chat = { id: id('chat'), title: title ?? '', preview: '', createdAt: now, updatedAt: now };
  await userData(userId).chats.insert(chat);
  await publishUserEvent(userId, 'chat_created', { chat: toChat(chat) });
  return toChat(chat);
}

export async function getChatRecord(userId, chatId) {
  const chat = await userData(userId).chats.get(chatId);
  if (!chat) throw errors.notFound('Hunt');
  return chat;
}

export async function renameChat(userId, chatId, title) {
  // An unaddressable (junk-id) row reads as not found, never emitted.
  if (!isSafeChatId(chatId)) throw errors.notFound('Hunt');
  const chat = await userData(userId).chats.patch(chatId, { title, updatedAt: new Date().toISOString() });
  if (!chat) throw errors.notFound('Hunt');
  await publishUserEvent(userId, 'chat_updated', { chat: toChat(chat) });
  return toChat(chat);
}

export async function touchChat(userId, chatId, changes = {}) {
  if (!isSafeChatId(chatId)) return null;
  const chat = await userData(userId).chats.patch(chatId, { ...changes, updatedAt: new Date().toISOString() });
  if (chat) await publishUserEvent(userId, 'chat_updated', { chat: toChat(chat) });
  return chat ? toChat(chat) : null;
}

export async function deleteChat(userId, chatId) {
  await getChatRecord(userId, chatId);
  await userData(userId).chats.remove(chatId);
  await getStore().remove(huntDir(userId, chatId));
  // The hunt's verified public-program scope + binding go with it
  for (const collection of [userData(userId).huntScopes, userData(userId).huntBindings]) {
    await collection.update((items) => {
      const i = items.findIndex((x) => x.id === String(chatId));
      if (i !== -1) items.splice(i, 1);
    });
  }
  await publishUserEvent(userId, 'chat_deleted', { chatId });
}

/**
 * Pages backwards from the newest message; each page is chronological and
 * `nextCursor` points at the older page.
 */
export async function listMessages(userId, chatId, { cursor, limit }) {
  await getChatRecord(userId, chatId);
  const all = await userData(userId).messages(chatId).all();
  const n = parseLimit(limit, 50);
  const before = decodeIndexCursor(cursor); // index (exclusive) to page back from
  const end = before === null ? all.length : Math.min(before, all.length);
  const start = Math.max(0, end - n);
  return {
    items: all.slice(start, end).map((m) => toMessage(userId, m)),
    nextCursor: start > 0 ? encodeCursor(start) : null,
  };
}

export async function allMessages(userId, chatId) {
  return userData(userId).messages(chatId).all();
}

export async function addMessage(userId, chatId, { role, content, attachments, meta, replyTo, notice, choices }, { before = null } = {}) {
  const msg = { id: id('msg'), role, content, attachments: attachments ?? [], feedback: null, reactions: { user: null, agent: null }, createdAt: new Date().toISOString(), ...(replyTo ? { replyTo } : {}), ...(meta ? { meta } : {}), ...(notice ? { notice } : {}), ...(cleanChoices(choices) ? { choices: cleanChoices(choices) } : {}) };
  if (before) {
    // A reply bubble that was on screen BEFORE messages the user typed while
    // it streamed: it goes above them, so a reload shows the same order.
    await userData(userId).messages(chatId).update((items) => {
      const at = items.findIndex((m) => m.id === before);
      if (at === -1) items.push(msg);
      else {
        msg.createdAt = new Date(Date.parse(items[at].createdAt) - 1).toISOString();
        items.splice(at, 0, msg);
      }
    });
  } else await userData(userId).messages(chatId).insert(msg);
  await publishUserEvent(userId, 'message_added', { chatId, message: toMessage(userId, msg) });
  return msg;
}

/** Deletes a message and everything after it (edit / regenerate). Returns the remaining list. */
export async function truncateFrom(userId, chatId, messageId) {
  const result = await userData(userId)
    .messages(chatId)
    .update((items) => {
      const i = items.findIndex((m) => m.id === messageId);
      if (i === -1) throw errors.notFound('Message');
      const removed = items.splice(i);
      return { removed, remaining: structuredClone(items) };
    });
  // Other devices drop the removed messages (edit / regenerate).
  await publishUserEvent(userId, 'messages_truncated', { chatId, fromMessageId: messageId });
  return result;
}

/**
 * Deletes ONE of the user's own messages (message menu → Delete). B0SS's
 * replies stay; only user-written messages can be removed this way. Other
 * devices drop it via the `message_deleted` live-sync event.
 */
export async function deleteUserMessage(userId, chatId, messageId) {
  await getChatRecord(userId, chatId);
  await userData(userId)
    .messages(chatId)
    .update((items) => {
      const i = items.findIndex((m) => m.id === messageId);
      if (i === -1) throw errors.notFound('Message');
      if (items[i].role !== 'user') throw errors.validation('Only your own messages can be deleted', { field: 'messageId' });
      items.splice(i, 1);
    });
  await publishUserEvent(userId, 'message_deleted', { chatId, messageId });
}

/** The chat-list preview: the last message's text, either role — startTurn sets it from the user's message, the reply overwrites it. */
export function previewOf(content) {
  return String(content ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

/**
 * Deletes exactly ONE message, any role: rolling back a voice reply that a
 * newer turn superseded before it was ever spoken (voice.js). Only that
 * message goes — never anything after it. Other devices drop it via the
 * `message_deleted` live-sync event, same as deleteUserMessage.
 *
 * The deleted reply may have been the chat-list preview: it is re-derived
 * from the last remaining message, so the list never shows deleted text.
 * touchChat emits the `chat_updated` event the list already handles.
 */
export async function deleteMessage(userId, chatId, messageId) {
  await getChatRecord(userId, chatId);
  await userData(userId)
    .messages(chatId)
    .update((items) => {
      const i = items.findIndex((m) => m.id === messageId);
      if (i === -1) throw errors.notFound('Message');
      items.splice(i, 1);
    });
  await publishUserEvent(userId, 'message_deleted', { chatId, messageId });
  // Re-derive the preview from what is left (empty when nothing is left).
  const remaining = await userData(userId).messages(chatId).all();
  const last = remaining[remaining.length - 1];
  await touchChat(userId, chatId, { preview: previewOf(last?.content) });
}

/**
 * Puts the files B0SS wrote this turn on one of its replies (when the turn's
 * last bubble was already saved before the files were known). Only assistant
 * messages; the records come from buildMessageAttachments (already checked).
 * Other devices get a `message_updated` live-sync event.
 */
/**
 * Reply buttons under one of B0SS's messages ("Start hunt" / "Not now").
 * Each is { id, label, reply }: tapping it sends `reply` as the user's message.
 */
export function cleanChoices(choices) {
  if (!Array.isArray(choices) || !choices.length) return null;
  const out = choices
    .slice(0, 4)
    .map((c) => ({ id: String(c.id ?? '').slice(0, 32), label: String(c.label ?? '').trim().slice(0, 40), reply: String(c.reply ?? c.label ?? '').trim().slice(0, 300) }))
    .filter((c) => c.id && c.label && c.reply);
  return out.length ? out : null;
}

export async function setMessageChoices(userId, chatId, messageId, choices) {
  const updated = await userData(userId)
    .messages(chatId)
    .update((items) => {
      const item = items.find((m) => m.id === messageId);
      if (!item) throw errors.notFound('Message');
      const clean = cleanChoices(choices);
      if (clean) item.choices = clean;
      return structuredClone(item);
    });
  await publishUserEvent(userId, 'message_updated', { chatId, message: toMessage(userId, updated) });
  return updated;
}

export async function setMessageAttachments(userId, chatId, messageId, attachments) {
  const updated = await userData(userId)
    .messages(chatId)
    .update((items) => {
      const item = items.find((m) => m.id === messageId);
      if (!item) throw errors.notFound('Message');
      if (item.role !== 'assistant') throw errors.validation('Only replies carry agent files', { field: 'messageId' });
      item.attachments = attachments;
      return structuredClone(item);
    });
  await publishUserEvent(userId, 'message_updated', { chatId, message: toMessage(userId, updated) });
  return updated;
}

export async function setFeedback(userId, chatId, messageId, value) {
  await getChatRecord(userId, chatId);
  const updated = await userData(userId).messages(chatId).patch(messageId, { feedback: value });
  if (!updated) throw errors.notFound('Message');
  if (updated.role !== 'assistant') throw errors.validation('Feedback only applies to replies', { field: 'messageId' });
}

/**
 * Sets (or clears, with `null`) one side's reaction on a message.
 * side 'user'  → only on assistant messages (the user reacting to a reply);
 * side 'agent' → only on user messages (B0SS reacting to what the user said).
 * The role is checked before anything is written. Other devices are told via
 * the `message_reaction` live-sync event. Returns { reactions, message }.
 */
async function setReaction(userId, chatId, messageId, side, emoji) {
  if (emoji !== null && !REACTION_EMOJI.includes(emoji)) throw errors.validation('That reaction is not supported', { field: 'emoji' });
  await getChatRecord(userId, chatId);
  const wantedRole = side === 'user' ? 'assistant' : 'user';
  const message = await userData(userId)
    .messages(chatId)
    .update((items) => {
      const m = items.find((x) => x.id === messageId);
      if (!m) throw errors.notFound('Message');
      if (m.role !== wantedRole) {
        throw errors.validation(side === 'user' ? 'You can only react to B0SS replies' : 'B0SS can only react to your messages', { field: 'messageId' });
      }
      m.reactions = { ...reactionsOf(m), [side]: emoji };
      return structuredClone(m);
    });
  const reactions = reactionsOf(message);
  await publishUserEvent(userId, 'message_reaction', { chatId, messageId, reactions });
  return { reactions, message };
}

/**
 * The user reacts to a B0SS reply. Setting a reaction also queues a one-line
 * note for the NEXT agent turn in this hunt (see takeReactionNotes), so B0SS
 * can acknowledge it if that is natural. No extra LLM call is made for it.
 */
export async function setUserReaction(userId, chatId, messageId, emoji) {
  const { reactions, message } = await setReaction(userId, chatId, messageId, 'user', emoji);
  await userData(userId).chats.update((items) => {
    const chat = items.find((c) => c.id === chatId);
    if (!chat) return;
    const notes = (chat.pendingReactionNotes ?? []).filter((n) => n.messageId !== messageId);
    if (emoji) notes.push({ messageId, emoji, excerpt: String(message.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) });
    chat.pendingReactionNotes = notes.slice(-MAX_REACTION_NOTES);
  });
  return reactions;
}

/** B0SS reacts to the user's message (react_to_message tool). */
export async function setAgentReaction(userId, chatId, messageId, emoji) {
  return (await setReaction(userId, chatId, messageId, 'agent', emoji)).reactions;
}

/**
 * Takes (and clears) the reaction notes queued for this hunt, atomically, so
 * each note reaches the agent exactly once. Returns ready-to-use sentences.
 */
export async function takeReactionNotes(userId, chatId) {
  // Cheap read first: most turns have no notes, so don't rewrite the chat index for nothing.
  const current = await userData(userId).chats.get(chatId);
  if (!current?.pendingReactionNotes?.length) return [];
  const notes = await userData(userId).chats.update((items) => {
    const chat = items.find((c) => c.id === chatId);
    if (!chat?.pendingReactionNotes?.length) return [];
    const taken = chat.pendingReactionNotes;
    delete chat.pendingReactionNotes;
    return taken;
  });
  // The excerpt is quoted inside a system-role note: escape it so an
  // earlier reply influenced by target text cannot break out of the
  // quote and pose as a fresh system instruction (Cycle 27 audit).
  const quote = (v) => String(v ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 160);
  return (notes ?? []).map((n) => `The user reacted ${n.emoji} to your earlier message: "${quote(n.excerpt)}".`);
}

/** Keyword search across all hunts — backs the agent's read_past_messages tool. */
export async function searchMessages(userId, { query, chatId, since, until, limit = 20 }) {
  const chats = chatId ? [await getChatRecord(userId, chatId)] : await userData(userId).chats.all();
  const terms = String(query || '')
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 1);
  const hits = [];
  for (const chat of chats) {
    if (!isSafeChatId(chat?.id)) continue;
    const messages = await userData(userId).messages(chat.id).all();
    for (const m of messages) {
      if (typeof m?.content !== 'string') continue;
      if (since && m.createdAt < since) continue;
      if (until && m.createdAt > until) continue;
      const text = m.content.toLowerCase();
      const score = terms.length ? terms.reduce((s, t) => s + (text.includes(t) ? 1 : 0), 0) : 1;
      if (score > 0) hits.push({ chatId: chat.id, chatTitle: strCap(chat.title, 200), id: m.id, role: m.role, createdAt: m.createdAt, content: m.content.slice(0, 1200), score });
    }
  }
  hits.sort((a, b) => b.score - a.score || oldestFirst(b.createdAt, a.createdAt));
  return hits.slice(0, limit);
}
