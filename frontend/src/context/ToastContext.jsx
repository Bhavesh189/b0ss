import { createContext, useContext, useMemo } from 'react';
import { Toaster, toast as sonner } from 'sonner';
import { LIMITS } from '../config/app';
import { useSettings } from './SettingsContext';
import { t } from '../i18n';

const ToastContext = createContext(null);

/*
  Thin wrapper over sonner so components don't depend on it directly.

    const toast = useToast();
    toast.success('Saved');  toast.error('Could not save');  toast.show('Hidden');
*/
const api = {
  show: (message, options) => sonner(message, options),
  success: (message, options) => sonner.success(message, options),
  error(message, options) {
    // "Opens at launch" is expected before the backend is live; keep it calm, not red
    if (message === t('errors.notLive')) return sonner(message, options);
    return sonner.error(message, options);
  },
  dismiss: (id) => sonner.dismiss(id),
};

/** The same toasts for code that may render outside the provider (and tests). */
export const toast = api;

export function ToastProvider({ children }) {
  const value = useMemo(() => api, []);
  return <ToastContext.Provider value={value}>{children}</ToastContext.Provider>;
}

// Rendered inside SettingsProvider so toasts follow the light / dark mode
export function ToastViewport() {
  const { mode } = useSettings();
  return (
    <Toaster
      theme={mode}
      position="bottom-center"
      offset={{ bottom: 'calc(var(--bottom-nav-height, 0px) + env(safe-area-inset-bottom) + 16px)' }}
      mobileOffset={{ bottom: 'calc(var(--bottom-nav-height, 0px) + env(safe-area-inset-bottom) + 12px)', left: 12, right: 12 }}
      duration={LIMITS.toastDurationMs}
      visibleToasts={3}
      closeButton
      toastOptions={{ className: 'toast' }}
    />
  );
}

export function useToast() {
  const context = useContext(ToastContext);
  if (!context) throw new Error('useToast must be used inside <ToastProvider>');
  return context;
}
