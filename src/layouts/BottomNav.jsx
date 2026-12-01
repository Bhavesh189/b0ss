import { NavLink } from 'react-router-dom';
import Icon from '../components/Icon';
import './BottomNav.css';

const tabs = [
  { to: '/', label: 'Chat', icon: 'chat', end: true },
  { to: '/goals', label: 'Goals', icon: 'goal' },
  { to: '/feed', label: 'Feed', icon: 'feed' },
  { to: '/library', label: 'Library', icon: 'library' },
  { to: '/settings', label: 'Settings', icon: 'settings' },
];

// Mobile-only tab bar. Hidden on desktop where the sidebar is visible.
export default function BottomNav() {
  return (
    <nav className="bottom-nav" aria-label="Tabs">
      {tabs.map((tab) => (
        <NavLink key={tab.to} to={tab.to} end={tab.end} className="bottom-nav__tab">
          <Icon name={tab.icon} size={21} />
          <span>{tab.label}</span>
        </NavLink>
      ))}
    </nav>
  );
}
