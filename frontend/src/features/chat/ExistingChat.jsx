import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Button from '../../components/Button';
import Skeleton from '../../components/Skeleton';
import { EmptyState, ErrorState } from '../../components/StateMessage';
import { ROUTES } from '../../config/app';
import { useStickToBottom } from '../../hooks/useStickToBottom';
import { api } from '../../services';
import { t } from '../../i18n';
import ChatHeader from './ChatHeader';
import ScopePanel from './ScopePanel';
import HuntOptionsPanel from './HuntOptionsPanel';
import DockedCards from './DockedCards';
import Composer from './Composer';
import HuntActivity from './HuntActivity';
import MessageList from './MessageList';
import ScrollToBottomButton from './ScrollToBottomButton';
import { useChat } from './useChat';
import { splitCards, threadCards } from './threadCards';
import { forgetChat, markSessionStarted, rememberChat } from './lastChat';
import { quoteOf } from './replyTo';
import { consumeComposerDraft, useComposerDraft } from './composerDraftStore';
import './ChatPage.css';

export default function ExistingChat({ chatId }) {
  const navigate = useNavigate();
  const chat = useChat(chatId);
  const { docked: realDocked, inThread: cards } = useMemo(() => splitCards(threadCards(chat.approvals)), [chat.approvals]);
  // Dev only (dropped from production builds): the layout sweep shows N fake docked cards
  const [devDocked, setDevDocked] = useState(null);
  useEffect(() => {
    if (!import.meta.env.DEV) return undefined;
    const platforms = ['hackerone', 'bugcrowd', 'intigriti'];
    window.__b0ssDock = (count) =>
      setDevDocked(platforms.slice(0, count).map((platform) => ({ id: `dev_${platform}`, kind: 'connect', status: 'pending', platform, platformName: platform, title: `Connect ${platform}`, description: 'Needed to read your programs.' })));
    return () => delete window.__b0ssDock;
  }, []);
  const docked = devDocked ?? realDocked;
  const lastMessage = chat.messages[chat.messages.length - 1];
  const { containerRef, isAtBottom, scrollToBottom } = useStickToBottom(
    `${chat.messages.length}:${lastMessage?.content.length ?? 0}:${chat.status}:${cards.length}:${docked.length}`,
  );

  // Remember the open hunt so reopening the browser comes back here; a
  // deleted hunt is forgotten and you go Home instead of a "not found" page.
  useEffect(() => {
    markSessionStarted();
    if (chat.status === 'ready') rememberChat(chatId);
    if (chat.status === 'not_found') {
      forgetChat(chatId);
      navigate(ROUTES.home, { replace: true });
    }
  }, [chat.status, chatId, navigate]);

  // The message being replied to (shown above the input until sent or cancelled)
  const [replyTo, setReplyTo] = useState(null);
  // Cycle 21: text dropped into the composer from elsewhere (report
  // viewer's "Change language" -> "Change the language into ").
  const composerDraft = useComposerDraft();
  const startReply = useCallback((message) => setReplyTo(quoteOf(message)), []);
  const cancelReply = useCallback(() => setReplyTo(null), []);

  // This hunt's spend (tokens + $), refreshed when a reply finishes
  const [spend, setSpend] = useState(null);
  const refreshSpend = useCallback(() => {
    api.chats.spend(chatId).then(setSpend).catch(() => {});
  }, [chatId]);
  useEffect(() => {
    if (chat.status === 'ready') refreshSpend();
  }, [chat.status, refreshSpend]);
  // This hunt's scope (program + assets), refreshed when a reply finishes —
  // the agent may have verified a program during the turn. Nothing shows
  // until the scope loads, and ScopePanel renders nothing when there is none.
  const [scope, setScope] = useState(null);
  const refreshScope = useCallback(() => {
    api.chats.scope(chatId).then(setScope).catch(() => {});
  }, [chatId]);
  useEffect(() => {
    // A different hunt's scope is unknown until it loads — never let
    // the previous hunt's scope claim Non-stop would default ON.
    setScope(null);
    if (chat.status === 'ready') refreshScope();
  }, [chat.status, refreshScope]);
  const wasReplying = useRef(false);
  useEffect(() => {
    if (wasReplying.current && !chat.isReplying) {
      refreshSpend();
      refreshScope();
    }
    wasReplying.current = chat.isReplying;
  }, [chat.isReplying, refreshSpend, refreshScope]);

  const send = (payload) => {
    chat.send({ ...payload, replyTo });
    setReplyTo(null);
    requestAnimationFrame(() => scrollToBottom());
  };

  return (
    <section className="chat-page">
      <ChatHeader chatId={chatId} title={chat.chat?.title || t('chat.untitled')} canManage={chat.status === 'ready'} spend={spend} />
      {chat.status === 'ready' && <ScopePanel scope={scope} />}
      {chat.status === 'ready' && <HuntOptionsPanel chatId={chatId} />}

      <div className="chat-page__body" ref={containerRef}>
        {chat.status === 'loading' && (
          <div className="chat-page__state">
            <Skeleton count={4} height={64} />
          </div>
        )}
        {chat.status === 'error' && (
          <div className="chat-page__state">
            <ErrorState error={chat.loadError} onRetry={chat.reload} title={t('chat.loadFailed')} />
          </div>
        )}
        {chat.status === 'not_found' && (
          <div className="chat-page__state">
            <EmptyState
              icon="chat"
              title={t('chat.notFound')}
              action={<Button onClick={() => navigate(ROUTES.home)}>{t('nav.newChat')}</Button>}
            />
          </div>
        )}
        {chat.status === 'ready' && (
          <MessageList
            messages={chat.messages}
            cards={cards}
            onCardResolved={chat.updateApproval}
            isReplying={chat.isReplying}
            hasEarlier={chat.hasEarlier}
            onLoadEarlier={chat.loadEarlier}
            onEdit={chat.editAndResend}
            onRegenerate={chat.regenerate}
            onDelete={chat.deleteMessage}
            onFeedback={chat.setFeedback}
            onReact={chat.setReaction}
            onReply={startReply}
            onChoice={(choice) => send({ content: choice.reply, attachments: [] })}
          />
        )}
      </div>

      <div className="chat-page__footer">
        <ScrollToBottomButton isVisible={!isAtBottom && chat.status === 'ready'} onClick={() => scrollToBottom()} />
        <HuntActivity jobs={chat.jobs} approvals={chat.approvals} onDecide={chat.decideApproval} onLeaveQueue={chat.stop} />
        {chat.status === 'ready' && <DockedCards cards={docked} onResolved={(id, update) => chat.updateApproval?.(id, update)} />}
        <Composer
          onSend={send}
          onStop={chat.stop}
          isReplying={chat.isReplying}
          isBusy={chat.status !== 'ready'}
          replyTo={replyTo}
          onCancelReply={cancelReply}
          draft={composerDraft}
          onDraftApplied={consumeComposerDraft}
          huntScope={scope}
          autoFocus
        />
      </div>
    </section>
  );
}
