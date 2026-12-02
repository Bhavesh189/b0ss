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

  // Guest sign-in and Google sign-in both end in a signed-in session
  const continueAsGuest = useCallback(async () => {
    const guest = await api.auth.continueAsGuest();
    setUser(guest);
    setStatus('signed-in');
    return guest;
  }, []);

  const signInWithGoogle = useCallback(async (credential) => {
    const signedIn = await api.auth.signInWithGoogle(credential);
    setUser(signedIn);
    setStatus('signed-in');
    return signedIn;
  }, []);

  // Guest -> full account; the session and every hunt carry over
  const saveGuest = useCallback(async (details) => {
    const saved = await api.auth.saveGuest(details);
    setUser(saved);
    return saved;
  }, []);

  const saveGuestWithGoogle = useCallback(async (credential) => {
    const saved = await api.auth.saveGuestWithGoogle(credential);
    setUser(saved);
    return saved;
  }, []);

  // Google message gate: guests upgrade, email/password accounts link. Same account either way.
  const continueWithGoogle = useCallback(async (credential, { isGuest }) => {
    const saved = isGuest ? await api.auth.saveGuestWithGoogle(credential) : await api.auth.linkGoogle(credential);
    setUser(saved);
    return saved;
  }, []);

  // Re-read the account (e.g. after a reply, to learn how many free messages are left)
  const refreshUser = useCallback(async () => {
    try {
      const current = await api.auth.getCurrentUser();
      if (current) setUser(current);
    } catch {
      /* keep what we have */
    }
  }, []);

  // The server said Google is needed: show the card right away
  const markNeedsGoogle = useCallback(() => {
    setUser((current) => (current ? { ...current, needsGoogle: true, freeMessagesLeft: 0 } : current));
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
    () => ({
      user,
      status,
      isAuthRequired: env.authEnabled,
      // A real guest account (the pre-launch standby placeholder is not one)
      isGuestAccount: !env.isStandby && Boolean(user?.isGuest),
      signup,
      login,
      continueAsGuest,
      signInWithGoogle,
      saveGuest,
      saveGuestWithGoogle,
      continueWithGoogle,
      refreshUser,
      markNeedsGoogle,
      // True once a non-Google account used its free message(s)
      needsGoogle: !env.isStandby && Boolean(user?.needsGoogle),
      logout,
      updateProfile,
    }),
    [user, status, signup, login, continueAsGuest, signInWithGoogle, saveGuest, saveGuestWithGoogle, continueWithGoogle, refreshUser, markNeedsGoogle, logout, updateProfile],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside <AuthProvider>');
  return context;
}
