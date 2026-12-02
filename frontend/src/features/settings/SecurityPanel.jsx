import { useState } from 'react';
import Button from '../../components/Button';
import { TextField } from '../../components/Field';
import Icon from '../../components/Icon';
import Modal from '../../components/Modal';
import { useAuth } from '../../context/AuthContext';
import { useAsync } from '../../hooks/useAsync';
import { t } from '../../i18n';
import { api } from '../../services';
import { formatRelativeDate } from '../../utils/date';
import { errorMessage } from '../../utils/errors';
import { SettingsGroup, SettingsRow } from './SettingsBlocks';
import { useSettingsAction } from './useSettingsAction';

const MIN_PASSWORD = 10;

// Change password + the list of signed-in devices (/me/password, /me/sessions)
export default function SecurityPanel({ isGuest }) {
  const run = useSettingsAction();
  const sessions = useAsync(() => (isGuest ? Promise.resolve([]) : api.auth.listSessions()), [isGuest]);
  const [isPasswordOpen, setIsPasswordOpen] = useState(false);
  const others = (sessions.data ?? []).filter((session) => !session.current);

  const revoke = async (id) => {
    if (await run(() => api.auth.revokeSession(id), t('settings.sessionRevoked'))) sessions.setData((list) => list.filter((s) => s.id !== id));
  };
  const revokeOthers = async () => {
    if (await run(() => api.auth.revokeOtherSessions(), t('settings.othersSignedOut'))) sessions.setData((list) => list.filter((s) => s.current));
  };

  return (
    <SettingsGroup title={t('settings.security')} description={t('settings.securityHint')}>
      <SettingsRow label={t('settings.password')} hint={t('settings.passwordHint')}>
        <Button size="sm" onClick={() => setIsPasswordOpen(true)} disabled={isGuest}>
          {t('settings.changePassword')}
        </Button>
      </SettingsRow>

      <div className="settings-row settings-row--stack">
        <div className="settings-row__text">
          <span className="settings-row__label">{t('settings.sessions')}</span>
          <span className="settings-row__hint">{isGuest ? t('settings.sessionsGuest') : t('settings.sessionsHint')}</span>
        </div>
        {!isGuest && (
          <ul className="session-list">
            {(sessions.data ?? []).map((session) => (
              <li key={session.id} className="session-list__item">
                <Icon name={/iphone|android|mobile/i.test(session.device) ? 'phone' : 'monitor'} size={18} />
                <span className="session-list__text">
                  <span>{session.device}</span>
                  <span className="session-list__meta">
                    {[session.location, session.current ? t('settings.thisDevice') : formatRelativeDate(session.lastActiveAt)].filter(Boolean).join(' · ')}
                  </span>
                </span>
                {!session.current && (
                  <Button size="sm" variant="ghost" onClick={() => revoke(session.id)}>
                    {t('settings.revoke')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {others.length > 0 && (
          <div className="settings-actions">
            <Button size="sm" variant="danger" onClick={revokeOthers}>
              {t('settings.signOutOthers')}
            </Button>
          </div>
        )}
      </div>

      <ChangePasswordModal isOpen={isPasswordOpen} onClose={() => setIsPasswordOpen(false)} />
    </SettingsGroup>
  );
}

function ChangePasswordModal({ isOpen, onClose }) {
  const run = useSettingsAction();
  // Accounts made with Google have no password yet: they just set one
  const needsCurrent = useAuth().user?.hasPassword !== false;
  const [form, setForm] = useState({ currentPassword: '', newPassword: '', confirm: '' });
  const [error, setError] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  const close = () => {
    setForm({ currentPassword: '', newPassword: '', confirm: '' });
    setError('');
    onClose();
  };

  // Validate locally first; the server re-checks everything
  const submit = async () => {
    if (form.newPassword.length < MIN_PASSWORD) return setError(t('auth.passwordRule', { min: MIN_PASSWORD }));
    if (form.newPassword !== form.confirm) return setError(t('settings.passwordMismatch'));
    setIsSaving(true);
    try {
      await api.auth.changePassword({ currentPassword: form.currentPassword, newPassword: form.newPassword });
      await run(async () => {}, t('settings.passwordChanged'));
      close();
    } catch (failure) {
      // Wrong current password is shown inline (403 wrong_password never signs you out)
      setError(errorMessage(failure));
    } finally {
      setIsSaving(false);
    }
  };

  const set = (key) => (value) => setForm((f) => ({ ...f, [key]: value }));

  return (
    <Modal
      isOpen={isOpen}
      onClose={close}
      title={t('settings.changePassword')}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" onClick={submit} isLoading={isSaving} disabled={(needsCurrent && !form.currentPassword) || !form.newPassword}>
            {t('settings.updatePassword')}
          </Button>
        </>
      }
    >
      <div className="form-stack">
        {needsCurrent && (
          <TextField label={t('settings.currentPassword')} type="password" autoComplete="current-password" value={form.currentPassword} onChange={set('currentPassword')} />
        )}
        <TextField label={t('settings.newPassword')} type="password" autoComplete="new-password" value={form.newPassword} onChange={set('newPassword')} hint={t('auth.passwordRule', { min: MIN_PASSWORD })} />
        <TextField label={t('settings.confirmPassword')} type="password" autoComplete="new-password" value={form.confirm} onChange={set('confirm')} error={error || undefined} />
      </div>
    </Modal>
  );
}
