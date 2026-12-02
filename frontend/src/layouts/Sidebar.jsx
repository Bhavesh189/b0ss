import { useEffect, useRef } from 'react';
import { Link, NavLink } from 'react-router-dom';
import BrandMark from '../components/brand/BrandMark';
import Wordmark from '../components/brand/Wordmark';
import Icon from '../components/Icon';
import IconButton from '../components/IconButton';
import Kbd from '../components/Kbd';
import { APP, FEATURES, NAV_ITEMS, ROUTES, SHORTCUTS } from '../config/app';
import { useChats } from '../context/ChatsContext';
import { useSettings } from '../context/SettingsContext';
import { shortcutLabel } from '../hooks/useHotkeys';
import { t } from '../i18n';
import { formatRelativeDate } from '../utils/date';
import AccountMenu from './AccountMenu';
import NotificationsBell from './NotificationsBell';
import './Sidebar.css';

/*
  The app sidebar.

  Desktop (> 760px): a permanent icon rail, like Muse. It never expands into
  a full column. The "Recent Hunts" button at the top of the rail (and the
  small tab on its edge, and Ctrl/Cmd+B) opens a flyout panel beside the
  rail with the previous hunts. The flyout closes on an outside click,
  Escape, or picking a hunt.

  Mobile (<= 760px): an off-canvas drawer over a dimmed backdrop with full
  labels and the hunt list. It follows the finger while you swipe left and
  closes past a threshold.
*/
export default function Sidebar({ isOpen, onClose, onOpenPalette, onOpenShortcuts, isFlyoutOpen, onToggleFlyout, onCloseFlyout }) {
  const { settings } = useSettings();
  const chats = useChats();
  const asideRef = useRef(null);
  const flyoutRef = useRef(null);
  const toggleRef = useRef(null);
  // Desktop is always the rail; the mobile drawer (isOpen) always shows labels.
  const isRail = !isOpen;

  // Mobile drawer: Escape closes it and focus moves inside while it's open
  useEffect(() => {
    if (!isOpen) return undefined;
    asideRef.current?.querySelector('a, button')?.focus();
    const handleKey = (event) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, onClose]);

  // Desktop flyout: focus the first hunt, close on Escape / outside click
  useEffect(() => {
    if (!isFlyoutOpen) return undefined;
    const panel = flyoutRef.current;
    (panel?.querySelector('.sidebar__hunt.active') || panel?.querySelector('.sidebar__hunt, a, button'))?.focus();
    const handleKey = (event) => {
      if (event.key !== 'Escape') return;
      onCloseFlyout();
      toggleRef.current?.focus();
    };
    const handlePointer = (event) => {
      if (!asideRef.current?.contains(event.target)) onCloseFlyout();
    };
    window.addEventListener('keydown', handleKey);
    document.addEventListener('pointerdown', handlePointer);
    return () => {
      window.removeEventListener('keydown', handleKey);
      document.removeEventListener('pointerdown', handlePointer);
    };
  }, [isFlyoutOpen, onCloseFlyout]);

  const swipe = useSwipeToClose(asideRef, onClose);
  const flyoutLabel = isFlyoutOpen ? t('nav.hideHunts') : t('nav.showHunts');

  return (
    <aside
      ref={asideRef}
      className={`sidebar ${isOpen ? 'sidebar--open' : ''} ${isRail ? 'sidebar--rail' : ''} ${isFlyoutOpen ? 'sidebar--flyout' : ''}`}
      aria-label={t('nav.main')}
      {...swipe}
    >
      <div className="sidebar__brand">
        <Link to={ROUTES.home} className="sidebar__logo" onClick={onClose} aria-label={settings.assistantName}>
          <BrandMark size={28} />
          {/* The drawn wordmark only fits the default name; a custom name falls back to text */}
          {settings.assistantName === APP.name ? (
            <Wordmark height={14} label={APP.name} />
          ) : (
            <span className="sidebar__brand-name">{settings.assistantName}</span>
          )}
        </Link>
        <div className="sidebar__brand-actions">
          <NotificationsBell className="sidebar__bell" />
          <IconButton icon="close" label={t('nav.closeMenu')} className="sidebar__close" onClick={onClose} />
        </div>
      </div>

      {/* Rail only: opens the Recent Hunts flyout beside the rail */}
      <button
        ref={toggleRef}
        type="button"
        className={`sidebar__expand ${isFlyoutOpen ? 'sidebar__expand--active' : ''}`}
        onClick={onToggleFlyout}
        aria-label={flyoutLabel}
        aria-expanded={isFlyoutOpen}
        aria-controls="sidebar-hunts-flyout"
        data-tip={isFlyoutOpen ? undefined : t('nav.showHunts')}
      >
        <Icon name="panelOpen" size={17} />
      </button>

      <div className="sidebar__actions">
        <Link to={ROUTES.home} className="sidebar__new-hunt" onClick={onClose} data-tip={t('nav.newChat')}>
          <Icon name="plus" size={16} strokeWidth={2.4} />
          <span className="sidebar__label">{t('nav.newChat')}</span>
          <Kbd>{shortcutLabel(SHORTCUTS.newChat)}</Kbd>
        </Link>
        {FEATURES.commandPalette && (
          <button type="button" className="sidebar__item sidebar__search" onClick={onOpenPalette} data-tip={t('nav.search')}>
            <Icon name="search" size={17} />
            <span className="sidebar__label">{t('nav.search')}</span>
            <Kbd>{shortcutLabel(SHORTCUTS.commandPalette)}</Kbd>
          </button>
        )}
      </div>

      <nav className="sidebar__nav" aria-label={t('nav.main')}>
        {NAV_ITEMS.map((item) => (
          <NavLink key={item.to} to={item.to} end={item.end} className="sidebar__item" onClick={onClose} data-tip={t(item.labelKey)}>
            <Icon name={item.icon} size={17} />
            <span className="sidebar__label">{t(item.labelKey)}</span>
          </NavLink>
        ))}
      </nav>

      {/* Mobile drawer: the hunt list lives inside the drawer */}
      <section className="sidebar__section" aria-labelledby="sidebar-hunts-title">
        <div className="sidebar__section-head">
          <h2 id="sidebar-hunts-title" className="sidebar__section-title">
            {t('nav.recentChats')}
          </h2>
          {chats.items.length > 0 && <span className="sidebar__count">{chats.items.length}</span>}
        </div>
        <RecentHunts chats={chats} onClose={onClose} />
      </section>

      <div className="sidebar__footer">
        <AccountMenu collapsed={isRail} onOpenShortcuts={onOpenShortcuts} />
      </div>

      {/* Edge tab on the rail: the same Recent Hunts toggle, easy to find */}
      <button type="button" className="sidebar__edge-tab" onClick={onToggleFlyout} aria-label={flyoutLabel} title={flyoutLabel} tabIndex={-1}>
        <Icon name={isFlyoutOpen ? 'chevronLeft' : 'chevronRight'} size={15} strokeWidth={2.2} />
      </button>

      {/* Desktop flyout: previous hunts beside the rail */}
      {isFlyoutOpen && (
        <div ref={flyoutRef} id="sidebar-hunts-flyout" className="sidebar__flyout" role="dialog" aria-labelledby="sidebar-flyout-title">
          <div className="sidebar__flyout-head">
            <h2 id="sidebar-flyout-title" className="sidebar__flyout-title">
              {t('nav.recentChats')}
            </h2>
            {chats.items.length > 0 && <span className="sidebar__count">{chats.items.length}</span>}
            <IconButton icon="close" label={t('common.close')} className="sidebar__flyout-close" size={16} onClick={onCloseFlyout} />
          </div>
          <RecentHunts chats={chats} onClose={onCloseFlyout} />
        </div>
      )}
    </aside>
  );
}

const SWIPE_CLOSE_PX = 70;

/*
  Mobile drawer: the panel tracks the finger while swiping left, then either
  closes (past the threshold) or springs back. Vertical scrolling wins if the
  gesture starts mostly vertical.
*/
function useSwipeToClose(ref, onClose) {
  const gesture = useRef(null);

  const reset = () => {
    const el = ref.current;
    if (!el) return;
    el.style.removeProperty('transform');
    el.style.removeProperty('transition');
  };

  return {
    onTouchStart: (event) => {
      const touch = event.touches[0];
      gesture.current = { x: touch.clientX, y: touch.clientY, dx: 0, axis: null };
    },
    onTouchMove: (event) => {
      const g = gesture.current;
      const el = ref.current;
      if (!g || !el) return;
      const touch = event.touches[0];
      const dx = touch.clientX - g.x;
      const dy = touch.clientY - g.y;
      if (!g.axis && Math.abs(dx) + Math.abs(dy) > 8) g.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      if (g.axis !== 'x') return;
      g.dx = Math.min(0, dx);
      el.style.transition = 'none';
      el.style.transform = `translateX(${g.dx}px)`;
    },
    onTouchEnd: () => {
      const g = gesture.current;
      gesture.current = null;
      reset();
      if (g?.axis === 'x' && -g.dx > SWIPE_CLOSE_PX) onClose();
    },
  };
}

function RecentHunts({ chats, onClose }) {
  if (chats.isLoading && chats.items.length === 0) {
    return (
      <div className="sidebar__hunts-loading" role="status" aria-label={t('common.loading')}>
        {Array.from({ length: 4 }, (_, index) => (
          <span key={index} />
        ))}
      </div>
    );
  }

  if (chats.error && chats.items.length === 0) {
    return (
      <button type="button" className="sidebar__text-button" onClick={chats.reload}>
        <Icon name="refresh" size={14} />
        {t('common.retry')}
      </button>
    );
  }

  if (chats.items.length === 0) {
    return (
      <div className="sidebar__empty">
        <p className="sidebar__empty-title">{t('nav.noChats')}</p>
        {/* Same as New Hunt */}
        <Link to={ROUTES.home} className="sidebar__empty-link" onClick={onClose}>
          {t('nav.startFirstHunt')}
        </Link>
      </div>
    );
  }

  return (
    <ul className="sidebar__hunts">
      {chats.items.map((chat) => (
        <li key={chat.id}>
          <NavLink to={ROUTES.chat(chat.id)} className="sidebar__hunt" onClick={onClose}>
            {/* Hunts keep running server-side; a pulsing dot marks the live ones */}
            {chat.status === 'running' && <span className="sidebar__hunt-live" role="img" aria-label={t('home.running')} />}
            <span className="sidebar__hunt-title">{chat.title || t('chat.untitled')}</span>
            <span className="sidebar__hunt-meta">{formatRelativeDate(chat.updatedAt)}</span>
          </NavLink>
        </li>
      ))}
      {chats.hasMore && (
        <li>
          <button type="button" className="sidebar__text-button" onClick={chats.loadMore}>
            {t('common.loadMore')}
          </button>
        </li>
      )}
    </ul>
  );
}
