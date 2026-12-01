import { useCallback, useEffect, useRef } from 'react';
import { Link, NavLink } from 'react-router-dom';
import BrandMark from '../components/brand/BrandMark';
import Wordmark from '../components/brand/Wordmark';
import Icon from '../components/Icon';
import IconButton from '../components/IconButton';
import Kbd from '../components/Kbd';
import { APP, FEATURES, NAV_ITEMS, ROUTES, SHORTCUTS, SIDEBAR } from '../config/app';
import { useChats } from '../context/ChatsContext';
import { useSettings } from '../context/SettingsContext';
import { shortcutLabel } from '../hooks/useHotkeys';
import { t } from '../i18n';
import { formatRelativeDate } from '../utils/date';
import AccountMenu from './AccountMenu';
import NotificationsBell from './NotificationsBell';
import './Sidebar.css';

const clampWidth = (width) => Math.min(SIDEBAR.maxWidth, Math.max(SIDEBAR.minWidth, Math.round(width)));

/*
  Desktop: a resizable column (drag the edge, double-click to reset) that can
  be closed and reopened (header button or Ctrl/Cmd+B). Width and open state
  are saved in settings (sidebarWidth, sidebarCollapsed).
  Mobile (<= 760px): an off-canvas drawer with an overlay; swipe left to close.
*/
export default function Sidebar({ isOpen, onClose, onOpenPalette, onOpenShortcuts, onToggleDesktop }) {
  const { settings, updateSetting } = useSettings();
  const chats = useChats();
  const asideRef = useRef(null);
  const isCollapsed = Boolean(settings.sidebarCollapsed);
  const width = clampWidth(settings.sidebarWidth || SIDEBAR.defaultWidth);

  // Mobile drawer: Escape closes it and focus moves inside while it's open
  useEffect(() => {
    if (!isOpen) return undefined;
    asideRef.current?.querySelector('a, button')?.focus();
    const handleKey = (event) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, onClose]);

  const startResize = useCallback(
    (event) => {
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = width;
      const aside = asideRef.current;
      aside?.classList.add('sidebar--resizing');

      const onMove = (moveEvent) => {
        // Live preview through the CSS variable; saved once on release
        aside?.style.setProperty('--sidebar-live-width', `${clampWidth(startWidth + moveEvent.clientX - startX)}px`);
      };
      const onUp = (upEvent) => {
        aside?.classList.remove('sidebar--resizing');
        aside?.style.removeProperty('--sidebar-live-width');
        updateSetting('sidebarWidth', clampWidth(startWidth + upEvent.clientX - startX));
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [width, updateSetting],
  );

  const resizeWithKeys = (event) => {
    const step = event.shiftKey ? 32 : 8;
    if (event.key === 'ArrowLeft') updateSetting('sidebarWidth', clampWidth(width - step));
    if (event.key === 'ArrowRight') updateSetting('sidebarWidth', clampWidth(width + step));
  };

  const swipe = useSwipeToClose(onClose);

  return (
    <aside
      ref={asideRef}
      className={`sidebar ${isOpen ? 'sidebar--open' : ''} ${isCollapsed ? 'sidebar--collapsed' : ''}`}
      style={{ '--sidebar-saved-width': `${width}px` }}
      aria-label={t('nav.main')}
      aria-hidden={isCollapsed && !isOpen ? true : undefined}
      inert={isCollapsed && !isOpen ? true : undefined}
      {...swipe}
    >
      <div className="sidebar__brand">
        <Link to={ROUTES.home} className="sidebar__logo" onClick={onClose} aria-label={settings.assistantName}>
          <BrandMark size={26} />
          {/* The drawn wordmark only fits the default name; a custom name falls back to text */}
          {settings.assistantName === APP.name ? (
            <Wordmark height={14} label={APP.name} />
          ) : (
            <span className="sidebar__brand-name">{settings.assistantName}</span>
          )}
        </Link>
        <NotificationsBell className="sidebar__bell" />
        <IconButton icon="panelClose" label={t('nav.closeSidebar')} className="sidebar__collapse" size={17} onClick={onToggleDesktop} />
        <IconButton icon="close" label={t('nav.closeMenu')} className="sidebar__close" onClick={onClose} />
      </div>

      <div className="sidebar__actions">
        <Link to={ROUTES.home} className="sidebar__new-chat" onClick={onClose}>
            <Icon name="plus" size={16} />
            <span className="sidebar__label">{t('nav.newChat')}</span>
            <Kbd>{shortcutLabel(SHORTCUTS.newChat)}</Kbd>
          </Link>
        {FEATURES.commandPalette && (
          <button className="sidebar__search" onClick={onOpenPalette}>
              <Icon name="search" size={16} />
              <span className="sidebar__label">{t('nav.search')}</span>
              <Kbd>{shortcutLabel(SHORTCUTS.commandPalette)}</Kbd>
            </button>
        )}
      </div>

      <nav className="sidebar__nav" aria-label={t('nav.main')}>
        {NAV_ITEMS.map((item) => (
          <NavLink key={item.to} to={item.to} end={item.end} className="sidebar__link" onClick={onClose}>
            <Icon name={item.icon} size={17} />
            <span className="sidebar__label">{t(item.labelKey)}</span>
          </NavLink>
        ))}
      </nav>

      <section className="sidebar__section" aria-labelledby="sidebar-chats-title">
        <h2 id="sidebar-chats-title" className="sidebar__section-title">
          {t('nav.recentChats')}
        </h2>
        <RecentHunts chats={chats} onClose={onClose} />
      </section>

      <div className="sidebar__footer">
        <AccountMenu onOpenShortcuts={onOpenShortcuts} />
      </div>

      <div
        className="sidebar__resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label={t('nav.resize')}
        aria-valuemin={SIDEBAR.minWidth}
        aria-valuemax={SIDEBAR.maxWidth}
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={startResize}
        onDoubleClick={() => updateSetting('sidebarWidth', SIDEBAR.defaultWidth)}
        onKeyDown={resizeWithKeys}
        title={t('nav.resizeHint')}
      />
    </aside>
  );
}

const SWIPE_CLOSE_PX = 60;

// Mobile drawer: a leftward swipe closes it
function useSwipeToClose(onClose) {
  const startX = useRef(null);
  return {
    onTouchStart: (event) => {
      startX.current = event.touches[0].clientX;
    },
    onTouchEnd: (event) => {
      if (startX.current === null) return;
      if (startX.current - event.changedTouches[0].clientX > SWIPE_CLOSE_PX) onClose();
      startX.current = null;
    },
  };
}

function RecentHunts({ chats, onClose }) {
  if (chats.isLoading && chats.items.length === 0) {
    return (
      <div className="sidebar__chats-loading" role="status" aria-label={t('common.loading')}>
        {Array.from({ length: 3 }, (_, index) => (
          <span key={index} />
        ))}
      </div>
    );
  }

  if (chats.error && chats.items.length === 0) {
    return (
      <button className="sidebar__chats-retry" onClick={chats.reload}>
        <Icon name="refresh" size={14} />
        {t('common.retry')}
      </button>
    );
  }

  if (chats.items.length === 0) {
    return (
      <div className="sidebar__empty">
        <span className="sidebar__empty-icon">
          <Icon name="scope" size={16} />
        </span>
        <p className="sidebar__empty-title">{t('nav.noChats')}</p>
        <p className="sidebar__empty-body">{t('nav.noChatsBody')}</p>
        <Link to={ROUTES.home} className="sidebar__empty-cta" onClick={onClose}>
          <Icon name="plus" size={14} />
          {t('nav.newChat')}
        </Link>
      </div>
    );
  }

  return (
    <ul className="sidebar__chats">
      {chats.items.map((chat) => (
        <li key={chat.id}>
          <NavLink to={ROUTES.chat(chat.id)} className="sidebar__chat" onClick={onClose}>
            {/* Hunts keep running server-side; a dot marks the ones still working */}
            {chat.status === 'running' && <span className="sidebar__chat-live" aria-label={t('home.running')} />}
            <span className="sidebar__chat-title">{chat.title || t('chat.untitled')}</span>
            <span className="sidebar__chat-meta">{formatRelativeDate(chat.updatedAt)}</span>
          </NavLink>
        </li>
      ))}
      {chats.hasMore && (
        <li>
          <button className="sidebar__chats-more" onClick={chats.loadMore}>
            {t('common.loadMore')}
          </button>
        </li>
      )}
    </ul>
  );
}
