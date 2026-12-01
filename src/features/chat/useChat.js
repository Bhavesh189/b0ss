import { useCallback, useEffect, useRef, useState } from 'react';
import { useChats } from '../../context/ChatsContext';
import { api, ApiError } from '../../services';
import { clientId } from '../../utils/format';
import { isAbortError } from '../../utils/errors';
import { takeFirstMessage } from './outbox';

const HISTORY_PAGE_SIZE = 50;

/*
  Everything one chat screen needs: its messages, the streaming reply and
  the actions on them. status: 'loading' | 'ready' | 'error' | 'not_found'
*/
export function useChat(chatId) {
  const chats = useChats();
  const { upsert } = chats;

  const [chat, setChat] = useState(null);
  const [messages, setMessages] = useState([]);
  const [status, setStatus] = useState('loading');
  const [loadError, setLoadError] = useState(null);
  const [historyCursor, setHistoryCursor] = useState(null);
  const [isReplying, setIsReplying] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const streamRef = useRef(null); // { chatId, controller }
  const activeChatId = useRef(chatId);
  const isMounted = useRef(false);
  activeChatId.current = chatId;

  const patchMessage = useCallback(
    (id, update) => setMessages((current) => current.map((message) => (message.id === id ? { ...message, ...update(message) } : message))),
    [],
  );

  // Runs one streaming request and keeps the placeholder reply in sync with it
  const streamReply = useCallback(
    async (request, { replyId, userTempId }) => {
      const controller = new AbortController();
      streamRef.current = { chatId, controller };
      setIsReplying(true);

      const onEvent = (event) => {
        if (event.type === 'user_message' && userTempId) {
          setMessages((current) => current.map((message) => (message.id === userTempId ? event.message : message)));
        } else if (event.type === 'delta') {
          patchMessage(replyId, (message) => ({ content: message.content + event.text }));
        } else if (event.type === 'done') {
          setMessages((current) => current.map((message) => (message.id === replyId ? event.message : message)));
          if (event.chat) {
            upsert(event.chat);
            setChat(event.chat);
          }
        } else if (event.type === 'error') {
          throw new ApiError(event.error ?? {});
        }
      };

      try {
        await request({ onEvent, signal: controller.signal });
      } catch (error) {
        if (isAbortError(error)) {
          // Keep whatever was streamed so far; drop the bubble if nothing arrived
          setMessages((current) =>
            current
              .filter((message) => !(message.id === replyId && !message.content))
              .map((message) => (message.id === replyId ? { ...message, isStreaming: false } : message)),
          );
        } else {
          patchMessage(replyId, () => ({ isStreaming: false, error }));
        }
      } finally {
        if (streamRef.current?.controller === controller) streamRef.current = null;
        setIsReplying(false);
      }
    },
    [chatId, patchMessage, upsert],
  );

  const placeholderReply = () => ({
    id: clientId('reply'),
    role: 'assistant',
    content: '',
    createdAt: new Date().toISOString(),
    isStreaming: true,
  });

  const sendInternal = useCallback(
    ({ content, attachments = [], editOf }) => {
      const userMessage = { id: clientId('user'), role: 'user', content, attachments, createdAt: new Date().toISOString(), isPending: true };
      const reply = placeholderReply();
      setMessages((current) => [...current, userMessage, reply]);

      return streamReply(
        (options) => api.chats.sendMessage(chatId, { content, attachmentIds: attachments.map((file) => file.id), editOf }, options),
        { replyId: reply.id, userTempId: userMessage.id },
      );
    },
    [chatId, streamReply],
  );

  // Load the chat and its latest messages (or start with a queued first message)
  useEffect(() => {
    const firstMessage = takeFirstMessage(chatId);
    if (firstMessage) {
      setChat(chats.items.find((item) => item.id === chatId) ?? { id: chatId, title: '' });
      setMessages([]);
      setStatus('ready');
      sendInternal(firstMessage);
      return undefined;
    }
    // React re-runs effects in dev; don't reload over a reply that is streaming
    if (streamRef.current?.chatId === chatId) return undefined;

    let isActive = true;
    setStatus('loading');
    setLoadError(null);

    Promise.all([api.chats.get(chatId), api.chats.listMessages(chatId, { limit: HISTORY_PAGE_SIZE })])
      .then(([loadedChat, page]) => {
        if (!isActive) return;
        setChat(loadedChat);
        setMessages(page.items);
        setHistoryCursor(page.nextCursor);
        setStatus('ready');
      })
      .catch((error) => {
        if (!isActive) return;
        setLoadError(error);
        setStatus(error.code === 'not_found' ? 'not_found' : 'error');
      });

    return () => {
      isActive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId, reloadKey]);

  // Stop the reply when leaving the chat. The check is deferred a tick so the
  // dev-only StrictMode remount doesn't cancel a reply that just started.
  useEffect(() => {
    isMounted.current = true;
    const leavingChatId = chatId;
    return () => {
      isMounted.current = false;
      setTimeout(() => {
        const stream = streamRef.current;
        if (stream?.chatId === leavingChatId && (!isMounted.current || activeChatId.current !== leavingChatId)) {
          stream.controller.abort();
        }
      }, 0);
    };
  }, [chatId]);

  const send = useCallback((payload) => sendInternal(payload), [sendInternal]);

  const stop = useCallback(() => streamRef.current?.controller.abort(), []);

  const editAndResend = useCallback(
    (messageId, content) => {
      const index = messages.findIndex((message) => message.id === messageId);
      if (index === -1) return;
      const original = messages[index];
      setMessages((current) => current.slice(0, index));
      sendInternal({ content, attachments: original.attachments, editOf: original.isPending ? undefined : messageId });
    },
    [messages, sendInternal],
  );

  const regenerate = useCallback(
    (messageId) => {
      const index = messages.findIndex((message) => message.id === messageId);
      if (index === -1) return;
      const failed = messages[index];

      // A reply that failed before the server saved it is retried as a fresh send
      if (failed.error || failed.id.startsWith('reply_')) {
        const userMessage = messages[index - 1];
        if (!userMessage) return;
        setMessages((current) => current.slice(0, index - 1));
        sendInternal({
          content: userMessage.content,
          attachments: userMessage.attachments,
          editOf: userMessage.isPending ? undefined : userMessage.id,
        });
        return;
      }

      const reply = placeholderReply();
      setMessages((current) => [...current.slice(0, index), reply]);
      streamReply((options) => api.chats.regenerate(chatId, messageId, options), { replyId: reply.id });
    },
    [chatId, messages, sendInternal, streamReply],
  );

  const setFeedback = useCallback(
    (messageId, value) => {
      patchMessage(messageId, () => ({ feedback: value }));
      api.chats.setFeedback(chatId, messageId, value).catch(() => {});
    },
    [chatId, patchMessage],
  );

  const loadEarlier = useCallback(async () => {
    if (!historyCursor) return;
    const page = await api.chats.listMessages(chatId, { cursor: historyCursor, limit: HISTORY_PAGE_SIZE });
    setMessages((current) => [...page.items, ...current]);
    setHistoryCursor(page.nextCursor);
  }, [chatId, historyCursor]);

  return {
    chat,
    messages,
    status,
    loadError,
    isReplying,
    hasEarlier: Boolean(historyCursor),
    send,
    stop,
    editAndResend,
    regenerate,
    setFeedback,
    loadEarlier,
    reload: () => setReloadKey((key) => key + 1),
  };
}
