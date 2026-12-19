import Avatar from '../../components/Avatar';
import { useAuth } from '../../context/AuthContext';
import { memo, useState } from 'react';
import BrandMark from '../../components/brand/BrandMark';
import Button from '../../components/Button';
import Icon from '../../components/Icon';
import Markdown from '../../components/markdown/Markdown';
import { Link } from 'react-router-dom';
import { ROUTES } from '../../config/app';
import { t } from '../../i18n';
import { formatTime } from '../../utils/date';
import { errorMessage } from '../../utils/errors';
import { formatBytes } from '../../utils/format';
import TypingIndicator from './TypingIndicator';
import RechargeCard from '../recharge/RechargeCard';
import { noticeView } from '../recharge/rechargeNotice';
import { ReactionBadge, ReactionPicker, useLongPress } from './Reactions';
import { QuotedMessage, mergeHandlers, useSwipeToReply } from './ReplyQuote';
import { canQuote } from './replyTo';
import MessageMenu from './MessageMenu';
import { menuItems } from './menuOptions';
import { useMessageMenu } from './useMessageMenu';
import { useTypewriter } from './typewriter';
import { parseCallSummary } from './callSummary';
import { openFileViewer } from '../fileViewer/fileViewerStore';
import { typeLabel } from '../fileViewer/fileKinds';
import Modal from '../../components/Modal';
import './MessageBubble.css';

// No buttons live under or beside a message: every action (reply, react, copy,
// save, regenerate, edit, delete) is in the right-click menu on desktop
// (Shift+F10 / the context-menu key on a focused message) or the long-press
// sheet on a phone. The send time shows as a hover tooltip.
// Memoised: while a reply streams only the streaming bubble re-renders, not the whole history
export default memo(function MessageBubble({ message, isFirstInGroup, isLastInGroup, ...props }) {
  const groupClass = `${isFirstInGroup ? 'message--first' : ''} ${isLastInGroup ? 'message--last' : ''}`;
  return message.role === 'user' ? (
    <UserMessage message={message} groupClass={groupClass} {...props} />
  ) : (
    <AssistantMessage message={message} groupClass={groupClass} showOrb={isFirstInGroup} {...props} />
  );
});

function UserMessage({ message, groupClass, canEdit, canChange, onEdit, onDelete, onReply, assistantName }) {
  const { user } = useAuth();
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(message.content);
  const [confirm, setConfirm] = useState(null); // 'delete' | 'edit' (an earlier message)
  // Reply: right-click menu (desktop), swipe right or the long-press menu (phone)
  const canReply = Boolean(onReply) && canQuote(message);
  const isSaved = !message.isPending && !String(message.id).startsWith('tmp') && !String(message.id).startsWith('user_');
  const items = menuItems(message, {
    canReply,
    canEdit: Boolean(onEdit) && canChange && isSaved,
    canDelete: Boolean(onDelete) && canChange && isSaved,
  });
  const startEdit = () => {
    setDraft(message.content);
    setIsEditing(true);
  };
  const menu = useMessageMenu({
    items,
    text: message.content,
    onAction: (id) => {
      if (id === 'reply') onReply(message);
      else if (id === 'edit') (canEdit ? startEdit() : setConfirm('edit'));
      else if (id === 'delete') setConfirm('delete');
    },
  });
  const longPress = useLongPress(() => items.length && menu.openSheet());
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
            ref={(el) => { if (el && !el.dataset.autofocused) { el.dataset.autofocused = '1'; el.focus({ preventScroll: true }); } }}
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
    <div className={`message message--user ${groupClass} ${message.isPending ? 'message--pending' : ''} ${menu.isOpen ? 'message--menu-open' : ''}`} data-message-id={message.id} title={formatTime(message.createdAt) || undefined}>
      <Avatar className="message__user-avatar" name={user?.name} src={user?.avatarUrl} size={26} />
      <div className="message__stack">
        {message.replyTo && <QuotedMessage replyTo={message.replyTo} assistantName={assistantName} align="end" />}
        {message.attachments?.length > 0 && <Attachments files={message.attachments} />}
        <div
          className={`message__bubble-wrap message__swipe ${swipe.offset ? 'message__swipe--dragging' : ''} ${longPress.pressed ? 'message__content--pressed' : ''}`}
          style={swipe.offset ? { transform: `translateX(${swipe.offset}px)` } : undefined}
          {...mergeHandlers(items.length ? longPress.handlers : {}, canReply ? swipe.handlers : {}, menu.contextMenuProps)}
        >
          <div className="message__bubble" ref={menu.contentRef}>
            {message.content}
          </div>
          {message.reactions?.agent && (
            <span className="message__reaction message__reaction--start">
              <ReactionBadge emoji={message.reactions.agent} by="agent" />
            </span>
          )}
        </div>
      </div>
      {menu.menu && <MessageMenu {...menu.menu} />}
      <ConfirmModal
        kind={confirm}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          const kind = confirm;
          setConfirm(null);
          if (kind === 'delete') onDelete(message.id);
          else if (kind === 'edit') startEdit();
        }}
      />
    </div>
  );
}

/** "Delete this message?" / "Edit an earlier message?" — one small confirm dialog. */
function ConfirmModal({ kind, onCancel, onConfirm }) {
  const isDelete = kind === 'delete';
  return (
    <Modal
      isOpen={Boolean(kind)}
      onClose={onCancel}
      size="sm"
      title={isDelete ? t('messageMenu.deleteTitle') : t('messageMenu.editLaterTitle')}
      description={isDelete ? t('messageMenu.deleteBody') : t('messageMenu.editLaterBody')}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
          <Button variant={isDelete ? 'danger' : 'primary'} onClick={onConfirm}>
            {isDelete ? t('messageMenu.deleteConfirm') : t('messageMenu.editLaterConfirm')}
          </Button>
        </>
      }
    />
  );
}

function AssistantMessage({ message, groupClass, showOrb, assistantName, canRegenerate, onRegenerate, onReact, onReply, onSaveToLibrary, onChoice }) {
  // Live replies type themselves out; history shows at once (see typewriter.js)
  const typed = useTypewriter(message.content, message.animate, message.clientKey ?? message.id);
  const isWaiting = message.isStreaming && !message.content;
  // "React" in the right-click menu (desktop) opens the emoji row; on a phone
  // the long-press sheet carries the emoji row itself
  const [isPicking, setIsPicking] = useState(false);
  // Post-call summary: a small chip on the side, expandable on click
  // (Bhavesh) instead of a big full-width text block.
  const callSummary = !message.isStreaming && !message.notice ? parseCallSummary(message.content, message.kind ?? null) : null;
  // Persisted notice fields are junk-checked before they reach dir/lang.
  const noticeAttrs = message.notice ? noticeView(message.notice) : null;
  const [summaryOpen, setSummaryOpen] = useState(false);
  const canReact = Boolean(onReact) && !message.isStreaming && !message.error && !String(message.id).startsWith('tmp') && !String(message.id).startsWith('reply_');
  const canReply = Boolean(onReply) && canQuote(message) && !message.notice;
  const myReaction = message.reactions?.user ?? null;
  const items = menuItems(message, {
    canReply,
    canReact,
    canRegenerate: canRegenerate && !message.error,
    canSave: Boolean(onSaveToLibrary) && !message.notice && !message.error,
  });
  const menu = useMessageMenu({
    items,
    text: message.content,
    onAction: (id) => {
      if (id === 'reply') onReply(message);
      else if (id === 'react') setIsPicking(true);
      else if (id === 'regenerate') onRegenerate(message.id);
      else if (id === 'save') onSaveToLibrary(message);
    },
  });
  const longPress = useLongPress(() => items.length && menu.openSheet());
  const swipe = useSwipeToReply(() => onReply(message), canReply);
  const touchHandlers = mergeHandlers(items.length ? longPress.handlers : {}, canReply ? swipe.handlers : {}, menu.contextMenuProps);

  return (
    <div className={`message message--assistant ${groupClass} ${menu.isOpen ? 'message--menu-open' : ''}`} data-message-id={message.id} title={formatTime(message.createdAt) || undefined}>
      <div className="message__avatar">{showOrb && <BrandMark size={24} state={message.isStreaming ? 'thinking' : 'idle'} />}</div>

      <div className="message__body">
        {showOrb && <span className="message__author">{assistantName}</span>}

        {isWaiting ? (
          <TypingIndicator label={t('chat.typing', { name: assistantName })} />
        ) : (
          <div
            ref={menu.contentRef}
            className={`${message.isStreaming || typed.isTyping ? 'message__content message__content--streaming' : 'message__content'} message__swipe ${swipe.offset ? 'message__swipe--dragging' : ''} ${longPress.pressed ? 'message__content--pressed' : ''}`}
            style={swipe.offset ? { transform: `translateX(${swipe.offset}px)` } : undefined}
            {...touchHandlers}
          >
            {callSummary ? (
              <span className="call-summary">
                <button
                  type="button"
                  className={`call-summary__chip ${summaryOpen ? 'call-summary__chip--open' : ''}`}
                  aria-expanded={summaryOpen}
                  aria-label={summaryOpen ? t('chat.callSummaryHide') : t('chat.callSummaryShow')}
                  onClick={() => setSummaryOpen((open) => !open)}
                >
                  <Icon name="phone" size={13} strokeWidth={2.2} />
                  <span>{t('chat.callSummary')}</span>
                  <span className="call-summary__duration">{callSummary.duration}</span>
                  <Icon name="chevronDown" size={13} strokeWidth={2.4} className="call-summary__chevron" />
                </button>
                {summaryOpen && <span className="call-summary__body">{message.content}</span>}
              </span>
            ) : message.notice?.kind === 'recharge' || message.notice?.kind === 'blocked' ? (
              // Predefined text in the user's language (RTL where needed), never Markdown.
              <p className="message__notice" dir={noticeAttrs.dir} lang={noticeAttrs.lang}>
                {message.content}
              </p>
            ) : (
              <Markdown text={typed.text} />
            )}
            {isPicking && canReact && <ReactionPicker current={myReaction} onPick={(emoji) => onReact(message.id, emoji)} onClose={() => setIsPicking(false)} />}
          </div>
        )}

        {/* Files B0SS wrote this turn: click to open them in the file viewer */}
        {!message.isStreaming && !typed.isTyping && message.attachments?.some((file) => file.path) && (
          <AgentFiles files={message.attachments.filter((file) => file.path)} />
        )}

        {myReaction && (
          <div className="message__reaction">
            <ReactionBadge emoji={myReaction} by="user" onClick={() => onReact(message.id, null)} />
          </div>
        )}

        {message.notice?.kind === 'recharge' && <RechargeCard variant="inline" notice={message.notice} hideBody />}

        {message.notice?.kind === 'blocked' && (
          <div className="message__blocked-actions">
            <Link to={ROUTES.settingsSection('help')} className="message__blocked-link">
              Contact Support
            </Link>
          </div>
        )}

        {/* B0SS's reply buttons, e.g. Start hunt / Not now after a verified program */}
        {onChoice && message.choices?.length > 0 && !message.isStreaming && (
          <div className="message__choices" role="group" aria-label={t('chat.choices')}>
            {message.choices.map((choice, i) => (
              <button key={choice.id} type="button" className={`message__choice ${i === 0 ? 'message__choice--primary' : ''}`} onClick={() => onChoice(choice)}>
                {choice.label}
              </button>
            ))}
          </div>
        )}

        {message.error?.code === 'budget_exceeded' && (
          <div className="message__error message__error--budget" role="alert">
            <Icon name="wallet" size={16} />
            <span>{errorMessage(message.error)}</span>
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

        {menu.menu && (
          <MessageMenu
            {...menu.menu}
            // On the phone sheet the emoji row sits on top, so "React" isn't listed twice
            items={menu.menu.variant === 'sheet' ? menu.menu.items.filter((item) => item.id !== 'react') : menu.menu.items}
            reactions={menu.menu.variant === 'sheet' && canReact ? { current: myReaction, onPick: (emoji) => onReact(message.id, emoji) } : null}
          />
        )}

      </div>
    </div>
  );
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

/** File chips under a B0SS reply (files from its workspace: name, type, size). */
function AgentFiles({ files }) {
  return (
    <ul className="message__files" aria-label={t('fileViewer.filesLabel')}>
      {files.map((file) => {
        const type = typeLabel(file.name, file.mimeType);
        return (
          <li key={file.path}>
            <button type="button" className="message__file" onClick={() => openFileViewer(file)} title={file.path}>
              <span className="message__file-badge" aria-hidden="true">
                {badgeOf(file.name, type)}
              </span>
              <span className="message__file-text">
                <span className="message__file-name">{file.name}</span>
                <span className="message__file-meta">
                  {type}
                  {Number.isFinite(file.size) && ` · ${formatBytes(file.size)}`}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Up to 4 letters on the chip's badge: the extension (MD, PDF, LOG, PNG…). */
function badgeOf(name, type) {
  const ext = String(name).split('.').pop();
  return (ext && ext !== name ? ext : type).slice(0, 4).toUpperCase();
}
