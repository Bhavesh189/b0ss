import { useEffect, useRef, useState } from 'react';
import { env } from '../../config/env';
import { useSettings } from '../../context/SettingsContext';
import { t } from '../../i18n';
import './GoogleButton.css';

/*
  "Sign in with Google" via Google Identity Services (ID-token flow).

  Google renders its own button (their branding rules require it) and calls
  `onCredential` with a signed ID token; the backend verifies it. Renders
  nothing at all when VITE_GOOGLE_CLIENT_ID isn't set, so a missing config
  never shows a broken button.
*/

const GIS_SRC = 'https://accounts.google.com/gsi/client';
let gisPromise = null;

// One <script> for the whole app, loaded only when a Google button is shown
function loadGis() {
  if (window.google?.accounts?.id) return Promise.resolve(window.google);
  gisPromise ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = GIS_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve(window.google);
    script.onerror = () => {
      gisPromise = null; // allow a retry on the next mount
      reject(new Error('Google sign-in could not load'));
    };
    document.head.appendChild(script);
  });
  return gisPromise;
}

export default function GoogleButton({ onCredential, text = 'continue_with', disabled = false, fallback = null }) {
  const slot = useRef(null);
  const callback = useRef(onCredential);
  const { mode } = useSettings();
  const [state, setState] = useState('loading'); // loading | ready | failed
  callback.current = onCredential;

  useEffect(() => {
    if (!env.googleClientId) return undefined;
    let isActive = true;
    loadGis()
      .then((google) => {
        if (!isActive || !slot.current) return;
        google.accounts.id.initialize({
          client_id: env.googleClientId,
          callback: (response) => callback.current?.(response.credential),
          ux_mode: 'popup',
          auto_select: false,
          cancel_on_tap_outside: true,
        });
        // GIS draws a fixed-width iframe; size it to the card (GIS allows 200–400px)
        const width = Math.max(200, Math.min(400, Math.floor(slot.current.clientWidth)));
        slot.current.innerHTML = '';
        google.accounts.id.renderButton(slot.current, {
          type: 'standard',
          theme: mode === 'dark' ? 'filled_black' : 'outline',
          size: 'large',
          shape: 'pill',
          text,
          logo_alignment: 'center',
          width,
        });
        setState('ready');
      })
      .catch(() => isActive && setState('failed'));
    return () => {
      isActive = false;
    };
  }, [mode, text]);

  if (!env.googleClientId) return null;
  // Google's script didn't load (offline, blocked): callers may show a note instead
  if (state === 'failed') return fallback;

  return (
    <div className={`google-button ${disabled ? 'google-button--disabled' : ''}`} aria-busy={state === 'loading'}>
      {state === 'loading' && <span className="google-button__placeholder">{t('auth.googleLoading')}</span>}
      <div ref={slot} className="google-button__slot" />
    </div>
  );
}

export const isGoogleSignInAvailable = () => Boolean(env.googleClientId);
