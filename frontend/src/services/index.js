/*
  The only module components import for data.

    import { api } from '../services';
    const goals = await api.goals.list();

  Which adapter you get depends on env (src/config/env.js):
  - rest: the real Node.js API described in docs/API_CONTRACT.md (always
    used by production builds)
  - standby: production with no backend URL yet; empty, calm pre-launch state
  - mock: an in-memory stand-in for `npm run dev` without a backend

  The mock adapter sits behind import.meta.env.DEV, so Vite drops it from
  production bundles entirely.
*/

import { env } from '../config/env';
import { createRestApi } from './rest';
import { createStandbyApi } from './standby';

export { ApiError } from './http/errors';

const listeners = new Set();

// AuthContext subscribes to this to send the user back to /login on a 401
export function onUnauthorized(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

async function createApi() {
  if (import.meta.env.DEV && env.useMocks) {
    const { createMockApi } = await import('./mock');
    return createMockApi();
  }
  if (env.isStandby) return createStandbyApi();
  return createRestApi({ onUnauthorized: (error) => listeners.forEach((listener) => listener(error)) });
}

const apiPromise = createApi();

// Every call waits for the adapter, then forwards to it: api.goals.list() etc.
export const api = new Proxy(
  {},
  {
    get: (_, domain) =>
      new Proxy(
        {},
        {
          get:
            (__, method) =>
            async (...args) =>
              (await apiPromise)[domain][method](...args),
        },
      ),
  },
);

