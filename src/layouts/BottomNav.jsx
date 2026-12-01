import { NavLink } from 'react-router-dom';
import Icon from '../components/Icon';
import { MOBILE_TABS } from '../config/app';
import { t } from '../i18n';
import './BottomNav.css';

// Mobile-only tab bar. Hidden on desktop where the sidebar is visible.
export default function BottomNav() {
  return (
    <nav className="bottom-nav" aria-label={t('nav.main')}>
      {MOBILE_TABS.map((tab) => (
        <NavLink key={tab.to} to={tab.to} end={tab.end} className="bottom-nav__tab">
          <Icon name={tab.icon} size={21} />
          <span>{t(tab.labelKey)}</span>
        </NavLink>
      ))}
    </nav>
  );
}
