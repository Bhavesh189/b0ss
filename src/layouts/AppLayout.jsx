import { useCallback, useEffect, useState } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { FEATURES, ROUTES, SHORTCUTS } from '../config/app';
import { useHotkeys } from '../hooks/useHotkeys';
import { t } from '../i18n';
import BottomNav from './BottomNav';
import CommandPalette from './CommandPalette';
import MobileTopBar from './MobileTopBar';
import Sidebar from './Sidebar';
import './AppLayout.css';

export default function AppLayout() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [isPaletteOpen, setIsPaletteOpen] = useState(false);
  const isChatScreen = pathname === ROUTES.home || pathname.startsWith('/chat/');

  const closeMenu = useCallback(() => setIsMenuOpen(false), []);
  const openPalette = useCallback(() => setIsPaletteOpen(true), []);

  useHotkeys([
    [SHORTCUTS.commandPalette, () => FEATURES.commandPalette && setIsPaletteOpen((open) => !open)],
    [SHORTCUTS.newChat, () => navigate(ROUTES.home)],
  ]);

  // Close the drawer after navigating
  useEffect(() => closeMenu(), [pathname, closeMenu]);

  return (
    <div className="app-layout">
      <a className="skip-link" href="#main-content">
        {t('nav.skipToContent')}
      </a>

      <Sidebar isOpen={isMenuOpen} onClose={closeMenu} onOpenPalette={openPalette} />
      <div className={`app-layout__backdrop ${isMenuOpen ? 'app-layout__backdrop--visible' : ''}`} onClick={closeMenu} aria-hidden="true" />

      <div className="app-layout__main">
        <MobileTopBar onMenuClick={() => setIsMenuOpen(true)} onSearchClick={openPalette} />
        <main id="main-content" className={`app-layout__content ${isChatScreen ? 'app-layout__content--chat' : ''}`}>
          <Outlet />
        </main>
        {!isChatScreen && <BottomNav />}
      </div>

      {FEATURES.commandPalette && <CommandPalette isOpen={isPaletteOpen} onClose={() => setIsPaletteOpen(false)} />}
    </div>
  );
}
