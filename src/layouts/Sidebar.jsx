import { useEffect, useRef } from 'react';
import { Link, NavLink } from 'react-router-dom';
import Avatar from '../components/Avatar';
import BossOrb from '../components/BossOrb';
import Icon from '../components/Icon';
import IconButton from '../components/IconButton';
import Kbd from '../components/Kbd';
import { FEATURES, NAV_ITEMS, ROUTES, SHORTCUTS } from '../config/app';
import { useAuth } from '../context/AuthContext';
import { useChats } from '../context/ChatsContext';
import { useSettings } from '../context/SettingsContext';
import { shortcutLabel } from '../hooks/useHotkeys';
import { t } from '../i18n';
import { isMockMode } from '../services';
import { formatRelativeDate } from '../utils/date';
import './Sidebar.css';

export default function Sidebar({ isOpen, onClose, onOpenPalette }) {
  const { settings, toggleTheme } = useSettings();
  const { user } = useAuth();
  const chats = useChats();
  const asideRef = useRef(null);

  // Mobile drawer: Escape closes it and focus moves inside while it's open
  useEffect(() => {
    if (!isOpen) return undefined;
    asideRef.current?.querySelector('a, button')?.focus();
    const handleKey = (event) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, onClose]);

  const nextTheme = settings.theme === 'dark' ? 'light' : 'dark';

  return (
    <aside ref={asideRef} className={`sidebar ${isOpen ? 'sidebar--open' : ''}`} aria-label={t('nav.main')}>
      <div className="sidebar__brand">
        <BossOrb size={28} />
        <span className="sidebar__brand-name">{settings.assistantName}</span>
        {isMockMode && (
          <span className="sidebar__demo" title={t('demo.hint')}>
            {t('demo.badge')}
          </span>
        )}
        <IconButton icon="close" label={t('nav.closeMenu')} className="sidebar__close" onClick={onClose} />
      </div>

      <div className="sidebar__actions">
        <Link to={ROUTES.home} className="sidebar__new-chat" onClick={onClose}>
          <Icon name="plus" size={18} />
          <span>{t('nav.newChat')}</span>
          <Kbd>{shortcutLabel(SHORTCUTS.newChat)}</Kbd>
        </Link>
        {FEATURES.commandPalette && (
          <button className="sidebar__search" onClick={onOpenPalette}>
            <Icon name="search" size={17} />
            <span>{t('nav.search')}</span>
            <Kbd>{shortcutLabel(SHORTCUTS.commandPalette)}</Kbd>
          </button>
        )}
      </div>

      <nav className="sidebar__nav" aria-label={t('nav.main')}>
        {NAV_ITEMS.map((item) => (
          <NavLink key={item.to} to={item.to} end={item.end} className="sidebar__link">
            <Icon name={item.icon} size={19} />
            {t(item.labelKey)}
          </NavLink>
        ))}
      </nav>

      <section className="sidebar__section" aria-labelledby="sidebar-chats-title">
        <h2 id="sidebar-chats-title" className="sidebar__section-title">
          {t('nav.recentChats')}
        </h2>
        <RecentChats chats={chats} />
      </section>

      <div className="sidebar__footer">
        <NavLink to={ROUTES.settings} className="sidebar__profile">
          <Avatar name={user?.name} src={user?.avatarUrl} size={32} />
          <span className="sidebar__profile-text">
            <span className="sidebar__profile-name">{user?.name ?? '\u00a0'}</span>
            <span className="sidebar__profile-meta">{t('nav.settings')}</span>
          </span>
        </NavLink>
        <IconButton
          icon={settings.theme === 'dark' ? 'sun' : 'moon'}
          label={t('nav.switchTheme', { theme: t(`settings.${nextTheme}`).toLowerCase() })}
          onClick={toggleTheme}
        />
      </div>
    </aside>
  );
}

function RecentChats({ chats }) {
  if (chats.isLoading && chats.items.length === 0) {
    return (
      <div className="sidebar__chats-loading" role="status" aria-label={t('common.loading')}>
        {Array.from({ length: 4 }, (_, index) => (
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

  if (chats.items.length === 0) return <p className="sidebar__empty">{t('nav.noChats')}</p>;

  return (
    <ul className="sidebar__chats">
      {chats.items.map((chat) => (
        <li key={chat.id}>
          <NavLink to={ROUTES.chat(chat.id)} className="sidebar__chat">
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
