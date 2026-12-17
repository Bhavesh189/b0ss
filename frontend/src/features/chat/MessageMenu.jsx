/*
  MessageMenu
  ---------------------------------------------------------------------------
  The message options menu.
    - Desktop: right-click a message (or focus it and press Shift+F10 / the
      context-menu key) -> a small menu opens at the cursor, kept inside the
      window.
    - Phone: long-press a message -> the same options as a bottom sheet, with
      the reaction row on top for B0SS's replies (this replaces the old
      long-press reaction strip, so there is only one long-press menu).
  Closes on Esc, a click/tap outside, scrolling, or resizing. Arrow keys move
  between options. Labels come from i18n `messageMenu.*`; icons are line icons.
*/
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Icon from '../../components/Icon';
import { REACTIONS } from '../../config/app';
import { t } from '../../i18n';
import { clampMenu } from './menuOptions';
import './MessageMenu.css';

export default function MessageMenu({ items, point, variant = 'popover', reactions = null, onSelect, onClose }) {
  const ref = useRef(null);
  const [pos, setPos] = useState({ left: point?.x ?? 0, top: point?.y ?? 0, ready: variant === 'sheet' });

  // Measure, then place the popover inside the viewport
  useLayoutEffect(() => {
    if (variant !== 'popover' || !ref.current) return;
    const rect = ref.current.getBoundingClientRect();
    const next = clampMenu(point ?? { x: 0, y: 0 }, { width: rect.width, height: rect.height }, { width: window.innerWidth, height: window.innerHeight });
    setPos({ ...next, ready: true });
  }, [variant, point]);

  useEffect(() => {
    const opener = document.activeElement;
    ref.current?.querySelector('button')?.focus({ preventScroll: true });
    const onDown = (event) => !ref.current?.contains(event.target) && onClose();
    const onKey = (event) => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        event.preventDefault();
        onClose();
      }
    };
    // A popover glued to the cursor makes no sense once the page moves
    const onMove = (event) => variant === 'popover' && !ref.current?.contains(event.target) && onClose();
    const onResize = () => onClose();
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    document.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('blur', onResize);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('blur', onResize);
      // Give focus back to the message the menu was opened from
      if (opener && document.contains(opener) && typeof opener.focus === 'function') opener.focus({ preventScroll: true });
    };
  }, [onClose, variant]);

  const onKeyDown = (event) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    const options = [...ref.current.querySelectorAll('button:not([disabled])')];
    if (!options.length) return;
    event.preventDefault();
    const index = options.indexOf(document.activeElement);
    let next = index;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = options.length - 1;
    else next = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? index + 1 : index - 1;
    options[(next + options.length) % options.length]?.focus({ preventScroll: true });
  };

  const pick = (id) => {
    onClose();
    onSelect(id);
  };

  const list = (
    <div
      ref={ref}
      role="menu"
      aria-label={t('messageMenu.label')}
      className={`message-menu message-menu--${variant}`}
      style={variant === 'popover' ? { left: pos.left, top: pos.top, visibility: pos.ready ? 'visible' : 'hidden' } : undefined}
      onKeyDown={onKeyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      {variant === 'sheet' && <span className="message-menu__grabber" aria-hidden="true" />}
      {reactions && (
        <div className="message-menu__reactions" role="group" aria-label={t('reactions.pick')}>
          {REACTIONS.map((emoji) => (
            <button
              key={emoji}
              type="button"
              role="menuitemradio"
              aria-checked={reactions.current === emoji}
              className={`message-menu__emoji ${reactions.current === emoji ? 'message-menu__emoji--on' : ''}`}
              onClick={() => {
                onClose();
                reactions.onPick(reactions.current === emoji ? null : emoji);
              }}
            >
              {emoji}
            </button>
          ))}
        </div>
      )}
      {items.map((item, index) => (
        <div key={item.id} className="message-menu__row">
          {/* No divider above the very first option (or right under the emoji row) */}
          {item.divider && index > 0 && <hr className="message-menu__divider" aria-hidden="true" />}
          <button type="button" role="menuitem" className={`message-menu__item ${item.tone === 'danger' ? 'message-menu__item--danger' : ''}`} onClick={() => pick(item.id)}>
            <Icon name={item.icon} size={16} />
            <span>{t(`messageMenu.${item.id}`)}</span>
          </button>
        </div>
      ))}
    </div>
  );

  if (variant === 'sheet') {
    return createPortal(
      <div className="message-menu-sheet">
        <div className="message-menu-sheet__backdrop" aria-hidden="true" />
        {list}
      </div>,
      document.body,
    );
  }
  return createPortal(list, document.body);
}
