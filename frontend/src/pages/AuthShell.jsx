import { useRef, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import AuthAlternatives from '../components/auth/AuthAlternatives';
import PasswordField from '../components/auth/PasswordField';
import { accountErrors, MIN_PASSWORD } from '../components/auth/accountFields';
import BrandLockup from '../components/brand/BrandLockup';
import Button from '../components/Button';
import { TextField } from '../components/Field';
import Icon from '../components/Icon';
import { APP, ROUTES } from '../config/app';
import { env } from '../config/env';
import { useAuth } from '../context/AuthContext';
import { t } from '../i18n';
import { errorMessage } from '../utils/errors';
import AccountPass from './AccountPass';
import './AuthPages.css';

function Agreement() {
  return (
    <p className="auth__legal">
      {t('auth.agree', { terms: '{terms}', privacy: '{privacy}' })
        .split(/(\{terms\}|\{privacy\})/)
        .map((part, i) => {
          if (part === '{terms}') return <Link key={i} to={ROUTES.legal('terms')}>{t('auth.terms')}</Link>;
          if (part === '{privacy}') return <Link key={i} to={ROUTES.legal('privacy')}>{t('auth.privacy')}</Link>;
          return part;
        })}
    </p>
  );
}

export default function AuthShell({ signup = false }) {
  const auth = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [form, setForm] = useState({ name: '', email: '', password: '' });
  const [errors, setErrors] = useState({});
  const [pending, setPending] = useState('');
  const inFlight = useRef(false);
  const returnTo = location.state?.from ?? ROUTES.home;
  const disabled = env.isStandby || Boolean(pending);
  const brand = { name: APP.name };

  if (!env.isStandby && (!auth.isAuthRequired || auth.status === 'signed-in')) {
    return <Navigate to={returnTo} replace />;
  }

  // The password, guest and identity-provider buttons share a single pending action.
  const run = async (method, action) => {
    if (env.isStandby || inFlight.current) return;
    inFlight.current = true;
    setPending(method);
    setErrors({});
    try {
      await action();
      navigate(returnTo, { replace: true });
    } catch (error) {
      const invalid = method === 'password' && !signup && error?.status === 401;
      setErrors({ request: invalid ? t('auth.failed') : errorMessage(error) });
      inFlight.current = false;
      setPending('');
    }
  };

  const change = (key) => (value) => {
    setErrors((current) => ({ ...current, [key]: '', request: '' }));
    setForm((current) => ({ ...current, [key]: value }));
  };

  const submit = (event) => {
    event.preventDefault();
    if (disabled) return;
    const email = form.email.trim();
    const name = form.name.trim();
    const fields = event.currentTarget.elements;
    const invalid = accountErrors(form, { signup, emailMismatch: fields.namedItem('email').validity.typeMismatch });
    const first = Object.keys(invalid)[0];
    if (first) {
      setErrors(Object.fromEntries(Object.entries(invalid).map(([field, key]) => [field, t(key, { min: MIN_PASSWORD })])));
      fields.namedItem(first).focus({ preventScroll: true });
      return;
    }
    run('password', () => signup
      ? auth.signup({ name, email, password: form.password })
      : auth.login({ email, password: form.password }));
  };

  return (
    <main className="auth">
      <aside className="auth__art" aria-hidden="true"><AccountPass /></aside>
      <div className="auth__body">
        <div className="auth__content">
          <Link to={ROUTES.home} className="auth__logo" aria-label={APP.name}><BrandLockup size={34} /></Link>
          <header className="auth__header">
            <h1 id="auth-heading">{t(signup ? 'auth.signupTitle' : 'auth.title', brand)}</h1>
            <p>
              {t(signup ? 'auth.haveAccount' : 'auth.noAccount', brand)}{' '}
              <Link to={signup ? ROUTES.login : ROUTES.signup} state={location.state}>
                {t(signup ? 'auth.signIn' : 'auth.signUp')}
              </Link>
            </p>
          </header>
          {env.isStandby && (
            <div className="auth__standby" role="status">
              <Icon name="lock" size={17} />
              <div><strong>{t('standby.authTitle')}</strong><p>{t('standby.authBody')}</p></div>
            </div>
          )}
          <form onSubmit={submit} aria-labelledby="auth-heading" noValidate aria-busy={Boolean(pending)}>
            <fieldset className="auth__fields" disabled={disabled}>
              {signup && <TextField name="name" label={t('auth.name')} autoComplete="name"
                value={form.name} onChange={change('name')} error={errors.name} required />}
              <TextField name="email" label={t('auth.email')} type="email" autoComplete={signup ? 'email' : 'username'}
                autoCapitalize="none" spellCheck={false} value={form.email} onChange={change('email')} error={errors.email} required />
              <PasswordField name="password" label={t('auth.password')} autoComplete={signup ? 'new-password' : 'current-password'}
                value={form.password} onChange={change('password')} error={errors.password}
                hint={signup ? t('auth.passwordRule', { min: MIN_PASSWORD }) : undefined} required />
              {errors.request && <p className="auth__error" role="alert">{errors.request}</p>}
              <Button type="submit" variant="primary" isLoading={pending === 'password'}>
                {t(signup ? 'auth.signUp' : 'auth.submit')}
              </Button>
            </fieldset>
          </form>
          <AuthAlternatives googleText={signup ? 'signup_with' : 'signin_with'} disabled={disabled}
            pending={pending} onGoogle={(value) => run('google', () => auth.signInWithGoogle(value))}
            onGuest={() => run('guest', auth.continueAsGuest)} />
          {signup && <Agreement />}
        </div>
      </div>
    </main>
  );
}
