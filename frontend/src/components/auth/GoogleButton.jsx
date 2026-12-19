import { useCallback, useEffect, useRef, useState } from 'react';
import { env } from '../../config/env';
import { useSettings } from '../../context/SettingsContext';
import { t } from '../../i18n';
import { dispatchGoogleCredential, registerGoogleCredentialHandler } from './googleCredential';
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
let gisInitialized = false;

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
  const registration = useRef(null);
  const { mode } = useSettings();
  const [state, setState] = useState('loading'); // loading | ready | failed
  callback.current = onCredential;

  // Google draws a FIXED-WIDTH iframe once, sized from the slot at mount.
  // If the viewport narrows afterwards (phone rotated, window resized, or a
  // 1366px load resized to 360px) the stale wide iframe used to force the
  // whole auth card past the right edge with no scroll to reach it — the
  // card's nested grids sized themselves from the iframe's min-content.
  // So the button re-renders whenever the slot width changes materially,
  // and the CSS below (min-width: 0 + overflow hidden on the slot) makes
  // sure a stale iframe can never widen its ancestors in the meantime.
  const render = useCallback((google) => {
    if (!slot.current) return;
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
  }, [mode, text]);

  // GIS has ONE page-global callback (see googleCredential.js): register
  // this button's handler with the router and arm it when the user touches
  // this button, so the credential lands here — not on whichever card
  // mounted last, and never on a card that already unmounted.
  useEffect(() => {
    if (!env.googleClientId) return undefined;
    const entry = registerGoogleCredentialHandler((credential) => callback.current?.(credential));
    registration.current = entry;
    // Clicking Google's cross-origin iframe focuses it: the window blurs
    // and the iframe becomes activeElement. That is the touch signal that
    // works for mouse, touch and keyboard alike, before the popup returns.
    const onWindowBlur = () => {
      const iframe = slot.current?.querySelector('iframe');
      if (iframe && document.activeElement === iframe) entry.arm();
    };
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('blur', onWindowBlur);
      entry.unregister();
      if (registration.current === entry) registration.current = null;
    };
  }, []);

  useEffect(() => {
    if (!env.googleClientId) return undefined;
    let isActive = true;
    let observer;
    loadGis()
      .then((google) => {
        if (!isActive || !slot.current) return;
        // Initialize once for the whole page; the dispatcher routes each
        // credential to the button that was touched. Re-initializing per
        // mount let a later card hijack every other button's sign-in.
        if (!gisInitialized) {
          google.accounts.id.initialize({
            client_id: env.googleClientId,
            callback: (response) => dispatchGoogleCredential(response?.credential),
            ux_mode: 'popup',
            auto_select: false,
            cancel_on_tap_outside: true,
          });
          gisInitialized = true;
        }
        render(google);
        setState('ready');
        // Re-draw at the new width when the slot resizes (rotation, window
        // resize, devtools docking). The slot's own width never changes as
        // a result of the draw, so this cannot loop.
        let lastWidth = slot.current.clientWidth;
        observer = new ResizeObserver(() => {
          if (!isActive || !slot.current) return;
          const next = slot.current.clientWidth;
          if (Math.abs(next - lastWidth) <= 4) return;
          lastWidth = next;
          render(google);
        });
        observer.observe(slot.current);
      })
      .catch(() => isActive && setState('failed'));
    return () => {
      isActive = false;
      observer?.disconnect();
    };
  }, [render]);

  if (!env.googleClientId) return null;
  // Google's script didn't load (offline, blocked): callers may show a note instead
  if (state === 'failed') return fallback;

  return (
    <div
      className={`google-button ${disabled ? 'google-button--disabled' : ''}`}
      aria-busy={state === 'loading'}
      onPointerEnter={() => registration.current?.arm()}
      onFocus={() => registration.current?.arm()}
    >
      {state === 'loading' && <span className="google-button__placeholder">{t('auth.googleLoading')}</span>}
      <div ref={slot} className="google-button__slot" />
    </div>
  );
}

export const isGoogleSignInAvailable = () => Boolean(env.googleClientId);
