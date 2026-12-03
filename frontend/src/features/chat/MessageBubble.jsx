import Avatar from '../../components/Avatar';
import { useAuth } from '../../context/AuthContext';
import { memo, useState } from 'react';
import BrandMark from '../../components/brand/BrandMark';
import Button from '../../components/Button';
import Icon from '../../components/Icon';
import IconButton from '../../components/IconButton';
import Markdown from '../../components/markdown/Markdown';
import { Link } from 'react-router-dom';
import { FEATURES, ROUTES } from '../../config/app';
import { t } from '../../i18n';
import { formatTime } from '../../utils/date';
import { errorMessage } from '../../utils/errors';
import { formatBytes } from '../../utils/format';
import TypingIndicator from './TypingIndicator';
import RechargeCard from '../recharge/RechargeCard';
import { ReactionBadge, ReactionPicker, useLongPress } from './Reactions';
import { QuotedMessage, mergeHandlers, useSwipeToReply } from './ReplyQuote';
import { canQuote } from './replyTo';
import './MessageBubble.css';

const COPIED_RESET_MS = 1500;

// Memoised: while a reply streams only the streaming bubble re-renders, not the whole history
export default memo(function MessageBubble({ message, isFirstInGroup, isLastInGroup, ...props }) {
  const groupClass = `${isFirstInGroup ? 'message--first' : ''} ${isLastInGroup ? 'message--last' : ''}`;
  return message.role === 'user' ? (
    <UserMessage message={message} groupClass={groupClass} {...props} />
  ) : (
    <AssistantMessage message={message} groupClass={groupClass} showOrb={isFirstInGroup} {...props} />
  );
});

function UserMessage({ message, groupClass, canEdit, onEdit, onReply, assistantName }) {
  const { user } = useAuth();
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(message.content);
  // Reply: hover button (desktop), swipe right or long-press menu (phone)
  const canReply = Boolean(onReply) && canQuote(message);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const longPress = useLongPress(() => canReply && setIsMenuOpen(true));
  const swipe = useSwipeToReply(() => onReply(message), canReply);

  const save = () => {
    const content = draft.trim();
    if (!content) return;
    setIsEditing(false);
    if (content !== message.content) onEdit(message.id, content);
  };

  if (isEditing) {
    return (
      <div className={`message message--user ${groupClass}`}>
        <div className="message__editor">
          <label className="visually-hidden" htmlFor={`edit-${message.id}`}>
            {t('chat.edit')}
          </label>
          <textarea
            id={`edit-${message.id}`}
            className="message__editor-input"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                save();
              }
              if (event.key === 'Escape') setIsEditing(false);
            }}
            rows={3}
            autoFocus
          />
          <div className="message__editor-actions">
            <Button size="sm" variant="ghost" onClick={() => setIsEditing(false)}>
              {t('common.cancel')}
            </Button>
            <Button size="sm" variant="primary" onClick={save}>
              {t('chat.editSave')}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={`message message--user ${groupClass} ${message.isPending ? 'message--pending' : ''}`} data-message-id={message.id}>
      <Avatar className="message__user-avatar" name={user?.name} src={user?.avatarUrl} size={26} />
      <div className="message__stack">
        {message.replyTo && <QuotedMessage replyTo={message.replyTo} assistantName={assistantName} align="end" />}
        {message.attachments?.length > 0 && <Attachments files={message.attachments} />}
        <div
          className={`message__bubble-wrap message__swipe ${swipe.offset ? 'message__swipe--dragging' : ''} ${longPress.pressed ? 'message__content--pressed' : ''}`}
          style={swipe.offset ? { transform: `translateX(${swipe.offset}px)` } : undefined}
          {...(canReply ? mergeHandlers(longPress.handlers, swipe.handlers) : {})}
        >
          <div className="message__bubble">{message.content}</div>
          {isMenuOpen && <ReactionPicker onReply={() => onReply(message)} onClose={() => setIsMenuOpen(false)} />}
          {message.reactions?.agent && (
            <span className="message__reaction message__reaction--start">
              <ReactionBadge emoji={message.reactions.agent} by="agent" />
            </span>
          )}
        </div>
        <div className="message__actions message__actions--end">
          <span className="message__time">{formatTime(message.createdAt)}</span>
          <CopyButton text={message.content} />
          {canReply && <IconButton icon="reply" size={15} label={t('reply.action')} onClick={() => onReply(message)} />}
          {canEdit && (
            <IconButton
              icon="edit"
              size={15}
              label={t('chat.edit')}
              onClick={() => {
                setDraft(message.content);
                setIsEditing(true);
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function AssistantMessage({ message, groupClass, showOrb, assistantName, canRegenerate, onRegenerate, onFeedback, onReact, onReply, speech }) {
  const isWaiting = message.isStreaming && !message.content;
  const isSpeaking = speech.speakingId === message.id;
  // false | 'react' (smiley button: emoji only) | 'menu' (long-press: emoji + Reply)
  const [isPicking, setIsPicking] = useState(false);
  const canReact = Boolean(onReact) && !message.isStreaming && !message.error && !String(message.id).startsWith('tmp');
  const canReply = Boolean(onReply) && canQuote(message) && !message.notice;
  const longPress = useLongPress(() => (canReact || canReply) && setIsPicking('menu'));
  const swipe = useSwipeToReply(() => onReply(message), canReply);
  const myReaction = message.reactions?.user ?? null;
  const touchHandlers = canReact || canReply ? mergeHandlers(longPress.handlers, swipe.handlers) : {};

  return (
    <div className={`message message--assistant ${groupClass}`} data-message-id={message.id}>
      <div className="message__avatar">{showOrb && <BrandMark size={24} state={message.isStreaming ? 'thinking' : 'idle'} />}</div>

      <div className="message__body">
        {showOrb && <span className="message__author">{assistantName}</span>}

        {isWaiting ? (
          <TypingIndicator label={t('chat.typing', { name: assistantName })} />
        ) : (
          <div
            className={`${message.isStreaming ? 'message__content message__content--streaming' : 'message__content'} message__swipe ${swipe.offset ? 'message__swipe--dragging' : ''} ${longPress.pressed ? 'message__content--pressed' : ''}`}
            style={swipe.offset ? { transform: `translateX(${swipe.offset}px)` } : undefined}
            {...touchHandlers}
          >
            {message.notice?.kind === 'recharge' ? (
              // Predefined text in the user's language (RTL where needed), never Markdown.
              <p className="message__notice" dir={message.notice.dir || 'auto'} lang={message.notice.language === 'hinglish' ? 'hi-Latn' : message.notice.language || undefined}>
                {message.content}
              </p>
            ) : (
              <Markdown text={message.content} />
            )}
            {isPicking && (
              <ReactionPicker
                current={myReaction}
                onPick={canReact ? (emoji) => onReact(message.id, emoji) : undefined}
                onReply={isPicking === 'menu' && canReply ? () => onReply(message) : undefined}
                onClose={() => setIsPicking(false)}
              />
            )}
          </div>
        )}

        {myReaction && (
          <div className="message__reaction">
            <ReactionBadge emoji={myReaction} by="user" onClick={() => onReact(message.id, null)} />
          </div>
        )}

        {message.notice?.kind === 'recharge' && <RechargeCard variant="inline" notice={message.notice} hideBody />}

        {message.error?.code === 'budget_exceeded' && (
          <div className="message__error message__error--budget" role="alert">
            <Icon name="wallet" size={16} />
            <span>{message.error.message}</span>
            {message.error.details?.action === 'buy_tokens' ? (
              <Link to={ROUTES.settingsSection('wallet')} className="message__error-action">
                <Button size="sm" variant="primary">{t('usage.buy')}</Button>
              </Link>
            ) : (
              <Link to={ROUTES.usage} className="message__error-action">
                <Button size="sm" variant="secondary">{t('account.seeUsage')}</Button>
              </Link>
            )}
          </div>
        )}

        {message.error && message.error.code !== 'budget_exceeded' && (
          <div className="message__error" role="alert">
            <Icon name="alert" size={16} />
            <span>
              {t('chat.replyFailed')} {errorMessage(message.error)}
            </span>
            <Button size="sm" variant="secondary" icon={<Icon name="refresh" size={14} />} onClick={() => onRegenerate(message.id)}>
              {t('common.retry')}
            </Button>
          </div>
        )}

        {!message.isStreaming && !message.error && (
          <div className="message__actions">
            <CopyButton text={message.content} />
            {canReact && (
              <IconButton icon="smile" size={15} label={t('reactions.add')} isActive={Boolean(isPicking)} onClick={() => setIsPicking((open) => (open ? false : 'react'))} />
            )}
            {canReply && <IconButton icon="reply" size={15} label={t('reply.action')} onClick={() => onReply(message)} />}
            {FEATURES.readAloud && speech.isSupported && (
              <IconButton
                icon={isSpeaking ? 'stop' : 'speaker'}
                size={15}
                label={isSpeaking ? t('chat.stopReading') : t('chat.readAloud')}
                isActive={isSpeaking}
                onClick={() => (isSpeaking ? speech.stop() : speech.speak(message.id, message.content))}
              />
            )}
            <IconButton
              icon="thumbsUp"
              size={15}
              label={t('chat.goodReply')}
              isActive={message.feedback === 'up'}
              aria-pressed={message.feedback === 'up'}
              onClick={() => onFeedback(message.id, message.feedback === 'up' ? null : 'up')}
            />
            <IconButton
              icon="thumbsDown"
              size={15}
              label={t('chat.badReply')}
              isActive={message.feedback === 'down'}
              aria-pressed={message.feedback === 'down'}
              onClick={() => onFeedback(message.id, message.feedback === 'down' ? null : 'down')}
            />
            {canRegenerate && <IconButton icon="refresh" size={15} label={t('chat.regenerate')} onClick={() => onRegenerate(message.id)} />}
            <span className="message__time">{formatTime(message.createdAt)}</span>
          </div>
        )}
      </div>
    </div>
  );
}

function CopyButton({ text }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), COPIED_RESET_MS);
    } catch {
      // Clipboard blocked; nothing to do
    }
  };

  return <IconButton icon={copied ? 'check' : 'copy'} size={15} label={copied ? t('common.copied') : t('chat.copyMessage')} onClick={copy} />;
}

function Attachments({ files }) {
  return (
    <ul className="message__attachments">
      {files.map((file) => (
        <li key={file.id} className="message__attachment">
          <Icon name="file" size={15} />
          <span className="message__attachment-name">{file.name}</span>
          {Number.isFinite(file.size) && <span className="message__attachment-size">{formatBytes(file.size)}</span>}
        </li>
      ))}
    </ul>
  );
}
