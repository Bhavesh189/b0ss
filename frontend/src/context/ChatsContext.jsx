import { createContext, useCallback, useContext, useEffect, useMemo } from 'react';
import { LIMITS } from '../config/app';
import { usePagedList } from '../hooks/usePagedList';
import { api } from '../services';
import { onLiveEvent, useLiveSyncConnection } from '../services/liveSync';
import { useAuth } from './AuthContext';
import { chatRow, chatRows, upsertChat, mergeChatUpdate, withChatStatus, withoutChat, replaceChat } from '../features/chat/chatRows';

const ChatsContext = createContext(null);

// The chat list shared by the sidebar, the command palette and the chat screen
export function ChatsProvider({ children }) {
  const { status: authStatus } = useAuth();
  // Don't fetch the hunt list before sign-in: /chats would 401 and Chrome logs
  // every failed fetch as a console error on the login page. Reloads when the
  // auth status changes, so sign-in loads the list and sign-out clears it.
  const list = usePagedList(
    // Rows coerce at the edge (chatRows): a torn page row can never
    // crash the sidebar or turn its id into navigation elsewhere.
    async (page) => {
      if (authStatus !== 'signed-in') return { items: [], nextCursor: null };
      const result = await api.chats.list({ ...page, limit: LIMITS.sidebarChats });
      // A page that is not a page at all stays an error (retry shows),
      // never a silently empty hunt list.
      if (!result || typeof result !== 'object' || !Array.isArray(result.items)) throw new TypeError('Invalid page response');
      return { ...result, items: chatRows(result.items) };
    },
    [authStatus],
  );
  const { setItems, reload } = list;

  // Live sync: one stream per tab once signed in; keep the hunt list current
  // with what this account does on its other devices.
  useLiveSyncConnection(authStatus === 'signed-in');
  useEffect(
    () =>
      onLiveEvent((event) => {
        if (event.type === 'chat_created' && event.chat) {
          setItems((items) => upsertChat(items, event.chat));
        } else if (event.type === 'chat_updated' && event.chat) {
          setItems((items) => mergeChatUpdate(items, event.chat));
        } else if (event.type === 'chat_status' && event.chatId) {
          setItems((items) => withChatStatus(items, event.chatId, event.running));
        } else if (event.type === 'chat_deleted') {
          setItems((items) => withoutChat(items, event.chatId));
        } else if (event.type === 'resync') {
          reload();
        }
      }),
    [setItems, reload],
  );

  // Insert or update a chat and move it to the top
  const upsert = useCallback(
    (chat) => setItems((items) => upsertChat(items, chat)),
    [setItems],
  );

  const create = useCallback(
    async (fields) => {
      const chat = chatRow(await api.chats.create(fields));
      // A junk answer has no hunt to open; fail like a failed create
      // instead of navigating to a path-like id.
      if (!chat) throw new Error('Hunt could not be created');
      upsert(chat);
      return chat;
    },
    [upsert],
  );

  const rename = useCallback(
    async (chatId, title) => {
      const chat = await api.chats.rename(chatId, title);
      setItems((items) => replaceChat(items, chatId, chat));
      return chatRow(chat);
    },
    [setItems],
  );

  const remove = useCallback(
    async (chatId) => {
      await api.chats.remove(chatId);
      setItems((items) => withoutChat(items, chatId));
    },
    [setItems],
  );

  const value = useMemo(() => ({ ...list, upsert, create, rename, remove }), [list, upsert, create, rename, remove]);

  return <ChatsContext.Provider value={value}>{children}</ChatsContext.Provider>;
}

export function useChats() {
  const context = useContext(ChatsContext);
  if (!context) throw new Error('useChats must be used inside <ChatsProvider>');
  return context;
}
