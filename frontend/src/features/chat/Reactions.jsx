/*
  Message reactions
  ---------------------------------------------------------------------------
  One reaction per side on a message:
    - the user can react to B0SS's replies: hover the reply on desktop and
      press the smiley button, or long-press the reply on a phone;
    - B0SS sometimes reacts to the user's message (only when it fits).
  The badge sits on the bubble's bottom corner. Tapping your own badge
  removes it.
*/
import { useEffect, useRef, useState } from 'react';
import Icon from '../../components/Icon';
import { REACTIONS } from '../../config/app';
import { t } from '../../i18n';
import './Reactions.css';

/** Small round badge with one emoji. */
export function ReactionBadge({ emoji, by, onClick }) {
  if (!emoji) return null;
  const label = by === 'agent' ? t('reactions.byAgent', { emoji }) : t('reactions.byYou', { emoji });
  const Tag = onClick ? 'button' : 'span';
  return (
    <Tag className={`reaction-badge reaction-badge--${by}`} onClick={onClick} title={label} aria-label={label} {...(onClick ? { type: 'button' } : { role: 'img' })}>
      {emoji}
    </Tag>
  );
}

/**
 * The row of emoji to pick from. On a phone this is also the long-press menu:
 * with `onReply` it ends with a Reply button; without `onPick` it shows only
 * Reply (your own messages, which you can't react to).
 */
export function ReactionPicker({ current, onPick, onReply, onClose }) {
  const ref = useRef(null);
  useEffect(() => {
    ref.current?.querySelector('button')?.focus({ preventScroll: true });
    const onDown = (event) => !ref.current?.contains(event.target) && onClose();
    const onKey = (event) => event.key === 'Escape' && onClose();
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  return (
    <div ref={ref} className="reaction-picker" role="menu" aria-label={t('reactions.pick')}>
      {onPick && REACTIONS.map((emoji) => (
        <button
          key={emoji}
          type="button"
          role="menuitemradio"
          aria-checked={current === emoji}
          className={`reaction-picker__item ${current === emoji ? 'reaction-picker__item--on' : ''}`}
          onClick={() => {
            onPick(current === emoji ? null : emoji);
            onClose();
          }}
        >
          {emoji}
        </button>
      ))}
      {onReply && (
        <button
          type="button"
          role="menuitem"
          className="reaction-picker__item reaction-picker__item--action"
          onClick={() => {
            onReply();
            onClose();
          }}
        >
          <Icon name="reply" size={15} />
          <span>{t('reply.action')}</span>
        </button>
      )}
    </div>
  );
}

const LONG_PRESS_MS = 450;

/**
 * Long-press handlers for touch screens: opens the picker after a steady
 * press, and cancels if the finger moves (so scrolling still works).
 */
export function useLongPress(onLongPress) {
  const timer = useRef(0);
  const start = useRef(null);
  const [pressed, setPressed] = useState(false);

  const cancel = () => {
    clearTimeout(timer.current);
    start.current = null;
    setPressed(false);
  };

  return {
    pressed,
    handlers: {
      onTouchStart: (event) => {
        const touch = event.touches[0];
        start.current = { x: touch.clientX, y: touch.clientY };
        setPressed(true);
        timer.current = setTimeout(() => {
          setPressed(false);
          navigator.vibrate?.(10);
          onLongPress();
        }, LONG_PRESS_MS);
      },
      onTouchMove: (event) => {
        const touch = event.touches[0];
        if (start.current && Math.hypot(touch.clientX - start.current.x, touch.clientY - start.current.y) > 10) cancel();
      },
      onTouchEnd: cancel,
      onTouchCancel: cancel,
      // Long-press on phones shows the system menu otherwise
      onContextMenu: (event) => {
        if (start.current || event.nativeEvent?.pointerType === 'touch') event.preventDefault();
      },
    },
  };
}
