import { useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import Button from '../components/Button';
import { TextField } from '../components/Field';
import AuthAlternatives from '../components/auth/AuthAlternatives';
import { APP, ROUTES } from '../config/app';
import { env } from '../config/env';
import { useAuth } from '../context/AuthContext';
import { t } from '../i18n';
import { errorMessage } from '../utils/errors';
import AuthShell from './AuthShell';

const MIN_PASSWORD = 10;

// POST /auth/signup {name, email, password} -> {token, user}
export default function SignupPage() {
  const { status, signup, continueAsGuest, signInWithGoogle, isAuthRequired } = useAuth();
  const navigate = useNavigate();
  const [form, setForm] = useState({ name: '', email: '', password: '' });
  const [error, setError] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  if (!env.isStandby && (!isAuthRequired || status === 'signed-in')) return <Navigate to={ROUTES.home} replace />;

  const submit = async (event) => {
    event.preventDefault();
    if (form.password.length < MIN_PASSWORD) return setError(t('auth.passwordRule', { min: MIN_PASSWORD }));
    setIsSubmitting(true);
    setError(null);
    try {
      await signup({ name: form.name.trim(), email: form.email.trim(), password: form.password });
      navigate(ROUTES.home, { replace: true });
    } catch (signupError) {
      // 409 email_taken and 400 validation come back with a readable message
      setError(errorMessage(signupError));
      setIsSubmitting(false);
    }
  };

  // Google and guest sign-in land in the same place as the form
  const finishWith = (action) => async (...args) => {
    await action(...args);
    navigate(ROUTES.home, { replace: true });
  };

  const setField = (key) => (value) => setForm((current) => ({ ...current, [key]: value }));

  return (
    <AuthShell
      title={t('auth.signupTitle', { name: APP.name })}
      subtitle={t('auth.signupSubtitle')}
      onSubmit={submit}
      footer={
        <>
          {t('auth.haveAccount')} <Link to={ROUTES.login}>{t('auth.signIn')}</Link>
        </>
      }
    >
      <TextField label={t('auth.name')} autoComplete="name" value={form.name} onChange={setField('name')} required />
      <TextField label={t('auth.email')} type="email" autoComplete="email" value={form.email} onChange={setField('email')} required />
      <TextField
        label={t('auth.password')}
        type="password"
        autoComplete="new-password"
        value={form.password}
        onChange={setField('password')}
        hint={t('auth.passwordRule', { min: MIN_PASSWORD })}
        required
      />
      {error && (
        <p className="auth__error" role="alert">
          {error}
        </p>
      )}
      <Button type="submit" variant="primary" isLoading={isSubmitting} disabled={!form.name || !form.email || !form.password}>
        {t('auth.signUp')}
      </Button>
      <AuthAlternatives googleText="signup_with" onGoogle={finishWith(signInWithGoogle)} onGuest={finishWith(continueAsGuest)} />
      <p className="auth__legal">
        {t('auth.agree', { terms: '\u0000', privacy: '\u0001' })
          .split(/(\u0000|\u0001)/)
          .map((part, index) =>
            part === '\u0000' ? (
              <Link key={index} to={ROUTES.legal('terms')}>{t('auth.terms')}</Link>
            ) : part === '\u0001' ? (
              <Link key={index} to={ROUTES.legal('privacy')}>{t('auth.privacy')}</Link>
            ) : (
              part
            ),
          )}
      </p>
    </AuthShell>
  );
}
