import { useEffect } from 'react';
import { Link, Navigate, NavLink, useParams } from 'react-router-dom';
import Icon from '../components/Icon';
import { ROUTES, SETTINGS_SECTIONS } from '../config/app';
import { env } from '../config/env';
import { useAuth } from '../context/AuthContext';
import ArmorySection from '../features/settings/ArmorySection';
import ConnectorsSection from '../features/settings/ConnectorsSection';
import DataSection from '../features/settings/DataSection';
import GeneralSection from '../features/settings/GeneralSection';
import HelpSection from '../features/settings/HelpSection';
import LegalSection from '../features/settings/LegalSection';
import PermissionsSection from '../features/settings/PermissionsSection';
import VoiceSection from '../features/settings/VoiceSection';
import WalletSection from '../features/settings/WalletSection';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { t } from '../i18n';
import '../features/settings/Settings.css';

// Null-prototype: section comes from the URL, so /settings/constructor
// must miss (and redirect), never resolve to Object itself as a component.
const SECTION_COMPONENTS = Object.assign(Object.create(null), {
  general: GeneralSection,
  connectors: ConnectorsSection,
  wallet: WalletSection,
  armory: ArmorySection,
  permissions: PermissionsSection,
  data: DataSection,
  voice: VoiceSection,
  help: HelpSection,
  legal: LegalSection,
});

/*
  /settings/:section. Desktop: left nav + the chosen section (defaults to
  General). Mobile: /settings is the section list and each section opens as
  its own screen with a back link, like native settings apps.
*/
export default function SettingsPage() {
  const { section } = useParams();
  const { user } = useAuth();
  const isMobile = useMediaQuery('(max-width: 760px)');
  const isGuest = env.isStandby || Boolean(user?.isGuest);

  if (section && !SECTION_COMPONENTS[section]) return <Navigate to={ROUTES.settings} replace />;

  const active = section ?? (isMobile ? null : 'general');

  // Section change starts at the top (the scroll container persists
  // across routes, so without this Wallet opened mid-page).
  useEffect(() => {
    document.querySelector('.app-layout__content')?.scrollTo({ top: 0 });
  }, [active]);
  const Section = active ? SECTION_COMPONENTS[active] : null;

  return (
    <div className={`page settings-page ${active ? 'settings-page--detail' : 'settings-page--list'}`}>
      <aside className="settings-nav" aria-label={t('settings.title')}>
        <h1 className="settings-nav__title">{t('settings.title')}</h1>
        <nav>
          {SETTINGS_SECTIONS.map((item) => (
            <NavLink
              key={item.id}
              to={ROUTES.settingsSection(item.id)}
              className={({ isActive }) => `settings-nav__link ${isActive || (!section && active === item.id) ? 'active' : ''}`}
            >
              <Icon name={item.icon} size={17} />
              <span className="settings-nav__text">
                <span>{t(`settings.sections.${item.id}`)}</span>
                <span className="settings-nav__hint">{t(`settings.navHints.${item.id}`)}</span>
              </span>
              <Icon name="chevronRight" size={16} className="settings-nav__chevron" />
            </NavLink>
          ))}
        </nav>
      </aside>

      {Section && (
        <div className="settings-section" key={active}>
          <Link to={ROUTES.settings} className="settings-section__back">
            <Icon name="chevronLeft" size={16} />
            {t('settings.title')}
          </Link>
          <Section isGuest={isGuest} />
        </div>
      )}
    </div>
  );
}
