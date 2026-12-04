import { useEffect, useRef, useState } from 'react';
import { Link, NavLink } from 'react-router-dom';
import BrandMark from '../components/brand/BrandMark';
import Wordmark from '../components/brand/Wordmark';
import Icon from '../components/Icon';
import IconButton from '../components/IconButton';
import Kbd from '../components/Kbd';
import { APP, NAV_ITEMS, ROUTES, SHORTCUTS } from '../config/app';
import { useAuth } from '../context/AuthContext';
import { useChats } from '../context/ChatsContext';
import { useSettings } from '../context/SettingsContext';
import { shortcutLabel } from '../hooks/useHotkeys';
import { t } from '../i18n';
import { formatRelativeDate } from '../utils/date';
import AccountMenu from './AccountMenu';
import NotificationsBell from './NotificationsBell';
import './Sidebar.css';
import './navIconMotion.css';

/*
  The app sidebar.

  Desktop (> 760px): a permanent icon rail, like Muse. The "Previous Hunts"
  button at the top of the rail (or Ctrl/Cmd+B) slides a real sidebar out
  beside the rail with the previous hunts. It sits in the layout (the page
  moves over to make room), not over the page, and stays open while you
  move between hunts until you close it (button, Ctrl/Cmd+B, or Escape
  inside it).

  Nav icons play a short line animation on hover / keyboard focus (and once
  on tap); see navIconMotion.css.

  Mobile (<= 760px): an off-canvas drawer over a dimmed backdrop with full
  labels and the hunt list. It follows the finger while you swipe left and
  closes past a threshold.
*/
export default function Sidebar({ isOpen, onClose, onOpenPalette, onOpenShortcuts, isFlyoutOpen, onToggleFlyout, onCloseFlyout }) {
  const { settings } = useSettings();
  const { user } = useAuth();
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

  // Desktop hunts sidebar: Escape while inside it closes it (focus back on the toggle)
  const onPanelKeyDown = (event) => {
    if (event.key !== 'Escape') return;
    onCloseFlyout();
    toggleRef.current?.focus();
  };

  const swipe = useSwipeToClose(asideRef, onClose);
  const flyoutLabel = isFlyoutOpen ? t('nav.hideHunts') : t('nav.showHunts');

  return (
    <>
    <aside
      ref={asideRef}
      onPointerDown={playIconOnTap}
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

      {/* Rail only: opens the Previous Hunts flyout beside the rail */}
      <button
        ref={toggleRef}
        type="button"
        className={`sidebar__expand ${isFlyoutOpen ? 'sidebar__expand--active' : ''}`}
        onClick={onToggleFlyout}
        aria-label={flyoutLabel}
        aria-expanded={isFlyoutOpen}
        aria-controls="sidebar-hunts-flyout"
        data-tip={isFlyoutOpen ? undefined : t('nav.showHunts')}
        data-anim="history"
      >
        <Icon name="history" size={18} />
      </button>

      {/*
        Rail only: the bell lives in the brand row, which the rail hides, so
        without this second slot notifications were unreachable on desktop
        (the brand-actions bell is only visible in the open drawer).
      */}
      <div className="sidebar__rail-bell">
        <NotificationsBell className="sidebar__bell" />
      </div>

      <div className="sidebar__actions">
        <Link to={ROUTES.home} className="sidebar__new-hunt" onClick={onClose} data-tip={t('nav.newChat')} data-anim="plus">
          <Icon name="plus" size={16} strokeWidth={2.4} />
          <span className="sidebar__label">{t('nav.newChat')}</span>
          <Kbd>{shortcutLabel(SHORTCUTS.newChat)}</Kbd>
        </Link>
      </div>

      <nav className="sidebar__nav" aria-label={t('nav.main')}>
        {NAV_ITEMS.map((item) => (
          <NavLink key={item.to} to={item.to} end={item.end} className="sidebar__item" onClick={onClose} data-tip={t(item.labelKey)} data-anim={item.icon}>
            <Icon name={item.icon} size={17} />
            <span className="sidebar__label">{t(item.labelKey)}</span>
          </NavLink>
        ))}
        {/* Admins only (server says isAdmin). Every /admin API route checks again on the server. */}
        {user?.isAdmin && (
          <NavLink to={ROUTES.admin} className="sidebar__item sidebar__item--admin" onClick={onClose} data-tip="Admin" data-anim="admin">
            <Icon name="admin" size={17} />
            <span className="sidebar__label">Admin</span>
          </NavLink>
        )}
      </nav>

      {/* Mobile drawer: the hunt list lives inside the drawer */}
      <section className="sidebar__section" aria-labelledby="sidebar-hunts-title">
        <div className="sidebar__section-head">
          <h2 id="sidebar-hunts-title" className="sidebar__section-title">
            {t('nav.recentChats')}
          </h2>
          {chats.items.length > 0 && <span className="sidebar__count">{chats.items.length}</span>}
        </div>
        <RecentHunts chats={chats} onClose={onClose} searchable />
      </section>

      <div className="sidebar__footer">
        <AccountMenu collapsed={isRail} onOpenShortcuts={onOpenShortcuts} />
      </div>

    </aside>

      {/* Desktop: previous hunts as a real sidebar beside the rail (in the layout, not over it) */}
      <div className={`hunts-panel ${isFlyoutOpen ? 'hunts-panel--open' : ''}`} inert={!isFlyoutOpen}>
        <section ref={flyoutRef} id="sidebar-hunts-flyout" className="hunts-panel__inner" aria-labelledby="sidebar-flyout-title" onKeyDown={onPanelKeyDown}>
          <div className="sidebar__flyout-head">
            <h2 id="sidebar-flyout-title" className="sidebar__flyout-title">
              {t('nav.showHunts')}
            </h2>
            {chats.items.length > 0 && <span className="sidebar__count">{chats.items.length}</span>}
            <button type="button" className="sidebar__flyout-close" onClick={onCloseFlyout} aria-label={t('nav.hideHunts')} title={t('nav.hideHunts')}>
              <Icon name="chevronsLeft" size={17} strokeWidth={2} />
            </button>
          </div>
          <Link to={ROUTES.home} className="hunts-panel__new" data-anim="plus" onPointerDown={playIconOnTap}>
            <Icon name="plus" size={15} strokeWidth={2.4} />
            {t('nav.newChat')}
          </Link>
          <RecentHunts chats={chats} onClose={() => {}} searchable />
        </section>
      </div>
    </>
  );
}

/*
  Touch has no hover: a tap on a nav item plays its icon animation once.
  A data attribute (not a class) so React re-renders don't cut it short.
*/
function playIconOnTap(event) {
  if (event.pointerType === 'mouse') return;
  const item = event.target.closest?.('[data-anim]');
  if (!item) return;
  item.removeAttribute('data-play');
  void item.offsetWidth; // restart the animation if tapped again
  item.setAttribute('data-play', '');
  clearTimeout(item.__playTimer);
  item.__playTimer = setTimeout(() => item.removeAttribute('data-play'), 700);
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

/*
  The hunt list (drawer and Previous Hunts sidebar). With `searchable`, a
  search box above it filters the loaded hunts by title as you type (shown
  once there are hunts to search).
*/
function RecentHunts({ chats, onClose, searchable = false }) {
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const visible = q ? chats.items.filter((chat) => (chat.title || t('chat.untitled')).toLowerCase().includes(q)) : chats.items;
  const search = searchable && chats.items.length > 0 && (
    <label className="hunts-search" data-anim="search">
      <Icon name="search" size={15} />
      <input
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => event.key === 'Escape' && query && (event.stopPropagation(), setQuery(''))}
        placeholder={t('nav.searchHunts')}
        aria-label={t('nav.searchHunts')}
        autoComplete="off"
        spellCheck={false}
      />
    </label>
  );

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
        <p className="sidebar__empty-body">{t('nav.noChatsBody')}</p>
        {/* Same as New Hunt */}
        <Link to={ROUTES.home} className="sidebar__empty-cta" onClick={onClose}>
          <Icon name="plus" size={14} strokeWidth={2.4} />
          {t('nav.startFirstHunt')}
        </Link>
      </div>
    );
  }

  return (
    <>
    {search}
    {visible.length === 0 && <p className="hunts-search__none">{t('nav.noHuntsMatch')}</p>}
    <ul className="sidebar__hunts">
      {visible.map((chat) => (
        <li key={chat.id}>
          <NavLink to={ROUTES.chat(chat.id)} className="sidebar__hunt" onClick={onClose}>
            {/* Hunts keep running server-side; a pulsing dot marks the live ones */}
            {chat.status === 'running' && <span className="sidebar__hunt-live" role="img" aria-label={t('home.running')} />}
            <span className="sidebar__hunt-title">{chat.title || t('chat.untitled')}</span>
            <span className="sidebar__hunt-meta">{formatRelativeDate(chat.updatedAt)}</span>
          </NavLink>
        </li>
      ))}
      {chats.hasMore && !q && (
        <li>
          <button type="button" className="sidebar__text-button" onClick={chats.loadMore}>
            {t('common.loadMore')}
          </button>
        </li>
      )}
    </ul>
    </>
  );
}
