import { useState } from 'react';
import Button from '../../components/Button';
import { Field } from '../../components/Field';
import Icon from '../../components/Icon';
import Modal from '../../components/Modal';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { api } from '../../services';
import { errorMessage } from '../../utils/errors';
import { safeUrl } from '../../utils/url';
import { credentialFieldRows } from './armoryRows';

/*
  Collects a platform's API credentials and sends them once to the server.
  The values live only in this component's state and are cleared on close,
  success or failure of the dialog - they are never logged or stored.
*/
export default function ConnectPlatformModal({ platform, onClose, onConnected }) {
  const toast = useToast();
  const [values, setValues] = useState({});
  const [revealed, setRevealed] = useState({});
  const [error, setError] = useState(null);
  const [isSaving, setIsSaving] = useState(false);

  // `platform` is a coerced armoryRows row; fields are re-coerced so
  // a junk key can never become a form field or a credentials key.
  const fields = credentialFieldRows(platform?.credentialFields);
  // The platform catalogue comes from the API; only an https token page is
  // ever rendered as a link inside this credential dialog.
  const tokenUrl = safeUrl(platform?.tokenUrl);
  const isComplete = Boolean(platform?.idUsable) && fields.length > 0 && fields.every((field) => String(values[field.key] ?? '').trim());

  const close = () => {
    setValues({});
    setRevealed({});
    setError(null);
    onClose();
  };

  const submit = async () => {
    if (!platform?.idUsable) return;
    setIsSaving(true);
    setError(null);
    try {
      const credentials = Object.fromEntries(fields.map((field) => [field.key, String(values[field.key]).trim()]));
      const updated = await api.armory.connect(platform.id, credentials);
      onConnected(updated);
      toast.success(t('armory.linked', { platform: platform.name }));
      close();
    } catch (connectError) {
      // 422 platform_unauthorized: the platform refused the token. Shown inline; the user stays signed in.
      setError(connectError.code === 'platform_unauthorized' ? connectError.message || t('armory.rejected', { platform: platform.name }) : errorMessage(connectError));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Modal
      isOpen={Boolean(platform)}
      onClose={close}
      title={platform ? t('armory.connectPlatform', { platform: platform.name }) : ''}
      description={platform ? t('armory.modalBody', { platform: platform.name }) : ''}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" icon={<Icon name="lock" size={15} />} onClick={submit} isLoading={isSaving} disabled={!isComplete}>
            {t('armory.linkSecurely')}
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
          {tokenUrl && (
            <a className="connect-form__howto" href={tokenUrl} target="_blank" rel="noreferrer noopener">
              <Icon name="key" size={16} />
              <span>{t('armory.createToken', { platform: platform.name })}</span>
              <Icon name="external" size={14} />
            </a>
          )}

          {fields.map((field) => {
            const isSecret = field.type === 'secret';
            return (
              <Field key={field.key} label={field.label} hint={field.hint}>
                {(a11y) => (
                  <div className="secret-input">
                    <input
                      className="input mono"
                      type={isSecret && !revealed[field.key] ? 'password' : 'text'}
                      autoComplete="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      data-1p-ignore
                      data-lpignore="true"
                      placeholder={field.placeholder}
                      value={values[field.key] ?? ''}
                      onChange={(event) => setValues((current) => ({ ...current, [field.key]: event.target.value }))}
                      {...a11y}
                    />
                    {isSecret && (
                      <button
                        type="button"
                        className="secret-input__toggle"
                        onClick={() => setRevealed((current) => ({ ...current, [field.key]: !current[field.key] }))}
                      >
                        {revealed[field.key] ? t('armory.hide') : t('armory.show')}
                      </button>
                    )}
                  </div>
                )}
              </Field>
            );
          })}

          {error && (
            <p className="connect-form__error" role="alert">
              <Icon name="alert" size={16} />
              {error}
            </p>
          )}

          <ul className="connect-form__assurances">
            <li>
              <Icon name="lock" size={14} />
              {t('armory.secureNote')}
            </li>
            <li>
              <Icon name="armory" size={14} />
              {t('armory.noPassword', { platform: platform.name })}
            </li>
          </ul>
        </div>
      )}
    </Modal>
  );
}
