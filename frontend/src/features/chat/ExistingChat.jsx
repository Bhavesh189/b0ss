import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Button from '../../components/Button';
import Skeleton from '../../components/Skeleton';
import { EmptyState, ErrorState } from '../../components/StateMessage';
import { ROUTES } from '../../config/app';
import { useStickToBottom } from '../../hooks/useStickToBottom';
import { t } from '../../i18n';
import ChatHeader from './ChatHeader';
import Composer from './Composer';
import HuntActivity from './HuntActivity';
import MessageList from './MessageList';
import ScrollToBottomButton from './ScrollToBottomButton';
import { useChat } from './useChat';
import SecureCard from '../cards/SecureCard';
import { splitCards, threadCards } from './threadCards';
import { forgetChat, markSessionStarted, rememberChat } from './lastChat';
import { quoteOf } from './replyTo';
import './ChatPage.css';

export default function ExistingChat({ chatId }) {
  const navigate = useNavigate();
  const chat = useChat(chatId);
  const { docked, inThread: cards } = useMemo(() => splitCards(threadCards(chat.approvals)), [chat.approvals]);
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
  const startReply = useCallback((message) => setReplyTo(quoteOf(message)), []);
  const cancelReply = useCallback(() => setReplyTo(null), []);

  const send = (payload) => {
    chat.send({ ...payload, replyTo });
    setReplyTo(null);
    requestAnimationFrame(() => scrollToBottom());
  };

  return (
    <section className="chat-page">
      <ChatHeader chatId={chatId} title={chat.chat?.title || t('chat.untitled')} canManage={chat.status === 'ready'} />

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
            onFeedback={chat.setFeedback}
            onReact={chat.setReaction}
            onReply={startReply}
          />
        )}
      </div>

      <div className="chat-page__footer">
        <ScrollToBottomButton isVisible={!isAtBottom && chat.status === 'ready'} onClick={() => scrollToBottom()} />
        <HuntActivity jobs={chat.jobs} approvals={chat.approvals} onDecide={chat.decideApproval} onLeaveQueue={chat.stop} />
        {chat.status === 'ready' && docked.length > 0 && (
          <div className="chat-page__dock" aria-label={t('secureCards.waiting')}>
            {docked.map((card) => (
              <SecureCard key={card.id} card={{ ...card, approvalId: card.id }} compact onResolved={(update) => chat.updateApproval?.(card.id, update)} />
            ))}
          </div>
        )}
        <Composer
          onSend={send}
          onStop={chat.stop}
          isReplying={chat.isReplying}
          isBusy={chat.status !== 'ready'}
          replyTo={replyTo}
          onCancelReply={cancelReply}
          autoFocus
        />
      </div>
    </section>
  );
}
