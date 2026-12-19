import { useState } from 'react';
import Button from '../../components/Button';
import { Field } from '../../components/Field';
import Icon from '../../components/Icon';
import Modal from '../../components/Modal';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { api } from '../../services';
import { errorMessage } from '../../utils/errors';

/*
  Optional username + password for a platform (Bugcrowd). Write-only: sent once,
  encrypted in the Secure Vault on the server and never shown again. B0SS uses
  it only when the user explicitly asks; the API token stays the default.
*/
export default function PlatformLoginModal({ platform, onClose, onSaved }) {
  const toast = useToast();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [reveal, setReveal] = useState(false);
  const [error, setError] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const isComplete = Boolean(platform?.idUsable) && username.trim() && password;

  const close = () => {
    setUsername('');
    setPassword('');
    setReveal(false);
    setError(null);
    onClose();
  };

  const submit = async () => {
    if (!platform?.idUsable) return;
    setIsSaving(true);
    setError(null);
    try {
      await api.armory.saveLogin(platform.id, { username: username.trim(), password });
      toast.success(t('armory.loginSaved', { platform: platform.name }));
      onSaved();
      close();
    } catch (saveError) {
      setError(errorMessage(saveError));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Modal
      isOpen={Boolean(platform)}
      onClose={close}
      title={platform ? t('armory.loginTitle', { platform: platform.name }) : ''}
      description={platform ? t('armory.loginBody', { platform: platform.name }) : ''}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" icon={<Icon name="lock" size={15} />} onClick={submit} isLoading={isSaving} disabled={!isComplete}>
            {t('armory.loginSave')}
          </Button>
        </>
      }
    >
      {platform && (
        <div
          className="connect-form"
          onKeyDown={(event) => {
            if (event.key === 'Enter' && isComplete && !isSaving) submit();
          }}
        >
          <p className="connect-form__notice" role="note">
            <Icon name="alert" size={16} />
            <span>{t('armory.loginNotice', { platform: platform.name })}</span>
          </p>
          <Field label={t('armory.loginUsername')}>
            {(a11y) => (
              <input className="input" type="text" autoComplete="off" autoCapitalize="off" spellCheck={false} data-1p-ignore data-lpignore="true" value={username} onChange={(event) => setUsername(event.target.value)} {...a11y} />
            )}
          </Field>
          <Field label={t('armory.loginPassword')}>
            {(a11y) => (
              <div className="secret-input">
                <input className="input" type={reveal ? 'text' : 'password'} autoComplete="new-password" data-1p-ignore data-lpignore="true" value={password} onChange={(event) => setPassword(event.target.value)} {...a11y} />
                <button type="button" className="secret-input__toggle" onClick={() => setReveal((v) => !v)}>
                  {reveal ? t('armory.hide') : t('armory.show')}
                </button>
              </div>
            )}
          </Field>
          {error && (
            <p className="connect-form__error" role="alert">
              <Icon name="alert" size={16} />
              {error}
            </p>
          )}
          <ul className="connect-form__assurances">
            <li>
              <Icon name="lock" size={14} />
              {t('armory.loginVault')}
            </li>
            <li>
              <Icon name="armory" size={14} />
              {t('armory.loginOnlyWhenAsked', { platform: platform.name })}
            </li>
          </ul>
        </div>
      )}
    </Modal>
  );
}
