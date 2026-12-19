import { useId, useRef, useState } from 'react';
import Button from '../../components/Button';
import PasswordField from '../../components/auth/PasswordField';
import { changeErrors, MIN_PASSWORD } from '../../components/auth/accountFields';
import Icon from '../../components/Icon';
import Modal from '../../components/Modal';
import Spinner from '../../components/Spinner';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useAsync } from '../../hooks/useAsync';
import { t } from '../../i18n';
import { api } from '../../services';
import { formatRelativeDate } from '../../utils/date';
import { errorMessage } from '../../utils/errors';
import { onlyCurrentSession, sessionRows, withoutSession } from './sessionRows';
import { SettingsGroup, SettingsRow } from './SettingsBlocks';
import { useSettingsAction } from './useSettingsAction';
import './SecurityPanel.css';

export default function SecurityPanel({ isGuest }) {
  const { user } = useAuth();
  if (isGuest || !user || user.isGuest) return null;
  // No device list or partially edited password carries across accounts.
  return <AccountSecurity key={user.id} />;
}

function AccountSecurity() {
  const run = useSettingsAction();
  const sessions = useAsync(() => api.auth.listSessions(), []);
  const [isPasswordOpen, setIsPasswordOpen] = useState(false);
  const changeButton = useRef(null);
  const dismissPassword = () => {
    setIsPasswordOpen(false);
    requestAnimationFrame(() => changeButton.current?.focus({ preventScroll: true }));
  };
  const [pending, setPending] = useState(null);
  const devices = sessionRows(sessions.data);
  const others = devices.filter((session) => !session.current);
  const busy = pending !== null;
  const revoke = async (device) => {
    if (busy || device?.current || (device && !device.canRevoke)) return;
    setPending(device ? device.id : 'others');
    try {
      const done = device
        ? await run(() => api.auth.revokeSession(device.id), t('settings.sessionRevoked'))
        : await run(() => api.auth.revokeOtherSessions(), t('settings.othersSignedOut'));
      if (done) sessions.setData((list) => device ? withoutSession(list, device.id) : onlyCurrentSession(list));
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="account-security">
      <SettingsGroup title={t('settings.security')} description={t('settings.securityHint')}>
        <SettingsRow label={t('settings.password')} hint={t('settings.passwordHint')}>
          <Button ref={changeButton} size="sm" onClick={() => setIsPasswordOpen(true)}>
            {t('settings.changePassword')}
          </Button>
        </SettingsRow>
        <div className="settings-row settings-row--stack">
          <div className="settings-row__text">
            <span className="settings-row__label">{t('settings.sessions')}</span>
            <span className="settings-row__hint">{t('settings.sessionsHint')}</span>
          </div>
          {sessions.isLoading ? (
            <p className="account-security__notice" role="status"><Spinner size={16} /> {t('common.loading')}</p>
          ) : sessions.error ? (
            <div className="account-security__notice" role="alert">
              <span>{t('settings.sessionsFailed')}</span>
              <Button size="sm" onClick={sessions.reload}>{t('common.retry')}</Button>
            </div>
          ) : devices.length ? (
            <ul className="session-list" aria-label={t('settings.sessions')} aria-busy={busy}>
              {devices.map((session, index) => (
                <li key={session.id ?? `row-${index}`} className="session-list__item">
                  <span className="account-security__device">
                    <Icon name={/iphone|android|mobile/i.test(session.device) ? 'phone' : 'monitor'} size={19} />
                  </span>
                  <span className="session-list__text">
                    <span>{session.device || t('settings.unknownDevice')}</span>
                    <span className="session-list__meta">
                      {[session.location, !session.current && session.lastActiveAt && formatRelativeDate(session.lastActiveAt)]
                        .filter(Boolean).join(' · ')}
                    </span>
                  </span>
                  {session.current
                    ? <span className="account-security__current">{t('settings.thisDevice')}</span>
                    : session.canRevoke ? <Button size="sm" variant="ghost" onClick={() => revoke(session)} disabled={busy}
                        isLoading={pending === session.id} aria-label={t('settings.revokeDevice', { device: session.device || t('settings.unknownDevice') })}>
                        {t('settings.revoke')}
                      </Button> : null}
                </li>
              ))}
            </ul>
          ) : <p className="account-security__notice" role="status">{t('settings.noSessions')}</p>}
          {!sessions.error && !sessions.isLoading && others.length > 0 && (
            <div className="settings-actions">
              <Button size="sm" variant="danger" disabled={busy} isLoading={pending === 'others'} onClick={() => revoke()}>
                {t('settings.signOutOthers')}
              </Button>
            </div>
          )}
        </div>
      </SettingsGroup>
      {isPasswordOpen && <ChangePasswordModal onClose={dismissPassword} />}
    </div>
  );
}

function ChangePasswordModal({ onClose }) {
  const formId = useId();
  const toast = useToast();
  const { user, refreshUser } = useAuth();
  const needsCurrent = user?.hasPassword !== false;
  const [form, setForm] = useState({ currentPassword: '', newPassword: '', confirm: '' });
  const [error, setError] = useState({});
  const [isSaving, setIsSaving] = useState(false);
  const close = () => { if (!isSaving) onClose(); };

  const submit = async (event) => {
    event.preventDefault();
    if (isSaving) return;
    const invalid = changeErrors(form, needsCurrent);
    const first = Object.keys(invalid)[0];
    if (first) {
      setError(Object.fromEntries(Object.entries(invalid).map(([field, key]) => [field, t(key, { min: MIN_PASSWORD })])));
      event.currentTarget.elements.namedItem(first).focus({ preventScroll: true });
      return;
    }
    setIsSaving(true);
    setError({});
    try {
      await api.auth.changePassword({ currentPassword: form.currentPassword, newPassword: form.newPassword });
      toast.success(t('settings.passwordChanged'));
      if (!needsCurrent) refreshUser();
      onClose();
    } catch (failure) {
      setError({ request: errorMessage(failure) });
      setIsSaving(false);
    }
  };

  const set = (key) => (value) => {
    setError({});
    setForm((f) => ({ ...f, [key]: value }));
  };
  return (
    <Modal isOpen onClose={close} title={t('settings.changePassword')} size="sm" footer={
      <>
        <Button variant="ghost" onClick={close} disabled={isSaving}>{t('common.cancel')}</Button>
        <Button variant="primary" type="submit" form={formId} isLoading={isSaving}>{t('settings.updatePassword')}</Button>
      </>
    }>
      <form id={formId} className="form-stack" noValidate aria-busy={isSaving} onSubmit={submit}>
        {needsCurrent && <PasswordField name="currentPassword" label={t('settings.currentPassword')} autoComplete="current-password"
          value={form.currentPassword} onChange={set('currentPassword')} disabled={isSaving} error={error.currentPassword} required />}
        <PasswordField name="newPassword" label={t('settings.newPassword')} autoComplete="new-password" value={form.newPassword}
          onChange={set('newPassword')} hint={t('auth.passwordRule', { min: MIN_PASSWORD })} disabled={isSaving} error={error.newPassword} required />
        <PasswordField name="confirm" label={t('settings.confirmPassword')} autoComplete="new-password" value={form.confirm}
          onChange={set('confirm')} disabled={isSaving} error={error.confirm} required />
        {error.request && <p className="field__error" role="alert">{error.request}</p>}
      </form>
    </Modal>
  );
}
