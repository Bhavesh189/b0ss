/*
  Where the auth token lives in real (non-mock) mode.
  Swap this for cookies or memory-only storage if the backend prefers.
*/

const TOKEN_KEY = 'b0ss.authToken';

export const tokenStore = {
  get() {
    try {
      return localStorage.getItem(TOKEN_KEY);
    } catch {
      return null;
    }
  },
  set(token) {
    try {
      if (token) localStorage.setItem(TOKEN_KEY, token);
      else localStorage.removeItem(TOKEN_KEY);
    } catch {
      // Storage can be unavailable (private mode); the session just won't persist
    }
  },
  clear() {
    this.set(null);
  },
};
