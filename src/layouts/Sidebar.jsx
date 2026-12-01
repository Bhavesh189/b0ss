import { useEffect } from 'react';
import { NavLink, useNavigate } from 'react-router-dom';
import Icon from '../components/Icon';
import BossOrb from '../components/BossOrb';
import { useSettings } from '../context/SettingsContext';
import { useAsync } from '../hooks/useAsync';
import { getChats } from '../services/api';
import { formatRelativeDate } from '../utils/date';
import './Sidebar.css';

const navItems = [
  { to: '/', label: 'Chat', icon: 'chat', end: true },
  { to: '/goals', label: 'Goals', icon: 'goal' },
  { to: '/feed', label: 'Feed', icon: 'feed' },
  { to: '/ideas', label: 'Ideas', icon: 'idea' },
  { to: '/library', label: 'Library', icon: 'library' },
  { to: '/spaces', label: 'Spaces', icon: 'spaces' },
];

export default function Sidebar({ isOpen, onClose }) {
  const navigate = useNavigate();
  const { settings, toggleTheme } = useSettings();
  const { data: chats } = useAsync(getChats);

  // Close the mobile drawer with Escape
  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (event) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, onClose]);

  const sideChats = chats?.filter((chat) => chat.id !== 'main') ?? [];

  return (
    <aside className={`sidebar ${isOpen ? 'sidebar--open' : ''}`}>
      <div className="sidebar__brand">
        <BossOrb size={28} />
        <span className="sidebar__brand-name">{settings.assistantName}</span>
        <button className="sidebar__close" onClick={onClose} aria-label="Close menu">
          <Icon name="close" />
        </button>
      </div>

      <button
        className="sidebar__new-chat"
        onClick={() => {
          navigate('/chat/new');
          onClose();
        }}
      >
        <Icon name="plus" size={18} />
        New chat
      </button>

      <nav className="sidebar__nav" aria-label="Main">
        {navItems.map((item) => (
          <NavLink key={item.to} to={item.to} end={item.end} className="sidebar__link" onClick={onClose}>
            <Icon name={item.icon} size={19} />
            {item.label}
          </NavLink>
        ))}
      </nav>

      <div className="sidebar__section">
        <p className="sidebar__section-title">Side chats</p>
        <ul className="sidebar__chats">
          {sideChats.map((chat) => (
            <li key={chat.id}>
              <NavLink to={`/chat/${chat.id}`} className="sidebar__chat" onClick={onClose}>
                <span className="sidebar__chat-title">{chat.title}</span>
                <span className="sidebar__chat-meta">{formatRelativeDate(chat.updatedAt)}</span>
              </NavLink>
            </li>
          ))}
        </ul>
      </div>

      <div className="sidebar__footer">
        <NavLink to="/settings" className="sidebar__profile" onClick={onClose}>
          <span className="sidebar__avatar">{settings.userName.charAt(0)}</span>
          <span className="sidebar__profile-name">{settings.userName}</span>
          <Icon name="settings" size={18} />
        </NavLink>
        <button
          className="sidebar__icon-button"
          onClick={toggleTheme}
          aria-label={`Switch to ${settings.theme === 'dark' ? 'light' : 'dark'} mode`}
        >
          <Icon name={settings.theme === 'dark' ? 'sun' : 'moon'} size={18} />
        </button>
      </div>
    </aside>
  );
}
