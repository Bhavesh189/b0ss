import { Link } from 'react-router-dom';
import Icon from '../components/Icon';
import BossOrb from '../components/BossOrb';
import { useSettings } from '../context/SettingsContext';
import './MobileTopBar.css';

export default function MobileTopBar({ onMenuClick }) {
  const { settings } = useSettings();

  return (
    <header className="mobile-top-bar">
      <button className="mobile-top-bar__button" onClick={onMenuClick} aria-label="Open menu">
        <Icon name="menu" />
      </button>
      <Link to="/" className="mobile-top-bar__brand">
        <BossOrb size={22} />
        {settings.assistantName}
      </Link>
      <Link to="/call" className="mobile-top-bar__button" aria-label="Start voice call">
        <Icon name="phone" />
      </Link>
    </header>
  );
}
