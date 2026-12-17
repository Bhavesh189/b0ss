import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import ErrorBoundary from './components/ErrorBoundary';
import { reloadForNewVersion } from './utils/chunkReload';
import { AuthProvider } from './context/AuthContext';
import { ChatsProvider } from './context/ChatsContext';
import { SettingsProvider } from './context/SettingsContext';
import { ToastProvider, ToastViewport } from './context/ToastContext';
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import './styles/variables.css';
import './styles/themes.css';
import './styles/base.css';
import './styles/polish.css';

// The app shell manages its own scrolling; never let the browser restore
// a scroll position on refresh/return (panel/page jumping on load).
if ('scrollRestoration' in window.history) window.history.scrollRestoration = 'manual';

// Vite fires this when a chunk's preload fails (old tab after a deploy): pick up the new build
window.addEventListener('vite:preloadError', (event) => {
  if (reloadForNewVersion()) event.preventDefault();
});

// BASE_URL comes from Vite's `base` (VITE_BASE), so the app works at "/" or under a sub-path
createRoot(document.getElementById('root')).render(
  <StrictMode>
    <ErrorBoundary>
      <BrowserRouter basename={import.meta.env.BASE_URL}>
        <ToastProvider>
          <AuthProvider>
            <SettingsProvider>
              <ChatsProvider>
                <App />
                <ToastViewport />
              </ChatsProvider>
            </SettingsProvider>
          </AuthProvider>
        </ToastProvider>
      </BrowserRouter>
    </ErrorBoundary>
  </StrictMode>,
);
