import { Link } from 'react-router-dom';
import BrandMark from '../components/brand/BrandMark';
import Wordmark from '../components/brand/Wordmark';
import IconButton from '../components/IconButton';
import NotificationsBell from './NotificationsBell';
import { APP, FEATURES, ROUTES } from '../config/app';
import { useSettings } from '../context/SettingsContext';
import { t } from '../i18n';
import './MobileTopBar.css';

export default function MobileTopBar({ onMenuClick, onSearchClick }) {
  const { settings } = useSettings();

  return (
    <header className="mobile-top-bar">
      <IconButton icon="menu" label={t('nav.openMenu')} onClick={onMenuClick} />
      <Link to={ROUTES.home} className="mobile-top-bar__brand" aria-label={settings.assistantName}>
        <BrandMark size={24} />
        {settings.assistantName === APP.name ? <Wordmark height={13} label={APP.name} /> : <span>{settings.assistantName}</span>}
      </Link>
      <div className="mobile-top-bar__actions">
        <NotificationsBell />
        {FEATURES.commandPalette && <IconButton icon="search" label={t('nav.search')} onClick={onSearchClick} />}
        {FEATURES.voiceCall && <IconButton as={Link} to={ROUTES.call} icon="phone" label={t('nav.startCall')} />}
      </div>
    </header>
  );
}
