import { useState } from 'react';
import Button from '../../components/Button';
import { TextField } from '../../components/Field';
import GoogleButton, { isGoogleSignInAvailable } from '../../components/auth/GoogleButton';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { errorMessage } from '../../utils/errors';
import { SettingsGroup } from './SettingsBlocks';

const MIN_PASSWORD = 10;

/*
  Shown instead of the normal Account panel while signed in as a guest.
  Saving keeps the same account (POST /auth/guest/upgrade), so every hunt,
  file and memory made as a guest carries over.
*/
export default function SaveAccountPanel() {
  const { user, saveGuest, saveGuestWithGoogle } = useAuth();
  const toast = useToast();
  const [form, setForm] = useState({ name: user?.name?.startsWith('Guest ') ? '' : user?.name ?? '', email: '', password: '' });
  const [error, setError] = useState(null);
  const [isSaving, setIsSaving] = useState(false);

  const finish = async (action) => {
    setIsSaving(true);
    setError(null);
    try {
      const saved = await action();
      toast.success(t('guest.saved', { name: saved.name }));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setIsSaving(false);
    }
  };

  const submit = () => {
    if (form.password.length < MIN_PASSWORD) return setError(t('auth.passwordRule', { min: MIN_PASSWORD }));
    return finish(() => saveGuest({ name: form.name.trim() || undefined, email: form.email.trim(), password: form.password }));
  };

  const setField = (key) => (value) => setForm((current) => ({ ...current, [key]: value }));

  return (
    <SettingsGroup title={t('guest.title')} description={t('guest.body')}>
      <div className="save-account">
        <div className="settings-grid-2">
          <TextField label={t('auth.name')} autoComplete="name" value={form.name} onChange={setField('name')} />
          <TextField label={t('auth.email')} type="email" autoComplete="email" value={form.email} onChange={setField('email')} required />
        </div>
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
        <div className="settings-actions">
          <Button variant="primary" onClick={submit} isLoading={isSaving} disabled={!form.email || !form.password}>
            {t('guest.save')}
          </Button>
        </div>
        <GoogleSave onCredential={(credential) => finish(() => saveGuestWithGoogle(credential))} disabled={isSaving} />
      </div>
    </SettingsGroup>
  );
}

function GoogleSave({ onCredential, disabled }) {
  if (!isGoogleSignInAvailable()) return null;
  return (
    <div className="save-account__google">
      <span className="settings-row__hint">{t('guest.withGoogle')}</span>
      <GoogleButton text="continue_with" onCredential={onCredential} disabled={disabled} />
    </div>
  );
}
