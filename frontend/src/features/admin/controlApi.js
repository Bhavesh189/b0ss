/*
  Talks to the laptop controller (VITE_CONTROL_URL), not to the B0SS API.

  Why a separate token: the controller must keep working while the B0SS API is
  stopped, and it can start/stop the server, so it never accepts normal access
  tokens. An admin trades their session for a "control token" at
  POST /v1/admin/control-token while the API is up; the page keeps it on this
  device and uses it for the controller until it expires.
*/
import { env } from '../../config/env';
import { tokenStore } from '../../services/http/tokenStore';

const CONTROL_TOKEN_KEY = 'b0ss.controlToken';
const REFRESH_WHEN_LEFT_MS = 3 * 24 * 60 * 60 * 1000;

export class ControlError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

// ---- stored control token ----
function decodeExpiry(token) {
  try {
    const claims = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof claims.exp === 'number' ? claims.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

export function getStoredControlToken() {
  try {
    const token = localStorage.getItem(CONTROL_TOKEN_KEY);
    if (token && decodeExpiry(token) > Date.now()) return token;
  } catch {
    // storage unavailable
  }
  return null;
}

export function clearControlToken() {
  try {
    localStorage.removeItem(CONTROL_TOKEN_KEY);
  } catch {
    // ignore
  }
}

/** Fresh token from the API when signed in as admin; otherwise the stored one (works while the API is off). */
export async function ensureControlToken({ canAskApi }) {
  const stored = getStoredControlToken();
  if (stored && decodeExpiry(stored) - Date.now() > REFRESH_WHEN_LEFT_MS) return stored;
  if (canAskApi && env.apiBaseUrl) {
    try {
      const res = await fetch(`${env.apiBaseUrl}/admin/control-token`, {
        method: 'POST',
        headers: { Accept: 'application/json', Authorization: `Bearer ${tokenStore.get()}` },
      });
      if (res.ok) {
        const { token } = await res.json();
        localStorage.setItem(CONTROL_TOKEN_KEY, token);
        return token;
      }
      if (res.status === 403) {
        clearControlToken();
        return null;
      }
    } catch {
      // API offline: fall back to the stored token below
    }
  }
  return stored;
}

// ---- controller calls ----
async function call(path, { token, method = 'GET', signal } = {}) {
  let res;
  try {
    res = await fetch(`${env.controlUrl}${path}`, {
      method,
      signal: signal ?? AbortSignal.timeout(8000),
      headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
  } catch (error) {
    if (error?.name === 'AbortError' && signal?.aborted) throw error;
    throw new ControlError('offline', 'Controller not reachable');
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401) clearControlToken();
    // Cloudflare answers 502/530 when the tunnel has no laptop behind it
    const code = res.status === 401 ? 'unauthorized' : [502, 503, 504, 530].includes(res.status) && !body?.error ? 'offline' : body?.error?.code || 'error';
    throw new ControlError(code, body?.error?.message || `Controller answered ${res.status}`, res.status);
  }
  return body;
}

export const controlApi = {
  ping: () => call('/health'),
  status: (token) => call('/v1/status', { token }),
  action: (token, action) => call(`/v1/actions/${action}`, { token, method: 'POST' }),

  /** Streams log lines until aborted. onLine({ service, text }) */
  async streamLogs(token, { service = 'all', tail = 300, onLine, onEnd, signal }) {
    const query = new URLSearchParams({ service, tail: String(tail), follow: '1' });
    let res;
    try {
      res = await fetch(`${env.controlUrl}/v1/logs?${query}`, { headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}` }, signal });
    } catch (error) {
      if (signal?.aborted) return;
      throw new ControlError('offline', error?.message || 'Controller not reachable');
    }
    if (!res.ok || !res.body) throw new ControlError(res.status === 401 ? 'unauthorized' : 'error', `Logs unavailable (${res.status})`, res.status);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop();
        for (const block of blocks) {
          let type = 'message';
          let data = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) type = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (!data) continue;
          const payload = JSON.parse(data);
          if (type === 'line') onLine(payload);
          if (type === 'end') onEnd?.(payload);
        }
      }
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
  },
};
