import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { env } from '../config/env';
import { api, onUnauthorized } from '../services';

const AuthContext = createContext(null);

/*
  Holds the signed-in user. In mock mode the demo user is always signed in.
  status: 'loading' | 'signed-in' | 'signed-out'
*/
export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [status, setStatus] = useState('loading');

  useEffect(() => {
    let isActive = true;
    api.auth
      .getCurrentUser()
      .then((current) => {
        if (!isActive) return;
        setUser(current);
        setStatus(current ? 'signed-in' : 'signed-out');
      })
      .catch(() => isActive && setStatus('signed-out'));

    const unsubscribe = onUnauthorized(() => {
      setUser(null);
      setStatus('signed-out');
    });
    return () => {
      isActive = false;
      unsubscribe();
    };
  }, []);

  const login = useCallback(async (credentials) => {
    const signedIn = await api.auth.login(credentials);
    setUser(signedIn);
    setStatus('signed-in');
    return signedIn;
  }, []);

  const logout = useCallback(async () => {
    await api.auth.logout();
    setUser(null);
    setStatus('signed-out');
  }, []);

  const updateProfile = useCallback(async (changes) => {
    setUser((current) => ({ ...current, ...changes }));
    const updated = await api.auth.updateProfile(changes);
    setUser(updated);
    return updated;
  }, []);

  const value = useMemo(
    () => ({ user, status, isAuthRequired: env.authEnabled, login, logout, updateProfile }),
    [user, status, login, logout, updateProfile],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside <AuthProvider>');
  return context;
}
