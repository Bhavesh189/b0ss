import { createContext, useCallback, useContext, useMemo } from 'react';
import { LIMITS } from '../config/app';
import { usePagedList } from '../hooks/usePagedList';
import { api } from '../services';
import { useAuth } from './AuthContext';

const ChatsContext = createContext(null);

// The chat list shared by the sidebar, the command palette and the chat screen
export function ChatsProvider({ children }) {
  const { status: authStatus } = useAuth();
  // Don't fetch the hunt list before sign-in: /chats would 401 and Chrome logs
  // every failed fetch as a console error on the login page. Reloads when the
  // auth status changes, so sign-in loads the list and sign-out clears it.
  const list = usePagedList(
    (page) => (authStatus === 'signed-in' ? api.chats.list({ ...page, limit: LIMITS.sidebarChats }) : Promise.resolve({ items: [], nextCursor: null })),
    [authStatus],
  );
  const { setItems } = list;

  // Insert or update a chat and move it to the top
  const upsert = useCallback(
    (chat) => setItems((items) => [chat, ...items.filter((item) => item.id !== chat.id)]),
    [setItems],
  );

  const create = useCallback(
    async (fields) => {
      const chat = await api.chats.create(fields);
      upsert(chat);
      return chat;
    },
    [upsert],
  );

  const rename = useCallback(
    async (chatId, title) => {
      const chat = await api.chats.rename(chatId, title);
      setItems((items) => items.map((item) => (item.id === chatId ? chat : item)));
      return chat;
    },
    [setItems],
  );

  const remove = useCallback(
    async (chatId) => {
      await api.chats.remove(chatId);
      setItems((items) => items.filter((item) => item.id !== chatId));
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
