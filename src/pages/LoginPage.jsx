import { useState } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import BossOrb from '../components/BossOrb';
import Button from '../components/Button';
import { TextField } from '../components/Field';
import { APP, ROUTES } from '../config/app';
import { useAuth } from '../context/AuthContext';
import { t } from '../i18n';
import { errorMessage } from '../utils/errors';
import './LoginPage.css';

/*
  Placeholder sign-in screen. It's only reachable when VITE_AUTH_ENABLED=true;
  the actual auth flow (password, OAuth, magic link…) is decided by the backend.
*/
export default function LoginPage() {
  const { status, login, isAuthRequired } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [form, setForm] = useState({ email: '', password: '' });
  const [error, setError] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const returnTo = location.state?.from ?? ROUTES.home;
  if (!isAuthRequired || status === 'signed-in') return <Navigate to={returnTo} replace />;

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

  const setField = (key) => (value) => setForm((current) => ({ ...current, [key]: value }));

  return (
    <div className="login">
      <form className="login__card card" onSubmit={submit} noValidate>
        <BossOrb size={64} />
        <h1>{t('auth.title', { name: APP.name })}</h1>
        <p className="login__subtitle">{t('auth.subtitle')}</p>

        <TextField label={t('auth.email')} type="email" autoComplete="email" value={form.email} onChange={setField('email')} required />
        <TextField label={t('auth.password')} type="password" autoComplete="current-password" value={form.password} onChange={setField('password')} required />

        {error && (
          <p className="login__error" role="alert">
            {error}
          </p>
        )}

        <Button type="submit" variant="primary" isLoading={isSubmitting} disabled={!form.email || !form.password}>
          {t('auth.submit')}
        </Button>
      </form>
    </div>
  );
}
