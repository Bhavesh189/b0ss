import { Link } from 'react-router-dom';
import BossOrb from '../components/BossOrb';
import IconButton from '../components/IconButton';
import { FEATURES, ROUTES } from '../config/app';
import { useSettings } from '../context/SettingsContext';
import { t } from '../i18n';
import './MobileTopBar.css';

export default function MobileTopBar({ onMenuClick, onSearchClick }) {
  const { settings } = useSettings();

  return (
    <header className="mobile-top-bar">
      <IconButton icon="menu" label={t('nav.openMenu')} onClick={onMenuClick} />
      <Link to={ROUTES.home} className="mobile-top-bar__brand">
        <BossOrb size={22} />
        {settings.assistantName}
      </Link>
      <div className="mobile-top-bar__actions">
        {FEATURES.commandPalette && <IconButton icon="search" label={t('nav.search')} onClick={onSearchClick} />}
        {FEATURES.voiceCall && <IconButton as={Link} to={ROUTES.call} icon="phone" label={t('nav.startCall')} />}
      </div>
    </header>
  );
}
