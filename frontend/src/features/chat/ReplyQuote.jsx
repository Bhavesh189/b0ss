/*
  Reply to a message (UI pieces)
  ---------------------------------------------------------------------------
  - QuotedMessage: the quote above a sent reply. Tapping it scrolls to the
    original (if it is loaded) and flashes it briefly.
  - ReplyPreview: the "Replying to …" strip above the input box, with ×.
  - useSwipeToReply: on phones, swipe a message to the right to reply.
  - jumpToMessage: scroll + highlight, used by QuotedMessage.
*/
import { useRef, useState } from 'react';
import Icon from '../../components/Icon';
import { t } from '../../i18n';
import { isReplySwipe, swipeIntent, swipeOffset } from './replyTo';
import './ReplyQuote.css';

const FLASH_MS = 1400;

/** Who wrote the quoted message, as shown in the quote. */
export const quoteAuthor = (replyTo, assistantName) => (replyTo.role === 'assistant' ? assistantName : t('reply.you'));

/** Scrolls the chat to a message and highlights it for a moment. Returns false if it isn't loaded. */
export function jumpToMessage(messageId) {
  const el = document.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
  if (!el) return false;
  const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
  el.classList.remove('message--flash');
  // Restart the animation even if it is already flashing
  void el.offsetWidth;
  el.classList.add('message--flash');
  setTimeout(() => el.classList.remove('message--flash'), FLASH_MS);
  return true;
}

export function QuotedMessage({ replyTo, assistantName, align = 'start' }) {
  const [missing, setMissing] = useState(false);
  if (!replyTo?.messageId) return null;
  return (
    <button
      type="button"
      className={`reply-quote reply-quote--${align} ${missing ? 'reply-quote--missing' : ''}`}
      onClick={() => setMissing(!jumpToMessage(replyTo.messageId))}
      title={missing ? t('reply.notLoaded') : t('reply.jump')}
    >
      <span className="reply-quote__author">{quoteAuthor(replyTo, assistantName)}</span>
      <span className="reply-quote__text">{replyTo.snippet}</span>
    </button>
  );
}

export function ReplyPreview({ replyTo, assistantName, onCancel }) {
  if (!replyTo) return null;
  return (
    <div className="reply-preview" role="status">
      <Icon name="reply" size={15} className="reply-preview__icon" />
      <div className="reply-preview__body">
        <span className="reply-preview__label">{t('reply.replyingTo', { name: quoteAuthor(replyTo, assistantName) })}</span>
        <span className="reply-preview__text">{replyTo.snippet}</span>
      </div>
      <button type="button" className="reply-preview__close" onClick={onCancel} aria-label={t('reply.cancel')} title={t('reply.cancel')}>
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}

/**
 * Swipe right to reply (touch only). Returns { offset, handlers }: put
 * `offset` on the row as translateX and spread `handlers` onto it. A vertical
 * move hands the gesture back to the scrolling list.
 */
export function useSwipeToReply(onReply, enabled = true) {
  const start = useRef(null);
  const mode = useRef('undecided');
  const [offset, setOffset] = useState(0);

  if (!enabled) return { offset: 0, handlers: {} };

  const reset = () => {
    start.current = null;
    mode.current = 'undecided';
    setOffset(0);
  };

  return {
    offset,
    handlers: {
      onTouchStart: (event) => {
        if (event.touches.length !== 1) return;
        start.current = { x: event.touches[0].clientX, y: event.touches[0].clientY };
        mode.current = 'undecided';
      },
      onTouchMove: (event) => {
        if (!start.current) return;
        const dx = event.touches[0].clientX - start.current.x;
        const dy = event.touches[0].clientY - start.current.y;
        if (mode.current === 'undecided') mode.current = swipeIntent(dx, dy);
        if (mode.current !== 'swipe') return;
        const next = swipeOffset(dx);
        // A small buzz the moment the threshold is crossed
        if (isReplySwipe(dx) && !isReplySwipe(offset)) navigator.vibrate?.(8);
        setOffset(next);
      },
      onTouchEnd: () => {
        const fire = mode.current === 'swipe' && isReplySwipe(offset);
        reset();
        if (fire) onReply();
      },
      onTouchCancel: reset,
    },
  };
}

/** Runs several sets of touch handlers on the same element (long-press + swipe). */
export function mergeHandlers(...sets) {
  const out = {};
  for (const set of sets) {
    for (const [name, fn] of Object.entries(set)) {
      const prev = out[name];
      out[name] = prev
        ? (event) => {
            prev(event);
            fn(event);
          }
        : fn;
    }
  }
  return out;
}
