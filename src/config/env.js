/*
  Everything the app reads from Vite env vars lives here, so the rest of
  the code never touches import.meta.env directly. See .env.example.
*/

const raw = import.meta.env;

const apiBaseUrl = (raw.VITE_API_BASE_URL || '').replace(/\/+$/, '');

// Mocks are on when explicitly asked for, or when there is no backend URL.
const useMocks = raw.VITE_USE_MOCKS ? raw.VITE_USE_MOCKS === 'true' : !apiBaseUrl;

function toSocketUrl(httpUrl, path) {
  if (!httpUrl) return '';
  return httpUrl.replace(/^http/, 'ws') + path;
}

export const env = Object.freeze({
  apiBaseUrl,
  useMocks,
  voiceSocketUrl: raw.VITE_VOICE_WS_URL || toSocketUrl(apiBaseUrl, '/voice'),
  // Login is skipped in mock mode; with a real backend it is on unless disabled
  authEnabled: !useMocks && raw.VITE_AUTH_ENABLED !== 'false',
  requestTimeoutMs: Number(raw.VITE_REQUEST_TIMEOUT_MS) || 20_000,
  isDev: raw.DEV,
});
