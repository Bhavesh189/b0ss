import { createContext, useContext, useEffect, useMemo, useState } from 'react';

const SettingsContext = createContext(null);

const STORAGE_KEY = 'b0ss.settings';

const defaultSettings = {
  theme: 'dark',
  assistantName: 'B0SS',
  voiceId: 'warm-indian',
  userName: 'Bhavesh',
  language: 'Hinglish',
  notifications: true,
  proactiveTips: true,
};

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    return { ...defaultSettings, ...saved };
  } catch {
    return defaultSettings;
  }
}

export function SettingsProvider({ children }) {
  const [settings, setSettings] = useState(loadSettings);

  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  }, [settings]);

  const value = useMemo(
    () => ({
      settings,
      updateSetting: (key, newValue) =>
        setSettings((current) => ({ ...current, [key]: newValue })),
      toggleTheme: () =>
        setSettings((current) => ({
          ...current,
          theme: current.theme === 'dark' ? 'light' : 'dark',
        })),
    }),
    [settings],
  );

  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useSettings() {
  const context = useContext(SettingsContext);
  if (!context) {
    throw new Error('useSettings must be used inside <SettingsProvider>');
  }
  return context;
}
