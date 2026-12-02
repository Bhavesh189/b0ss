import { useState } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import Button from '../components/Button';
import { TextField } from '../components/Field';
import AuthAlternatives from '../components/auth/AuthAlternatives';
import { APP, ROUTES } from '../config/app';
import { env } from '../config/env';
import { useAuth } from '../context/AuthContext';
import { t } from '../i18n';
import { errorMessage } from '../utils/errors';
import AuthShell from './AuthShell';

// POST /auth/login. Wrong email/password is shown inline, never as a toast.
export default function LoginPage() {
  const { status, login, continueAsGuest, signInWithGoogle, isAuthRequired } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [form, setForm] = useState({ email: '', password: '' });
  const [error, setError] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const returnTo = location.state?.from ?? ROUTES.home;
  // Dev mock API has no sign-in; standby still shows the page with its "opens soon" note
  if (!env.isStandby && (!isAuthRequired || status === 'signed-in')) return <Navigate to={returnTo} replace />;

  const submit = async (event) => {
    event.preventDefault();
    setIsSubmitting(true);
    setError(null);
    try {
      await login({ email: form.email.trim(), password: form.password });
      navigate(returnTo, { replace: true });
    } catch (loginError) {
      setError(loginError.status === 401 ? t('auth.failed') : errorMessage(loginError));
      setIsSubmitting(false);
    }
  };

  // Google and guest sign-in land in the same place as the form
  const finishWith = (action) => async (...args) => {
    await action(...args);
    navigate(returnTo, { replace: true });
  };

  const setField = (key) => (value) => setForm((current) => ({ ...current, [key]: value }));

  return (
    <AuthShell
      title={t('auth.title', { name: APP.name })}
      subtitle={t('auth.subtitle')}
      onSubmit={submit}
      footer={
        <>
          {t('auth.noAccount', { name: APP.name })} <Link to={ROUTES.signup}>{t('auth.signUp')}</Link>
        </>
      }
    >
      <TextField label={t('auth.email')} type="email" autoComplete="email" value={form.email} onChange={setField('email')} required />
      <TextField label={t('auth.password')} type="password" autoComplete="current-password" value={form.password} onChange={setField('password')} required />
      {error && (
        <p className="auth__error" role="alert">
          {error}
        </p>
      )}
      <Button type="submit" variant="primary" isLoading={isSubmitting} disabled={!form.email || !form.password}>
        {t('auth.submit')}
      </Button>
      <AuthAlternatives googleText="signin_with" onGoogle={finishWith(signInWithGoogle)} onGuest={finishWith(continueAsGuest)} />
    </AuthShell>
  );
}
