import { tokenStore } from '../http/tokenStore';

export function createAuthApi(http) {
  return {
    async getCurrentUser() {
      if (!tokenStore.get()) return null;
      return http.get('/me');
    },
    async login({ email, password }) {
      const { token, user } = await http.post('/auth/login', { email, password });
      tokenStore.set(token);
      return user;
    },
    async logout() {
      try {
        await http.post('/auth/logout');
      } finally {
        tokenStore.clear();
      }
    },
    updateProfile: (changes) => http.patch('/me', changes),
  };
}
