import { Suspense, useCallback, useEffect, useState } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { FEATURES, ROUTES, SHORTCUTS } from '../config/app';
import { env } from '../config/env';
import { useHotkeys } from '../hooks/useHotkeys';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { usePageScrollLock } from '../hooks/usePageScrollLock';
import { useReportDeviceVoices } from '../hooks/useReportDeviceVoices';
import { schedulePreload } from '../features/voiceEngine/voiceEngine';
import { t } from '../i18n';
import BottomNav from './BottomNav';
import MobileTopBar from './MobileTopBar';
import ShortcutsDialog from './ShortcutsDialog';

// cmdk is only needed once the palette opens, so it loads on first use
const CommandPalette = lazyWithReload(() => import('./CommandPalette'));
// The file viewer (Markdown, highlighting) loads on first file open, not first paint
const FileViewerHost = lazyWithReload(() => import('../features/fileViewer/FileViewer').then((m) => ({ default: m.FileViewerHost })));
import ErrorBoundary from '../components/ErrorBoundary';
import { lazyWithReload } from '../utils/lazyWithReload';
import Sidebar from './Sidebar';
import AvatarPanel from '../features/avatarPanel/AvatarPanel';
import AvatarSheet from '../features/avatarPanel/AvatarSheet';
import { setAvatarPanelOpen, useAvatarPanel } from '../features/avatarPanel/avatarPanelStore';
import { useFileViewer } from '../features/fileViewer/fileViewerStore';
import StandbyBanner from './StandbyBanner';
import './AppLayout.css';

const MOBILE_QUERY = '(max-width: 760px)';
// The avatar gets its own right-hand panel only when there is room for it
const PANEL_QUERY = '(min-width: 1100px)';

const HUNTS_PANEL_KEY = 'b0ss.huntsPanelOpen';
// UI preference only (open/closed), not user data
function readHuntsPanel() {
  try {
    return window.localStorage.getItem(HUNTS_PANEL_KEY) === '1';
  } catch {
    return false;
  }
}
function saveHuntsPanel(open) {
  try {
    window.localStorage.setItem(HUNTS_PANEL_KEY, open ? '1' : '0');
  } catch {
    /* private mode: just not remembered */
  }
}

export default function AppLayout() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const isMobile = useMediaQuery(MOBILE_QUERY);
  const isWide = useMediaQuery(PANEL_QUERY);
  const { panelOpen } = useAvatarPanel();
  const { file: viewerFile } = useFileViewer();
  // Stays mounted after first open so the close slide-out still plays
  const [hasOpenedViewer, setHasOpenedViewer] = useState(false);
  if (viewerFile && !hasOpenedViewer) setHasOpenedViewer(true);
  // The page itself never scrolls inside the app; only the chat / lists do
  usePageScrollLock();
  // So B0SS can suggest voices this device really has ("change your voice")
  useReportDeviceVoices();
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  // Desktop Previous Hunts sidebar: a real sidebar, so it stays open across pages (remembered)
  const [isFlyoutOpen, setIsFlyoutOpen] = useState(() => readHuntsPanel());
  const [isPaletteOpen, setIsPaletteOpen] = useState(false);
  // Stays true after the first open so the palette keeps its close animation
  const [hasOpenedPalette, setHasOpenedPalette] = useState(false);
  if (isPaletteOpen && !hasOpenedPalette) setHasOpenedPalette(true);
  const [isShortcutsOpen, setIsShortcutsOpen] = useState(false);
  const isChatScreen = pathname === ROUTES.home || pathname.startsWith('/chat/');
  const showPanel = isWide && isChatScreen;
  const panelVisible = showPanel && panelOpen;

  const closeDrawer = useCallback(() => setIsDrawerOpen(false), []);
  const closeFlyout = useCallback(() => setIsFlyoutOpen(false), []);
  const toggleFlyout = useCallback(() => setIsFlyoutOpen((open) => !open), []);
  useEffect(() => saveHuntsPanel(isFlyoutOpen), [isFlyoutOpen]);
  // On-device voice models: desktops fill the cache in idle time (deviceGate decides)
  useEffect(() => {
    const timer = setTimeout(schedulePreload, 8000);
    return () => clearTimeout(timer);
  }, []);
  const openPalette = useCallback(() => setIsPaletteOpen(true), []);
  const openShortcuts = useCallback(() => setIsShortcutsOpen(true), []);

  // One shortcut for both layouts: the drawer on phones, the Recent Hunts
  // flyout beside the permanent icon rail on desktop
  const toggleSidebar = useCallback(() => {
    if (isMobile) setIsDrawerOpen((open) => !open);
    else toggleFlyout();
  }, [isMobile, toggleFlyout]);

  useHotkeys([
    [SHORTCUTS.commandPalette, () => FEATURES.commandPalette && setIsPaletteOpen((open) => !open)],
    [SHORTCUTS.newChat, () => navigate(ROUTES.home)],
    [SHORTCUTS.toggleSidebar, toggleSidebar],
    [SHORTCUTS.togglePanel, () => setAvatarPanelOpen(!panelOpen)],
    [SHORTCUTS.showShortcuts, openShortcuts],
  ]);

  // Close the drawer after navigating (the desktop hunts sidebar stays, like Muse's)
  useEffect(() => {
    closeDrawer();
  }, [pathname, closeDrawer]);

  // Growing past the phone breakpoint closes the drawer (phones never show the hunts sidebar)
  useEffect(() => {
    if (!isMobile) closeDrawer();
  }, [isMobile, closeDrawer]);

  return (
    <div className={`app-layout ${panelVisible ? 'app-layout--avatar-panel' : ''} ${isWide ? 'app-layout--wide' : ''}`}>
      <a className="skip-link" href="#main-content">
        {t('nav.skipToContent')}
      </a>

      <Sidebar
        isOpen={isDrawerOpen}
        onClose={closeDrawer}
        onOpenDrawer={() => setIsDrawerOpen(true)}
        onOpenPalette={openPalette}
        onOpenShortcuts={openShortcuts}
        isFlyoutOpen={isFlyoutOpen && !isMobile}
        onToggleFlyout={toggleFlyout}
        onCloseFlyout={closeFlyout}
        onSetFlyout={setIsFlyoutOpen}
      />
      <div className={`app-layout__backdrop ${isDrawerOpen ? 'app-layout__backdrop--visible' : ''}`} onClick={closeDrawer} aria-hidden="true" />

      {/* Files B0SS made, opened from a chip: left of the chat on desktop, full screen on phones (closes on navigation) */}
      {hasOpenedViewer && (
        <ErrorBoundary fallback={null}>
          <Suspense fallback={null}>
            <FileViewerHost />
          </Suspense>
        </ErrorBoundary>
      )}

      <div className="app-layout__main">
        <MobileTopBar onMenuClick={() => setIsDrawerOpen(true)} />
        {env.isStandby && <StandbyBanner />}
        <main id="main-content" className={`app-layout__content ${isChatScreen ? 'app-layout__content--chat' : ''}`}>
          <Outlet />
        </main>
        {!isChatScreen && <BottomNav />}
      </div>

      {showPanel && <AvatarPanel />}
      {!isWide && <AvatarSheet />}

      {FEATURES.commandPalette && hasOpenedPalette && (
        // If the palette ever fails it just closes; it can never take the app down
        <ErrorBoundary fallback={null} onReset={() => setIsPaletteOpen(false)}>
          <Suspense fallback={null}>
            <CommandPalette isOpen={isPaletteOpen} onClose={() => setIsPaletteOpen(false)} onOpenShortcuts={openShortcuts} />
          </Suspense>
        </ErrorBoundary>
      )}
      <ShortcutsDialog isOpen={isShortcutsOpen} onClose={() => setIsShortcutsOpen(false)} />
    </div>
  );
}
