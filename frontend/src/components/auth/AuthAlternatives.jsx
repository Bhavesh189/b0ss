import { useState } from 'react';
import Button from '../Button';
import Icon from '../Icon';
import { t } from '../../i18n';
import { errorMessage } from '../../utils/errors';
import GoogleButton from './GoogleButton';
import './AuthAlternatives.css';

/*
  The "or" block under the login/signup form: Google (when configured) and
  "Continue as guest". Errors show inline, same as the password form.
*/
export default function AuthAlternatives({ onGoogle, onGuest, googleText = 'continue_with' }) {
  const [busy, setBusy] = useState(null); // 'google' | 'guest' | null
  const [error, setError] = useState(null);

  const run = (kind, action) => async (...args) => {
    setBusy(kind);
    setError(null);
    try {
      await action(...args);
    } catch (failure) {
      setError(errorMessage(failure));
      setBusy(null);
    }
  };

  return (
    <div className="auth-alt">
      <div className="auth-alt__divider" role="separator">
        <span>{t('auth.or')}</span>
      </div>
      <GoogleButton text={googleText} onCredential={run('google', onGoogle)} disabled={busy !== null} />
      <Button type="button" icon={<Icon name="user" size={16} />} onClick={run('guest', onGuest)} isLoading={busy === 'guest'} disabled={busy === 'google'}>
        {t('auth.guest')}
      </Button>
      <p className="auth-alt__hint">{t('auth.guestHint')}</p>
      {error && (
        <p className="auth__error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
