/*
  Everything the app reads from Vite env vars lives here, so the rest of
  the code never touches import.meta.env directly. See .env.example.
*/

const raw = import.meta.env;

const apiBaseUrl = (raw.VITE_API_BASE_URL || '').replace(/\/+$/, '');

const isDev = Boolean(raw.DEV);

// The in-memory mock API is a development-only fallback. It is used in
// `npm run dev` when no backend URL is set (or VITE_USE_MOCKS=true), and
// never in a production build: production always talks to the real API.
const useMocks = isDev && (raw.VITE_USE_MOCKS === 'true' || (!apiBaseUrl && raw.VITE_USE_MOCKS !== 'false'));

// The dev mock API starts empty, like a brand-new account. Set
// VITE_MOCK_SEED=true to fill it with sample data (handy for screenshots).
const mockSeed = useMocks && raw.VITE_MOCK_SEED === 'true';

function toSocketUrl(httpUrl, path) {
  if (!httpUrl) return '';
  return httpUrl.replace(/^http/, 'ws') + path;
}

// Production build with no backend URL yet: show the product shell in a calm
// pre-launch state instead of error screens (see services/standby.js).
const isStandby = !useMocks && !apiBaseUrl;

export const env = Object.freeze({
  apiBaseUrl,
  useMocks,
  mockSeed,
  isStandby,
  voiceSocketUrl: raw.VITE_VOICE_WS_URL || toSocketUrl(apiBaseUrl, '/voice'),
  // Login is skipped with the mock API; with a real backend it is on unless disabled
  authEnabled: !useMocks && !isStandby && raw.VITE_AUTH_ENABLED !== 'false',
  helpCenterUrl: raw.VITE_HELP_CENTER_URL || '',
  // Public OAuth client id for "Sign in with Google". Unset = the Google button is hidden.
  googleClientId: raw.VITE_GOOGLE_CLIENT_ID || '',
  // Laptop server controller used by the Admin page (start/stop/logs). Separate from the API
  // because it must answer while the API is stopped.
  controlUrl: (raw.VITE_CONTROL_URL || 'https://control.hackwithai.xyz').replace(/\/+$/, ''),
  requestTimeoutMs: Number(raw.VITE_REQUEST_TIMEOUT_MS) || 20_000,
  isDev,
});
