import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import { AuthProvider } from './context/AuthContext';
import { ChatsProvider } from './context/ChatsContext';
import { SettingsProvider } from './context/SettingsContext';
import { ToastProvider, ToastViewport } from './context/ToastContext';
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import './styles/variables.css';
import './styles/themes.css';
import './styles/base.css';

// BASE_URL comes from Vite's `base` (VITE_BASE), so the app works at "/" or under a sub-path
createRoot(document.getElementById('root')).render(
  <StrictMode>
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
  </StrictMode>,
);
