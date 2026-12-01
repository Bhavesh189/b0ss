import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_SETTINGS, THEME_COLORS } from '../config/app';
import { api } from '../services';
import { useToast } from './ToastContext';
import { t } from '../i18n';

const SettingsContext = createContext(null);
const SAVE_DELAY_MS = 400;

function systemTheme() {
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

/*
  Settings come from the settings service. Changes apply instantly and are
  saved in the background (debounced, so typing a name doesn't spam the API).
*/
export function SettingsProvider({ children }) {
  const toast = useToast();
  const [settings, setSettings] = useState({ ...DEFAULT_SETTINGS, theme: DEFAULT_SETTINGS.theme ?? systemTheme() });
  const [isLoaded, setIsLoaded] = useState(false);
  const pending = useRef({});
  const saveTimer = useRef(null);

  useEffect(() => {
    api.settings
      .get()
      .then((loaded) => setSettings((current) => ({ ...current, ...loaded, theme: loaded.theme ?? current.theme })))
      .catch(() => {})
      .finally(() => setIsLoaded(true));
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLORS[settings.theme]);
  }, [settings.theme]);

  const flush = useCallback(() => {
    const changes = pending.current;
    pending.current = {};
    if (Object.keys(changes).length === 0) return;
    api.settings.update(changes).catch(() => toast.error(t('settings.saveFailed')));
  }, [toast]);

  const updateSetting = useCallback(
    (key, value) => {
      setSettings((current) => ({ ...current, [key]: value }));
      pending.current[key] = value;
      clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(flush, SAVE_DELAY_MS);
    },
    [flush],
  );

  const value = useMemo(
    () => ({
      settings,
      isLoaded,
      updateSetting,
      toggleTheme: () => updateSetting('theme', settings.theme === 'dark' ? 'light' : 'dark'),
    }),
    [settings, isLoaded, updateSetting],
  );

  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useSettings() {
  const context = useContext(SettingsContext);
  if (!context) throw new Error('useSettings must be used inside <SettingsProvider>');
  return context;
}
