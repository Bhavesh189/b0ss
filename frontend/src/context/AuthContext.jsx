import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { env } from '../config/env';
import { api, onUnauthorized } from '../services';
import { authUser } from './authUser';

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
        // Coerced at the edge: a junk answer is signed-out, never a
        // half-user that crashes the shell (see authUser.js).
        const user = authUser(current);
        setUser(user);
        setStatus(user ? 'signed-in' : 'signed-out');
      })
      .catch(() => isActive && setStatus('signed-out'));

    // Coming back to the tab re-reads the account, so admin rights and the
    // Test/Production mode never stay stale on an open page.
    let lastCheck = Date.now();
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || Date.now() - lastCheck < 30_000) return;
      lastCheck = Date.now();
      api.auth
        .getCurrentUser()
        .then((current) => { const user = authUser(current); if (isActive && user) setUser(user); })
        .catch(() => {});
    };
    document.addEventListener('visibilitychange', onVisible);

    const unsubscribe = onUnauthorized(() => {
      setUser(null);
      setStatus('signed-out');
    });
    return () => {
      isActive = false;
      document.removeEventListener('visibilitychange', onVisible);
      unsubscribe();
    };
  }, []);

  const login = useCallback(async (credentials) => {
    const signedIn = authUser(await api.auth.login(credentials));
    setUser(signedIn);
    setStatus(signedIn ? 'signed-in' : 'signed-out');
    return signedIn;
  }, []);

  const signup = useCallback(async (details) => {
    const created = authUser(await api.auth.signup(details));
    setUser(created);
    setStatus(created ? 'signed-in' : 'signed-out');
    return created;
  }, []);

  // Guest sign-in and Google sign-in both end in a signed-in session
  const continueAsGuest = useCallback(async () => {
    const guest = authUser(await api.auth.continueAsGuest());
    setUser(guest);
    setStatus(guest ? 'signed-in' : 'signed-out');
    return guest;
  }, []);

  const signInWithGoogle = useCallback(async (credential) => {
    const signedIn = authUser(await api.auth.signInWithGoogle(credential));
    setUser(signedIn);
    setStatus(signedIn ? 'signed-in' : 'signed-out');
    return signedIn;
  }, []);

  // Guest -> full account; the session and every hunt carry over
  const saveGuest = useCallback(async (details) => {
    const saved = authUser(await api.auth.saveGuest(details));
    if (saved) setUser(saved);
    return saved;
  }, []);

  const saveGuestWithGoogle = useCallback(async (credential) => {
    const saved = authUser(await api.auth.saveGuestWithGoogle(credential));
    if (saved) setUser(saved);
    return saved;
  }, []);

  // Google message gate: guests upgrade, email/password accounts link. Same account either way.
  const continueWithGoogle = useCallback(async (credential, { isGuest }) => {
    const saved = authUser(isGuest ? await api.auth.saveGuestWithGoogle(credential) : await api.auth.linkGoogle(credential));
    if (saved) setUser(saved);
    return saved;
  }, []);

  // Re-read the account (e.g. after a reply, to learn how many free messages are left)
  const refreshUser = useCallback(async () => {
    try {
      const current = authUser(await api.auth.getCurrentUser());
      if (current) setUser(current);
    } catch {
      /* keep what we have */
    }
  }, []);

  // The server said the free message / balance is used (402 recharge_required):
  // show the recharge card right away. `details` carries the localized text.
  const markNeedsRecharge = useCallback((details = null) => {
    setUser((current) =>
      current
        ? { ...current, needsRecharge: true, access: 'blocked', freeMessagesLeft: 0, rechargeNotice: details, ...(typeof details?.language === 'string' && details.language ? { language: details.language.slice(0, 16) } : {}) }
        : current,
    );
  }, []);

  const logout = useCallback(async () => {
    await api.auth.logout();
    setUser(null);
    setStatus('signed-out');
  }, []);

  const updateProfile = useCallback(async (changes) => {
    // Keep form data (including currentPassword) out of the shared user.
    const updated = authUser(await api.auth.updateProfile(changes));
    setUser((current) => current && updated && current.id === updated.id ? updated : current);
    return updated;
  }, []);

  const uploadProfilePhoto = useCallback(async (file) => {
    // POST /me/avatar already saved the file and returns the updated account.
    const updated = authUser(await api.auth.uploadAvatar(file));
    setUser((current) => current && updated && current.id === updated.id ? { ...current, avatarUrl: updated.avatarUrl } : current);
    return updated;
  }, []);

  const value = useMemo(
    () => ({
      user,
      status,
      isAuthRequired: env.authEnabled,
      // A real guest account (the pre-launch standby placeholder is not one)
      isGuestAccount: !env.isStandby && user?.isGuest === true,
      signup,
      login,
      continueAsGuest,
      signInWithGoogle,
      saveGuest,
      saveGuestWithGoogle,
      continueWithGoogle,
      refreshUser,
      markNeedsRecharge,
      // True once a non-admin account used its free message and has no balance
      needsRecharge: !env.isStandby && user?.needsRecharge === true,
      // The predefined message in the user's language (from the last 402), if any
      rechargeNotice: user?.rechargeNotice ?? null,
      logout,
      updateProfile,
      uploadProfilePhoto,
    }),
    [user, status, signup, login, continueAsGuest, signInWithGoogle, saveGuest, saveGuestWithGoogle, continueWithGoogle, refreshUser, markNeedsRecharge, logout, updateProfile, uploadProfilePhoto],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside <AuthProvider>');
  return context;
}
