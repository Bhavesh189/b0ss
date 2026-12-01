import { useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import Sidebar from './Sidebar';
import MobileTopBar from './MobileTopBar';
import BottomNav from './BottomNav';
import './AppLayout.css';

export default function AppLayout() {
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const { pathname } = useLocation();
  const isChatScreen = pathname === '/' || pathname.startsWith('/chat');

  return (
    <div className="app-layout">
      <Sidebar isOpen={isMenuOpen} onClose={() => setIsMenuOpen(false)} />

      {isMenuOpen && (
        <div className="app-layout__backdrop" onClick={() => setIsMenuOpen(false)} />
      )}

      <div className="app-layout__main">
        <MobileTopBar onMenuClick={() => setIsMenuOpen(true)} />
        <main className={`app-layout__content ${isChatScreen ? 'app-layout__content--chat' : ''}`}>
          <Outlet />
        </main>
        {!isChatScreen && <BottomNav />}
      </div>
    </div>
  );
}
