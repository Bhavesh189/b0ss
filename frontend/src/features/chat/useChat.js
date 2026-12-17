import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import { useChats } from '../../context/ChatsContext';
import { api, ApiError } from '../../services';
import { clientId } from '../../utils/format';
import { isAbortError } from '../../utils/errors';
import { applyHuntEvent, finishAvatarRun, loadHuntSteps, resetAvatarSteps, setAvatarActivity, startAvatarRun } from '../avatar';
import { takeFirstMessage } from './outbox';
import { onLiveEvent } from '../../services/liveSync';
import { announceUsageChanged } from '../usage/useTokenUsage';

const emptyReactions = { user: null, agent: null };

const HISTORY_PAGE_SIZE = 50;

/*
  Everything one chat screen needs: its messages, the streaming reply and
  the actions on them. status: 'loading' | 'ready' | 'error' | 'not_found'

  Hunts run on the server. Leaving the screen only detaches from the event
  stream; Stop asks the server to cancel. Re-opening a running hunt resumes
  from the last event sequence number we saw (GET /chats/:id/events?after=).
*/
export function useChat(chatId) {
  const chats = useChats();
  const { upsert } = chats;
  const { user, refreshUser, markNeedsRecharge } = useAuth();
  // Non-admin accounts have a message gate (one free message, then a balance); re-read it after each reply
  const isGated = Boolean(user && !user.isAdmin);

  const [chat, setChat] = useState(null);
  const [messages, setMessages] = useState([]);
  const [status, setStatus] = useState('loading');
  const [loadError, setLoadError] = useState(null);
  const [historyCursor, setHistoryCursor] = useState(null);
  const [isReplying, setIsReplying] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [jobs, setJobs] = useState([]); // progress chips from `tool` events
  const [approvals, setApprovals] = useState([]); // pending approval cards

  const lastSeq = useRef(0);
  // Read the latest messages inside callbacks without re-creating them on every
  // streamed token; that keeps memoised message rows from re-rendering
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const streamRef = useRef(null); // { chatId, controller }
  const activeChatId = useRef(chatId);
  const isMounted = useRef(false);
  activeChatId.current = chatId;

  // Leaving this hunt (other chat, New Hunt) clears the side panel's step log
  // A different hunt opened: its log starts empty (same hunt keeps it)
  useEffect(() => {
    resetAvatarSteps(chatId);
  }, [chatId]);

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
      // Side panel step list: each real step from the server, live
      startAvatarRun(chatId);

      // The bubble the reply streams into. It moves: when the user sends more
      // messages (or a card pauses the hunt) the server closes the bubble
      // (`segment`) and the reply continues in a new one below.
      let currentReplyId = replyId;
      const finishBubble = (message) =>
        setMessages((current) => {
          const exists = message && current.some((item) => item.id === message.id && item.id !== currentReplyId);
          if (!message || exists || !message.content) return current.filter((item) => item.id !== currentReplyId);
          // Keep the bubble's React key (clientKey) so it isn't remounted: a
          // reply still typing itself out carries on instead of jumping to the end.
          return current.map((item) => (item.id === currentReplyId ? { ...message, clientKey: item.clientKey ?? item.id, animate: true } : item));
        });

      const onEvent = (event) => {
        // Every server event may carry a sequence number; remember it for resume
        if (typeof event.seq === 'number') lastSeq.current = Math.max(lastSeq.current, event.seq);
        applyHuntEvent(chatId, event);

        switch (event.type) {
          case 'user_message':
            if (event.folded && event.message) {
              // A message typed while this reply ran (here or on another device)
              setMessages((current) => {
                if (current.some((message) => message.id === event.message.id)) return current;
                const local = current.findIndex((message) => message.isPending && message.isQueued && message.content === event.message.content);
                if (local !== -1) return current.map((message, index) => (index === local ? event.message : message));
                return [...current, event.message];
              });
            } else if (userTempId) setMessages((current) => current.map((message) => (message.id === userTempId ? event.message : message)));
            else if (event.message) {
              // Following a turn started on another device: show its message above the reply
              setMessages((current) => {
                if (current.some((message) => message.id === event.message.id)) return current;
                const at = current.findIndex((message) => message.id === replyId);
                return at === -1 ? [...current, event.message] : [...current.slice(0, at), event.message, ...current.slice(at)];
              });
            }
            break;
          case 'status':
            setAvatarActivity({ state: event.state, label: event.label, action: event.action, streaming: true });
            break;
          case 'tool':
            setJobs((current) => upsertById(current, event.job ?? event));
            break;
          case 'approval':
            if (event.approval) {
              setApprovals((current) => upsertById(current, event.approval));
              const isVault = event.approval.kind === 'vault' || event.approval.kind === 'connect';
              setAvatarActivity({ state: 'thinking', action: isVault ? 'request_vault_secret' : 'request_approval', label: isVault ? 'Needs a key from you' : 'Waiting for your approval' });
            }
            break;
          case 'reaction':
            // B0SS reacted to a message (rarely, only when it fits)
            patchMessage(event.messageId, (message) => ({ reactions: { ...emptyReactions, ...message.reactions, [event.side ?? 'agent']: event.emoji ?? null } }));
            break;
          case 'delta':
            setAvatarActivity({ state: 'writing', action: 'reply', label: 'Writing the reply…', streaming: true });
            patchMessage(currentReplyId, (message) => ({ content: message.content + event.text }));
            break;
          case 'segment': {
            // This bubble is done; the reply goes on in a new one at the bottom
            finishBubble(event.message);
            const next = placeholderReply();
            currentReplyId = next.id;
            setMessages((current) => [...current, next]);
            break;
          }
          case 'waiting':
            // Paused on a card in the chat: the reply so far is saved, the stream
            // ends and the composer is free. The hunt resumes by itself later.
            finishBubble(event.message);
            break;
          case 'done':
            if (event.message && messagesRef.current.some((message) => message.id === event.message.id && message.id !== currentReplyId)) {
              finishBubble(null);
              // The reply was an earlier bubble: it may only now get the files B0SS wrote
              if (event.message.attachments?.length) patchMessage(event.message.id, () => ({ attachments: event.message.attachments }));
              if (event.message.choices?.length) patchMessage(event.message.id, () => ({ choices: event.message.choices }));
            }
            else if (event.message) setMessages((current) => current.map((message) => (message.id === currentReplyId ? { ...event.message, clientKey: message.clientKey ?? message.id, animate: true } : message)));
            else finishBubble(null);
            if (event.chat) {
              upsert(event.chat);
              setChat(event.chat);
            }
            break;
          case 'error':
            throw new ApiError(event.error ?? {});
          default:
            // Unknown events are ignored so the backend can add new ones safely
            break;
        }
      };

      let failed = false;
      try {
        await request({ onEvent, signal: controller.signal });
      } catch (error) {
        if (isAbortError(error)) {
          // Keep whatever was streamed so far; drop the bubble if nothing arrived
          setMessages((current) =>
            current
              .filter((message) => !(message.id === currentReplyId && !message.content))
              .map((message) => (message.id === currentReplyId ? { ...message, isStreaming: false } : message)),
          );
        } else if (error?.code === 'recharge_required' || error?.code === 'account_blocked') {
          // Not a failure: B0SS answers with the predefined message (in the
          // user's language, zero AI tokens). For recharge the composer becomes
          // the recharge card; for a blocked account the notice is the whole
          // reply (the restore request is already in the Admin Inbox).
          // The server saved both (savedUserMessageId / savedReplyId): take its ids so
          // the live copy of the same messages never shows twice.
          const details = error.details ?? {};
          const { savedUserMessageId, savedReplyId, ...notice } = details;
          const kind = error.code === 'account_blocked' ? 'blocked' : 'recharge';
          setMessages((current) =>
            current
              .filter((message) => message.id !== savedReplyId && message.id !== savedUserMessageId)
              .map((message) => {
                if (message.id === currentReplyId) return { ...message, id: savedReplyId ?? message.id, clientKey: message.clientKey ?? message.id, isStreaming: false, content: notice.text || error.message || '', notice: { kind, ...notice } };
                if (userTempId && message.id === userTempId) return { ...message, id: savedUserMessageId ?? message.id, clientKey: message.clientKey ?? message.id, isPending: false };
                return message;
              }),
          );
          if (kind === 'recharge') markNeedsRecharge(notice);
        } else {
          failed = true;
          patchMessage(currentReplyId, () => ({ isStreaming: false, error }));
        }
      } finally {
        if (isGated) refreshUser();
        announceUsageChanged(); // account-menu meter
        if (streamRef.current?.controller === controller) streamRef.current = null;
        setIsReplying(false);
        // Back to idle; the avatar plays a short nod (done) or head shake (error) first.
        setAvatarActivity({ state: 'idle', action: failed ? 'error' : 'done' });
        finishAvatarRun(failed);
      }
    },
    [chatId, patchMessage, upsert, isGated, refreshUser, markNeedsRecharge],
  );

  const placeholderReply = () => ({
    id: clientId('reply'),
    role: 'assistant',
    content: '',
    createdAt: new Date().toISOString(),
    isStreaming: true,
    animate: true, // written right now -> types itself out (history never does)
  });

  const sendInternal = useCallback(
    ({ content, attachments = [], editOf, replyTo = null, nonStop = undefined, huntOptions = undefined }) => {
      // `replyTo` is only shown locally until the server's copy (with its own quote) arrives
      const userMessage = { id: clientId('user'), role: 'user', content, attachments, createdAt: new Date().toISOString(), isPending: true, ...(replyTo ? { replyTo } : {}) };
      const reply = placeholderReply();
      setMessages((current) => [...current, userMessage, reply]);

      return streamReply(
        (options) => api.chats.sendMessage(chatId, { content, attachmentIds: attachments.map((file) => file.id), editOf, replyToId: replyTo?.messageId, nonStop, huntOptions }, options),
        { replyId: reply.id, userTempId: userMessage.id },
      );
    },
    [chatId, streamReply],
  );

  // Follow a hunt that is already running (no new user message)
  const resume = useCallback(() => {
    const reply = placeholderReply();
    setMessages((current) => [...current, reply]);
    return streamReply((options) => api.chats.events(chatId, { after: lastSeq.current }, options), { replyId: reply.id });
  }, [chatId, streamReply]);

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
    setJobs([]);
    setApprovals([]);
    api.approvals
      .list({ chatId, status: 'all' })
      .then((page) => isActive && setApprovals(page.items ?? []))
      .catch(() => {});
    setLoadError(null);

    Promise.all([api.chats.get(chatId), api.chats.listMessages(chatId, { limit: HISTORY_PAGE_SIZE })])
      .then(([loadedChat, page]) => {
        if (!isActive) return;
        setChat(loadedChat);
        setMessages(page.items);
        setHistoryCursor(page.nextCursor);
        setStatus('ready');
        lastSeq.current = loadedChat.lastSeq ?? 0;
        // The step list beside the avatar, saved with the hunt (survives reloads)
        api.chats
          .steps(chatId)
          .then((saved) => isActive && loadHuntSteps(chatId, saved, loadedChat.lastSeq ?? 0))
          .catch(() => {});
        // A hunt still running on the server: re-attach and follow it live
        if (loadedChat.running || loadedChat.activeJob) resume();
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

  // Detach (not cancel) when leaving the chat: the hunt keeps running on the
  // server and is resumed next time. The check is deferred a tick so the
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

  // Live sync: the same account typing on another device. New messages appear
  // here, and a reply being written there streams here too (resume() follows
  // the hunt's own event log). Ignored while this tab is streaming the turn.
  const reloadQuietly = useCallback(async () => {
    if (streamRef.current?.chatId === chatId) return;
    try {
      const [loadedChat, page] = await Promise.all([api.chats.get(chatId), api.chats.listMessages(chatId, { limit: HISTORY_PAGE_SIZE })]);
      if (activeChatId.current !== chatId || streamRef.current?.chatId === chatId) return;
      setChat(loadedChat);
      setMessages(page.items);
      setHistoryCursor(page.nextCursor);
      lastSeq.current = Math.max(lastSeq.current, loadedChat.lastSeq ?? 0);
      if (loadedChat.running || loadedChat.activeJob) resume();
    } catch {
      // Deleted elsewhere or offline: the next resync sorts it out
    }
  }, [chatId, resume]);

  useEffect(() => {
    if (status !== 'ready') return undefined;
    return onLiveEvent((event) => {
      const isLocalStream = streamRef.current?.chatId === chatId;
      if (event.type === 'resync') return reloadQuietly();
      if (event.chatId !== chatId && event.chat?.id !== chatId) return;
      switch (event.type) {
        case 'message_added':
          if (isLocalStream || !event.message) return;
          // Arrived live (another device / a scheduled run): types itself out once
          setMessages((current) => (current.some((message) => message.id === event.message.id) ? current : [...current, { ...event.message, animate: event.message.role === 'assistant' }]));
          break;
        case 'message_deleted':
          if (event.messageId) setMessages((current) => current.filter((message) => message.id !== event.messageId));
          break;
        case 'message_updated':
          // Files attached to a reply after it was shown (see backend setMessageAttachments)
          if (event.message?.id) patchMessage(event.message.id, () => ({ attachments: event.message.attachments ?? [] }));
          break;
        case 'message_reaction':
          if (event.messageId && event.reactions) patchMessage(event.messageId, () => ({ reactions: event.reactions }));
          break;
        case 'chat_status':
          if (event.running && !isLocalStream) resume();
          break;
        case 'approval_updated':
          // A card created / connected / ignored / cleaned up (any tab or device)
          if (event.approval) setApprovals((current) => upsertById(current, event.approval));
          break;
        case 'chat_updated':
          setChat((current) => ({ ...current, ...event.chat }));
          break;
        case 'messages_truncated':
          if (!isLocalStream) reloadQuietly();
          break;
        case 'chat_deleted':
          setStatus('not_found');
          break;
        default:
          break;
      }
    });
  }, [chatId, status, resume, reloadQuietly, patchMessage]);

  // Typing while B0SS replies is fine (like chatting with a person): the
  // message is shown at once and folded into the running turn on the server,
  // which answers everything together. The gate still counts every message.
  const queueWhileReplying = useCallback(
    async ({ content, attachments = [], replyTo = null }) => {
      const temp = { id: clientId('user'), role: 'user', content, attachments, createdAt: new Date().toISOString(), isPending: true, isQueued: true, ...(replyTo ? { replyTo } : {}) };
      setMessages((current) => [...current, temp]);
      try {
        const { message, folded } = await api.chats.queueMessage(chatId, { content, attachmentIds: attachments.map((file) => file.id), replyToId: replyTo?.messageId });
        setMessages((current) => {
          if (current.some((item) => item.id === message.id)) return current.filter((item) => item.id !== temp.id);
          return current.map((item) => (item.id === temp.id ? message : item));
        });
        // The reply ended in between: this message started a new turn; follow it
        if (!folded && streamRef.current?.chatId !== chatId) resume();
      } catch (error) {
        if (error?.code === 'recharge_required' || error?.code === 'account_blocked') {
          const { savedUserMessageId, savedReplyId, ...notice } = error.details ?? {};
          const kind = error.code === 'account_blocked' ? 'blocked' : 'recharge';
          setMessages((current) => [
            ...current
              .filter((item) => item.id !== savedReplyId && item.id !== savedUserMessageId)
              .map((item) => (item.id === temp.id ? { ...item, id: savedUserMessageId ?? item.id, clientKey: item.id, isPending: false, isQueued: false } : item)),
            { id: savedReplyId ?? clientId('reply'), role: 'assistant', content: notice.text || error.message || '', createdAt: new Date().toISOString(), notice: { kind, ...notice } },
          ]);
          if (kind === 'recharge') markNeedsRecharge(notice);
        } else {
          setMessages((current) => current.map((item) => (item.id === temp.id ? { ...item, isPending: false, error } : item)));
        }
      } finally {
        if (isGated) refreshUser();
      }
    },
    [chatId, resume, isGated, refreshUser, markNeedsRecharge],
  );

  const send = useCallback(
    (payload) => (streamRef.current?.chatId === chatId && !payload.editOf ? queueWhileReplying(payload) : sendInternal(payload)),
    [chatId, sendInternal, queueWhileReplying],
  );

  // Explicit Stop: cancel the server job, then drop our stream
  const stop = useCallback(() => {
    api.chats.cancel(chatId).catch(() => {});
    streamRef.current?.controller.abort();
  }, [chatId]);

  const decideApproval = useCallback(async (approvalId, decision) => {
    const updated = decision === 'approve' ? await api.approvals.approve(approvalId) : await api.approvals.deny(approvalId);
    setApprovals((current) => current.filter((item) => item.id !== approvalId));
    return updated;
  }, []);

  // A card in the thread was answered here: show its new state now (the server event follows)
  const updateApproval = useCallback((approvalId, update = {}) => setApprovals((current) => current.map((item) => (item.id === approvalId ? { ...item, ...update } : item))), []);
  const dropApproval = useCallback((approvalId) => setApprovals((current) => current.filter((item) => item.id !== approvalId)), []);

  const editAndResend = useCallback(
    (messageId, content) => {
      const messages = messagesRef.current;
      const index = messages.findIndex((message) => message.id === messageId);
      if (index === -1) return;
      const original = messages[index];
      setMessages((current) => current.slice(0, index));
      // An edited reply stays a reply to the same message
      sendInternal({ content, attachments: original.attachments, editOf: original.isPending ? undefined : messageId, replyTo: original.replyTo ?? null });
    },
    [sendInternal],
  );

  const regenerate = useCallback(
    (messageId) => {
      const messages = messagesRef.current;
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
          replyTo: userMessage.replyTo ?? null,
        });
        return;
      }

      const reply = placeholderReply();
      setMessages((current) => [...current.slice(0, index), reply]);
      streamReply((options) => api.chats.regenerate(chatId, messageId, options), { replyId: reply.id });
    },
    [chatId, sendInternal, streamReply],
  );

  // Message menu -> Delete (your own messages only). Removed at once; put back if the server refuses.
  const deleteMessage = useCallback(
    async (messageId) => {
      const before = messagesRef.current;
      setMessages((current) => current.filter((message) => message.id !== messageId));
      try {
        await api.chats.deleteMessage(chatId, messageId);
        return true;
      } catch (error) {
        setMessages(before);
        throw error;
      }
    },
    [chatId],
  );

  const setFeedback = useCallback(
    (messageId, value) => {
      patchMessage(messageId, () => ({ feedback: value }));
      api.chats.setFeedback(chatId, messageId, value).catch(() => {});
    },
    [chatId, patchMessage],
  );

  // The user's own reaction to a B0SS message; the server tells B0SS on its next turn
  const setReaction = useCallback(
    (messageId, emoji) => {
      patchMessage(messageId, (message) => ({ reactions: { ...emptyReactions, ...message.reactions, user: emoji } }));
      api.chats.setReaction(chatId, messageId, emoji).catch(() => {});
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
    jobs,
    approvals,
    decideApproval,
    updateApproval,
    dropApproval,
    hasEarlier: Boolean(historyCursor),
    send,
    stop,
    editAndResend,
    regenerate,
    deleteMessage,
    setFeedback,
    setReaction,
    loadEarlier,
    reload: () => setReloadKey((key) => key + 1),
  };
}

function upsertById(list, item) {
  if (!item?.id) return list;
  const exists = list.some((entry) => entry.id === item.id);
  return exists ? list.map((entry) => (entry.id === item.id ? { ...entry, ...item } : entry)) : [...list, item];
}
