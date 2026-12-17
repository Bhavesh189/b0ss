import { quoteOf } from '../../features/chat/replyTo';
import { ApiError } from '../http/errors';
import { pickReply } from './fixtures/replies';
import { suggestions } from './fixtures/suggestions';
import { clone, delay, mockId, paginate } from './utils';
import { db, sortByNewest } from './db';
import { env } from '../../config/env';

const TOKEN_DELAY_MS = 24;
const TITLE_LENGTH = 40;

function findChat(chatId) {
  const chat = db.chats.find((item) => item.id === chatId);
  if (!chat) throw new ApiError({ code: 'not_found', status: 404, message: 'Chat not found' });
  return chat;
}

function messagesOf(chatId) {
  db.messages[chatId] ??= [];
  return db.messages[chatId];
}

function attachmentsFor(ids = []) {
  return db.files
    .filter((file) => ids.includes(file.id))
    .map(({ id, name, size, mimeType, url }) => ({ id, name, size, mimeType, url }));
}

// Streams a canned reply word by word, the same events the real API sends
async function streamAssistantReply(chat, promptText, { onEvent, signal }) {
  const reply = pickReply(promptText);
  const message = { id: mockId('msg'), role: 'assistant', content: '', feedback: null, createdAt: new Date().toISOString() };

  // A couple of `status` steps so the avatar panel's step list can be seen in dev
  onEvent({ type: 'status', state: 'thinking', label: 'Reading your message', action: 'think' });
  await delay(500, signal);
  onEvent({ type: 'status', state: 'recon', label: 'Checking the scope', action: 'get_program_scope' });
  await delay(700, signal);
  for (const piece of reply.split(/(\s+)/)) {
    await delay(TOKEN_DELAY_MS, signal);
    message.content += piece;
    onEvent({ type: 'delta', text: piece });
  }

  messagesOf(chat.id).push(message);
  chat.preview = reply.replace(/[#*`]/g, '').slice(0, 60);
  chat.updatedAt = message.createdAt;
  onEvent({ type: 'done', message: clone(message), chat: clone(chat) });
}

export const mockChatsApi = {
  async list(options) {
    await delay(150);
    return clone(paginate(sortByNewest(db.chats), options));
  },

  async get(chatId) {
    await delay(100);
    return clone(findChat(chatId));
  },

  async create({ title } = {}) {
    await delay(150);
    const now = new Date().toISOString();
    const chat = { id: mockId('chat'), title: title || '', preview: '', createdAt: now, updatedAt: now };
    db.chats.unshift(chat);
    return clone(chat);
  },

  async rename(chatId, title) {
    await delay(150);
    const chat = findChat(chatId);
    chat.title = title;
    return clone(chat);
  },

  async remove(chatId) {
    await delay(150);
    findChat(chatId);
    db.chats = db.chats.filter((chat) => chat.id !== chatId);
    delete db.messages[chatId];
  },

  // Newest page first; each page is in chronological order
  async listMessages(chatId, { cursor, limit = 50 } = {}) {
    await delay(200);
    findChat(chatId);
    const all = messagesOf(chatId);
    const end = cursor ? Number(cursor) : all.length;
    const start = Math.max(0, end - limit);
    return clone({ items: all.slice(start, end), nextCursor: start > 0 ? String(start) : null });
  },

  // Mock: no running turn to fold into; just store the message.
  async queueMessage(chatId, { content, replyToId }) {
    const message = { id: `msg_${Math.random().toString(36).slice(2, 10)}`, role: 'user', content, attachments: [], createdAt: new Date().toISOString(), ...mockReplyTo(chatId, replyToId) };
    findChat(chatId).messages?.push?.(message);
    return clone({ message, folded: true });
  },

  async sendMessage(chatId, { content, attachmentIds = [], editOf, replyToId }, { onEvent, signal }) {
    const chat = findChat(chatId);
    // Dev-only: preview the recharge card (VITE_MOCK_RECHARGE=ar|hi|en...).
    if (import.meta.env.DEV && import.meta.env.VITE_MOCK_RECHARGE) {
      const language = import.meta.env.VITE_MOCK_RECHARGE;
      const text = language === 'ar'
        ? 'تم استخدام رسالتكم المجانية. لمواصلة استخدام B0SS، يُرجى إعادة شحن محفظتكم. شكرًا لاختياركم B0SS.'
        : 'Your free message has been used. To continue using B0SS, please recharge your wallet. Thank you for choosing B0SS.';
      throw new ApiError({ code: 'recharge_required', status: 402, message: text, details: { variant: 'free', language, dir: language === 'ar' ? 'rtl' : 'ltr', text, action: 'recharge' } });
    }
    const messages = messagesOf(chatId);

    // Editing a message drops it and everything after it, then re-asks
    if (editOf) {
      const index = messages.findIndex((message) => message.id === editOf);
      if (index !== -1) messages.splice(index);
    }

    const userMessage = {
      id: mockId('msg'),
      role: 'user',
      content,
      attachments: attachmentsFor(attachmentIds),
      createdAt: new Date().toISOString(),
      ...mockReplyTo(chatId, replyToId),
    };
    messages.push(userMessage);
    if (!chat.title) chat.title = content.slice(0, TITLE_LENGTH);

    await delay(80, signal);
    onEvent({ type: 'user_message', message: clone(userMessage) });
    await streamAssistantReply(chat, content, { onEvent, signal });
  },

  async regenerate(chatId, messageId, { onEvent, signal }) {
    const chat = findChat(chatId);
    const messages = messagesOf(chatId);
    const index = messages.findIndex((message) => message.id === messageId);
    if (index !== -1) messages.splice(index);

    const lastUserMessage = [...messages].reverse().find((message) => message.role === 'user');
    await streamAssistantReply(chat, lastUserMessage?.content ?? '', { onEvent, signal });
  },

  // The local mock has no background jobs: nothing to replay or cancel
  async events() {},
  async cancel() {},
  async supervisor() { return null; },
  async huntLog() { return { entries: [] }; },
  async pause() { return { ok: true, action: 'pause' }; },
  async resume() { return { ok: true, action: 'resume' }; },
  async stop() { return { ok: true, action: 'stop' }; },
  async huntOptions(_chatId, options) { return { ok: true, options }; },
  // Cycle 25/26: no hunt actions/recovery in local dev — honest empty.
  async huntAction() { return { ok: false, reason: 'not available in local dev' }; },
  async confirmToken() { return { ok: false, reason: 'not available in local dev' }; },
  async recovery() { return { quarantined: 0, items: [] }; },
  async recoveryAction() { return { ok: false, reason: 'not available in local dev' }; },
  async huntLeads() { return { items: [] }; },
  async huntFindings() { return { items: [] }; },
  async scopeNext() { return null; },
  async setScopeNext() { return { ok: false, reason: 'not available in local dev' }; },
  // Steps come live from the streamed `status` events; nothing stored here
  async steps() {
    return { items: [], running: false };
  },

  async setFeedback(chatId, messageId, value) {
    await delay(100);
    const message = messagesOf(chatId).find((item) => item.id === messageId);
    if (message) message.feedback = value;
    return { ok: true };
  },

  async setReaction(chatId, messageId, emoji) {
    await delay(80);
    const message = messagesOf(chatId).find((item) => item.id === messageId);
    if (!message) return { ok: true, reactions: { user: null, agent: null } };
    message.reactions = { user: null, agent: null, ...message.reactions, user: emoji };
    return { ok: true, reactions: message.reactions };
  },

  async deleteMessage(chatId, messageId) {
    await delay(80);
    const list = messagesOf(chatId);
    const at = list.findIndex((item) => item.id === messageId && item.role === 'user');
    if (at !== -1) list.splice(at, 1);
  },

  async getSuggestions() {
    await delay(100);
    return env.mockSeed ? [...suggestions] : [];
  },
};

/** Like the server: the quote comes from the stored message (unknown id → no quote in the mock). */
function mockReplyTo(chatId, replyToId) {
  const quoted = replyToId && messagesOf(chatId).find((message) => message.id === replyToId);
  return quoted ? { replyTo: quoteOf(quoted) } : {};
}
