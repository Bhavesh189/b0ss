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
import { displayChatTitle } from '../features/chat/chatTitle';
import NotificationsBell from './NotificationsBell';
import { matchesHuntSearch } from './huntSearch';
import {
  EDGE_DRAG_START_PX,
  EDGE_HOLD_MS,
  drawerRevealFromPointer,
  edgeProgress,
  panelWidthFromPointer,
  snapOpen,
} from './sidebarEdgeLogic';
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
export default function Sidebar({ isOpen, onClose, onOpenDrawer, onOpenPalette, onOpenShortcuts, isFlyoutOpen, onToggleFlyout, onCloseFlyout, onSetFlyout }) {
  const { settings } = useSettings();
  const { user } = useAuth();
  const chats = useChats();
  const asideRef = useRef(null);
  const panelRef = useRef(null);
  const flyoutRef = useRef(null);
  const toggleRef = useRef(null);
  // Desktop is always the rail; the mobile drawer (isOpen) always shows labels.
  const isRail = !isOpen;

  // Mobile drawer: Escape closes it and focus moves inside while it's open
  useEffect(() => {
    if (!isOpen) return undefined;
    asideRef.current?.querySelector('a, button')?.focus({ preventScroll: true });
    const handleKey = (event) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, onClose]);

  // Desktop hunts sidebar: Escape while inside it closes it (focus back on the toggle)
  const onPanelKeyDown = (event) => {
    if (event.key !== 'Escape') return;
    onCloseFlyout();
    toggleRef.current?.focus({ preventScroll: true });
  };

  const swipe = useSwipeToClose(asideRef, onClose);
  const flyoutLabel = isFlyoutOpen ? t('nav.hideHunts') : t('nav.showHunts');

  // Bhavesh: tapping the B0SS logo / brand row while the sidebar is open
  // closes it (like Muse); when it's shut the logo is just Home.
  const onLogoClick = (event) => {
    if (isOpen) {
      event.preventDefault();
      onClose();
    } else if (isFlyoutOpen) {
      event.preventDefault();
      onCloseFlyout();
    }
  };
  const onBrandClick = (event) => {
    if (event.target !== event.currentTarget) return;
    if (isOpen) onClose();
    else if (isFlyoutOpen) onCloseFlyout();
  };

  return (
    <>
    <aside
      ref={asideRef}
      onPointerDown={playIconOnTap}
      className={`sidebar ${isOpen ? 'sidebar--open' : ''} ${isRail ? 'sidebar--rail' : ''} ${isFlyoutOpen ? 'sidebar--flyout' : ''}`}
      aria-label={t('nav.main')}
      {...swipe}
    >
      <div className="sidebar__brand" onClick={onBrandClick}>
        <Link to={ROUTES.home} className="sidebar__logo" onClick={onLogoClick} aria-label={settings.assistantName}>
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
      <div ref={panelRef} className={`hunts-panel ${isFlyoutOpen ? 'hunts-panel--open' : ''}`} inert={!isFlyoutOpen}>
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

      <SidebarEdge
        isDrawerOpen={isOpen}
        isFlyoutOpen={isFlyoutOpen}
        asideRef={asideRef}
        panelRef={panelRef}
        onOpenDrawer={onOpenDrawer}
        onCloseDrawer={onClose}
        onSetFlyout={onSetFlyout}
      />
    </>
  );
}

const RAIL_WIDTH = 80;
const HUNTS_WIDTH = 280;

/*
  The edge line (Bhavesh, like Muse's): a slim line on the sidebar's edge.
  Click/tap it to open or close; hold it (it thickens) and drag to pull the
  sidebar open or push it shut from anywhere along the edge. Desktop drives
  the Previous Hunts panel width; mobile drives the drawer reveal, with the
  backdrop following via a CSS variable. Keyboard: it's a real button.
*/
function SidebarEdge({ isDrawerOpen, isFlyoutOpen, asideRef, panelRef, onOpenDrawer, onCloseDrawer, onSetFlyout }) {
  const drag = useRef(null);
  const suppressClick = useRef(false);
  const [held, setHeld] = useState(false);
  const [dragging, setDragging] = useState(false);
  const isMobile = () => window.matchMedia('(max-width: 760px)').matches;
  const open = isDrawerOpen || isFlyoutOpen;

  const clearInline = () => {
    const panel = panelRef.current;
    if (panel) {
      panel.style.removeProperty('width');
      panel.style.removeProperty('transition');
      panel.style.removeProperty('border-right-color');
      const inner = panel.querySelector('.hunts-panel__inner');
      inner?.style.removeProperty('opacity');
      inner?.style.removeProperty('transform');
      inner?.style.removeProperty('transition');
    }
    const aside = asideRef.current;
    if (aside) {
      aside.style.removeProperty('transform');
      aside.style.removeProperty('transition');
      aside.style.removeProperty('visibility');
    }
    document.documentElement.style.removeProperty('--drawer-progress');
  };

  const applyDrag = (reveal) => {
    const d = drag.current;
    if (!d) return;
    if (d.mobile) {
      const aside = asideRef.current;
      if (aside) {
        aside.style.transition = 'none';
        aside.style.visibility = 'visible';
        aside.style.transform = `translateX(${reveal - d.full}px)`;
      }
      document.documentElement.style.setProperty('--drawer-progress', String(edgeProgress(reveal, d.full)));
    } else {
      const panel = panelRef.current;
      if (panel) {
        panel.style.transition = 'none';
        panel.style.width = `${reveal}px`;
        panel.style.borderRightColor = reveal > 0 ? 'var(--border)' : 'transparent';
        const inner = panel.querySelector('.hunts-panel__inner');
        if (inner) {
          inner.style.transition = 'none';
          inner.style.opacity = String(edgeProgress(reveal, d.full));
          inner.style.transform = `translateX(${-14 * (1 - edgeProgress(reveal, d.full))}px)`;
        }
      }
    }
    d.handle.style.left = `${(d.mobile ? reveal : RAIL_WIDTH + reveal) - 9}px`;
  };

  const finish = (event, cancelled = false) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    clearTimeout(d.holdTimer);
    setHeld(false);
    setDragging(false);
    d.handle.style.removeProperty('left');
    if (!d.moved) {
      clearInline();
      return; // plain click: onClick toggles
    }
    suppressClick.current = true;
    const velocity = d.lastT ? (event.clientX - d.lastX) / Math.max(1, event.timeStamp - d.lastT) : 0;
    const shouldOpen = !cancelled && snapOpen(d.reveal, d.full, velocity);
    // Animate from the dragged position to the snapped one, then hand
    // control back to the stylesheet.
    const target = shouldOpen ? d.full : 0;
    const settle = () => {
      clearInline();
      if (d.mobile) (shouldOpen ? onOpenDrawer : onCloseDrawer)?.();
      else onSetFlyout?.(shouldOpen);
    };
    if (d.mobile) {
      const aside = asideRef.current;
      if (aside) {
        aside.style.transition = 'transform 260ms cubic-bezier(0.32, 0.72, 0, 1)';
        aside.style.transform = `translateX(${target - d.full}px)`;
      }
      document.documentElement.style.setProperty('--drawer-progress', shouldOpen ? '1' : '0');
    } else {
      const panel = panelRef.current;
      if (panel) {
        panel.style.transition = 'width 280ms cubic-bezier(0.32, 0.72, 0, 1)';
        panel.style.width = `${target}px`;
      }
    }
    window.setTimeout(settle, 290);
  };

  const onPointerDown = (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    const mobile = isMobile();
    const full = mobile ? Math.min(window.innerWidth * 0.86, 320) : HUNTS_WIDTH;
    const startReveal = mobile ? (isDrawerOpen ? full : 0) : isFlyoutOpen ? full : 0;
    drag.current = {
      mobile,
      full,
      startX: event.clientX,
      startReveal,
      reveal: startReveal,
      moved: false,
      lastX: event.clientX,
      lastT: event.timeStamp,
      handle: event.currentTarget,
      holdTimer: window.setTimeout(() => setHeld(true), EDGE_HOLD_MS),
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (event) => {
    const d = drag.current;
    if (!d) return;
    const dx = event.clientX - d.startX;
    if (!d.moved && Math.abs(dx) < EDGE_DRAG_START_PX) return;
    if (!d.moved) {
      d.moved = true;
      setDragging(true);
      setHeld(true);
    }
    d.lastX = event.clientX;
    d.lastT = event.timeStamp;
    // Reveal follows the pointer, anchored where the grab started so the
    // line never jumps out from under the finger.
    const pointerReveal = d.mobile
      ? drawerRevealFromPointer(event.clientX, d.full)
      : panelWidthFromPointer(event.clientX, RAIL_WIDTH, d.full);
    const grabOffset = (d.mobile ? d.startX : d.startX - RAIL_WIDTH) - d.startReveal;
    d.reveal = Math.min(d.full, Math.max(0, pointerReveal - grabOffset));
    applyDrag(d.reveal);
  };

  const onClick = () => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    if (isMobile()) (isDrawerOpen ? onCloseDrawer : onOpenDrawer)?.();
    else onSetFlyout?.(!isFlyoutOpen);
  };

  return (
    <button
      type="button"
      className={`sidebar-edge ${open ? 'sidebar-edge--open' : ''} ${held ? 'sidebar-edge--held' : ''} ${dragging ? 'sidebar-edge--dragging' : ''}`}
      aria-label={open ? t('nav.closeSidebar') : t('nav.openSidebar')}
      aria-expanded={open}
      title={open ? t('nav.closeSidebar') : t('nav.openSidebar')}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => finish(event)}
      onPointerCancel={(event) => finish(event, true)}
      onClick={onClick}
    >
      <span className="sidebar-edge__line" aria-hidden="true" />
    </button>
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
  const visible = query.trim()
    ? chats.items.filter((chat) => matchesHuntSearch(chat.title || t('chat.untitled'), query))
    : chats.items;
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
            <span className="sidebar__hunt-title">{displayChatTitle(chat.title) || t('chat.untitled')}</span>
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
