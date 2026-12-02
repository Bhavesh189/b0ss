import { useState } from 'react';
import GoogleButton, { isGoogleSignInAvailable } from '../../components/auth/GoogleButton';
import { useAuth } from '../../context/AuthContext';
import { t } from '../../i18n';
import { errorMessage } from '../../utils/errors';
import './GoogleGateCard.css';

/*
  Google message gate card.

  Accounts without Google linked (guests and email/password) get one message
  and one reply; then this card takes the composer's place. The only way on is
  "Continue with Google": guests are upgraded (/auth/guest/upgrade/google),
  everyone else links Google (/auth/link/google). Same account and history,
  so the user carries on in the same chat.
*/
export default function GoogleGateCard({ className = '', body }) {
  const { user, continueWithGoogle } = useAuth();
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState('');

  const onCredential = async (credential) => {
    setIsSaving(true);
    setError('');
    try {
      await continueWithGoogle(credential, { isGuest: Boolean(user?.isGuest) });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <section className={`google-gate ${className}`.trim()} aria-labelledby="google-gate-title" data-testid="google-gate">
      <div className="google-gate__text">
        <h2 id="google-gate-title" className="google-gate__title">{t('gate.title')}</h2>
        <p className="google-gate__body">{body ?? t('gate.body')}</p>
      </div>
      <div className="google-gate__action">
        {isGoogleSignInAvailable() ? (
          <GoogleButton
            onCredential={onCredential}
            text="continue_with"
            disabled={isSaving}
            fallback={<p className="google-gate__note">{t('gate.loadFailed')}</p>}
          />
        ) : (
          <p className="google-gate__note">{t('errors.googleNotConfigured')}</p>
        )}
        {error && (
          <p className="google-gate__error" role="alert">
            {error}
          </p>
        )}
      </div>
    </section>
  );
}
