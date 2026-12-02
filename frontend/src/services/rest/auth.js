import { getDeviceId } from '../http/deviceId';
import { tokenStore } from '../http/tokenStore';

// Sign-up, sign-in and the signed-in account. Contract: docs/API_CONTRACT.md#auth-and-account
export function createAuthApi(http) {
  return {
    async getCurrentUser() {
      if (!tokenStore.get()) return null;
      return http.get('/me');
    },
    async signup({ name, email, password }) {
      const { token, user } = await http.post('/auth/signup', { name, email, password });
      tokenStore.set(token);
      return user;
    },
    async login({ email, password }) {
      const { token, user } = await http.post('/auth/login', { email, password });
      tokenStore.set(token);
      return user;
    },
    // One guest account per device (see http/deviceId.js)
    async continueAsGuest() {
      const { token, user } = await http.post('/auth/guest', { deviceId: getDeviceId() });
      tokenStore.set(token);
      return user;
    },
    // `credential` is the ID token Google Identity Services hands the page
    async signInWithGoogle(credential) {
      const { token, user } = await http.post('/auth/google', { credential });
      tokenStore.set(token);
      return user;
    },
    // Guest -> full account. Same user id, so hunts and memory stay.
    saveGuest: async ({ name, email, password }) => (await http.post('/auth/guest/upgrade', { name, email, password })).user,
    saveGuestWithGoogle: async (credential) => (await http.post('/auth/guest/upgrade/google', { credential })).user,
    // Email/password account -> link Google (same account, lifts the message gate)
    linkGoogle: async (credential) => (await http.post('/auth/link/google', { credential })).user,
    async logout() {
      try {
        await http.post('/auth/logout');
      } finally {
        tokenStore.clear();
      }
    },
    updateProfile: (changes) => http.patch('/me', changes),
    uploadAvatar(file) {
      const form = new FormData();
      form.append('avatar', file);
      return http.upload('/me/avatar', form);
    },
    changePassword: ({ currentPassword, newPassword }) => http.post('/me/password', { currentPassword: currentPassword || undefined, newPassword }),
    listSessions: async () => (await http.get('/me/sessions')).items,
    revokeSession: (sessionId) => http.delete(`/me/sessions/${sessionId}`),
    // Signs out every other device; the current session stays signed in
    revokeOtherSessions: () => http.post('/me/sessions/revoke-others'),
    getUsage: () => http.get('/me/usage'),
  };
}
