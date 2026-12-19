import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_SETTINGS, THEME_COLORS } from '../config/app';
import { api } from '../services';
import { useToast } from './ToastContext';
import { useAuth } from './AuthContext';
import { t } from '../i18n';
import { onLiveEvent } from '../services/liveSync';
import { createSettingsSaver } from './settingsSaver';
import { cleanSettingValue, sanitizeAppearance, sanitizeSettings } from './appearance';

const SettingsContext = createContext(null);
const SAVE_DELAY_MS = 400;

// A small render cache read by the inline script in index.html, so the
// saved mode and colour theme apply before React loads (no flash).
const APPEARANCE_CACHE_KEY = 'b0ss.appearance';

function readAppearanceCache() {
  try {
    return sanitizeAppearance(JSON.parse(localStorage.getItem(APPEARANCE_CACHE_KEY)));
  } catch {
    return {};
  }
}

function writeAppearanceCache(settings) {
  try {
    const subset = sanitizeAppearance(settings);
    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify(subset));
  } catch {
    // Storage blocked: the theme still applies, it just isn't cached for the next load
  }
}

const prefersLight = () => Boolean(window.matchMedia?.('(prefers-color-scheme: light)').matches);

// 'system' follows the OS and keeps following it while the app is open
function useResolvedMode(theme) {
  const [systemMode, setSystemMode] = useState(() => (prefersLight() ? 'light' : 'dark'));
  useEffect(() => {
    const query = window.matchMedia?.('(prefers-color-scheme: light)');
    if (!query?.addEventListener) return undefined;
    const onChange = () => setSystemMode(query.matches ? 'light' : 'dark');
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return theme === 'light' || theme === 'dark' ? theme : systemMode;
}

/*
  Settings come from the settings service. Changes apply instantly and are
  saved in the background (debounced, so dragging the sidebar or typing a
  name doesn't spam the API).
*/
export function SettingsProvider({ children }) {
  const toast = useToast();
  const { status: authStatus } = useAuth();
  const [settings, setSettings] = useState(() => ({ ...DEFAULT_SETTINGS, ...readAppearanceCache() }));
  const [isLoaded, setIsLoaded] = useState(false);
  // Latest auth status for the saver, which reads it at flush time: a
  // change queued while auth was loading still saves once signed in.
  const authStatusRef = useRef(authStatus);
  authStatusRef.current = authStatus;
  const saverRef = useRef(null);
  const makeSaver = () => createSettingsSaver({
    delayMs: SAVE_DELAY_MS,
    canSave: () => authStatusRef.current === 'signed-in',
    save: (changes, { keepalive }) => api.settings.update(changes, { keepalive }),
    onError: (error) => {
      // Before the backend is live, changes still apply on this device; nothing to alarm anyone about
      if (error?.code !== 'not_live') toast.error(t('settings.saveFailed'));
    },
  });
  if (!saverRef.current) saverRef.current = makeSaver();
  const mode = useResolvedMode(settings.theme);

  // Only fetch server settings once signed in. Before that, /settings would
  // 401 and Chrome logs every failed fetch as a console error on the login page.
  useEffect(() => {
    if (authStatus === 'loading') return;
    if (authStatus !== 'signed-in') {
      setIsLoaded(true);
      return;
    }
    api.settings
      .get()
      .then((loaded) => setSettings((current) => ({ ...current, ...sanitizeSettings(loaded) })))
      .catch(() => {})
      .finally(() => setIsLoaded(true));
  }, [authStatus]);

  // Settings changed on another device (theme, colours, language, voice…):
  // apply them here too, except keys this device is about to save itself.
  useEffect(() => {
    if (authStatus !== 'signed-in') return undefined;
    const apply = (incoming) => {
      // Queued and in-flight keys are this device's newer word; an echo
      // must not overwrite them before the server confirms our save.
      const local = new Set(saverRef.current.pendingKeys());
      const merged = Object.fromEntries(Object.entries(sanitizeSettings(incoming)).filter(([key]) => !local.has(key)));
      setSettings((current) => ({ ...current, ...merged }));
    };
    return onLiveEvent((event) => {
      if (event.type === 'settings_changed') apply(event.settings);
      else if (event.type === 'resync') api.settings.get().then(apply).catch(() => {});
    });
  }, [authStatus]);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = mode;
    root.dataset.color = settings.colorTheme || 'default';
    root.dataset.fontSize = settings.fontSize || 'default';
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLORS[mode]);
  }, [mode, settings.colorTheme, settings.fontSize]);

  useEffect(() => writeAppearanceCache(settings), [settings]);

  // A change made just before the tab closes or hides must still reach
  // the server: flush with keepalive so the request outlives the page.
  // Without this the 400 ms debounce window silently ate the change and
  // the next load reverted it.
  useEffect(() => {
    // StrictMode remounts effects in dev: the cleanup disposed the saver,
    // so a disposed one is replaced instead of silently eating changes.
    if (saverRef.current.disposed) saverRef.current = makeSaver();
    const saver = saverRef.current;
    const flushOnHide = () => saver.flush({ keepalive: true });
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flushOnHide();
    };
    window.addEventListener('pagehide', flushOnHide);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flushOnHide);
      document.removeEventListener('visibilitychange', onVisibility);
      flushOnHide();
      saver.dispose();
    };
  }, []);

  const updateSetting = useCallback((key, value) => {
    // Every value is held to the known-good set at the door too, so a
    // bad value can neither render nor be saved/cached. (voiceId null
    // is a real value — the server default voice — not a rejection.)
    const next = cleanSettingValue(key, value);
    if (next === undefined) return;
    setSettings((current) => ({ ...current, [key]: next }));
    saverRef.current.queue(key, next);
  }, []);

  const value = useMemo(() => ({ settings, mode, isLoaded, updateSetting }), [settings, mode, isLoaded, updateSetting]);

  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useSettings() {
  const context = useContext(SettingsContext);
  if (!context) throw new Error('useSettings must be used inside <SettingsProvider>');
  return context;
}
