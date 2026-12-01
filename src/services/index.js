/*
  The only module components import for data.

    import { api } from '../services';
    const goals = await api.goals.list();

  Which adapter you get depends on env (src/config/env.js):
  - mock: in-memory sample data from ./mock (no backend needed)
  - rest: the real Node.js API described in docs/API_CONTRACT.md

  The mock adapter is loaded with a dynamic import, so it is left out of
  the main bundle when the app runs against a real backend.
*/

import { env } from '../config/env';
import { createRestApi } from './rest';

export { ApiError } from './http/errors';

const listeners = new Set();

// AuthContext subscribes to this to send the user back to /login on a 401
export function onUnauthorized(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

async function createApi() {
  if (env.useMocks) {
    const { createMockApi } = await import('./mock');
    return createMockApi();
  }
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

export const isMockMode = env.useMocks;
