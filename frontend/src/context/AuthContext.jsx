import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { env } from '../config/env';
import { api, onUnauthorized } from '../services';

const AuthContext = createContext(null);

/*
  Holds the signed-in user. With the dev mock API a local user is always signed in;
  before launch (standby) a guest user is returned so the shell can render.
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

  const signup = useCallback(async (details) => {
    const created = await api.auth.signup(details);
    setUser(created);
    setStatus('signed-in');
    return created;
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
    () => ({ user, status, isAuthRequired: env.authEnabled, signup, login, logout, updateProfile }),
    [user, status, signup, login, logout, updateProfile],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside <AuthProvider>');
  return context;
}
