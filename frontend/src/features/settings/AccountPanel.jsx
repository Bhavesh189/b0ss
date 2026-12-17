import { useEffect, useRef, useState } from 'react';
import Avatar from '../../components/Avatar';
import Button from '../../components/Button';
import { TextField } from '../../components/Field';
import { useAuth } from '../../context/AuthContext';
import { t } from '../../i18n';
import { api } from '../../services';
import { SettingsGroup } from './SettingsBlocks';
import { useSettingsAction } from './useSettingsAction';

// Name, email and profile photo (PATCH /me, POST /me/avatar)
export default function AccountPanel({ isGuest }) {
  const { user, updateProfile } = useAuth();
  const run = useSettingsAction();
  const fileInput = useRef(null);
  const [form, setForm] = useState({ name: '', email: '', currentPassword: '' });
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => setForm({ name: user?.name ?? '', email: user?.email ?? '', currentPassword: '' }), [user?.name, user?.email]);

  const emailDirty = form.email !== (user?.email ?? '');
  const isDirty = form.name !== (user?.name ?? '') || emailDirty;

  const save = async () => {
    setIsSaving(true);
    await run(() => updateProfile({ name: form.name.trim(), email: form.email.trim(), ...(emailDirty ? { currentPassword: form.currentPassword } : {}) }), t('settings.saved'));
    setIsSaving(false);
  };

  const uploadAvatar = async (file) => {
    if (!file) return;
    await run(async () => updateProfile(await api.auth.uploadAvatar(file)), t('settings.avatarUpdated'));
  };

  return (
    <SettingsGroup title={t('settings.account')} description={isGuest ? t('settings.accountGuest') : t('settings.accountHint')}>
      <div className="account-panel">
        <div className="account-panel__photo">
          <Avatar name={form.name || t('account.guest')} src={user?.avatarUrl} size={64} />
          <Button size="sm" onClick={() => fileInput.current?.click()} disabled={isGuest}>
            {t('settings.changePhoto')}
          </Button>
          <input ref={fileInput} type="file" accept="image/*" hidden onChange={(event) => uploadAvatar(event.target.files?.[0])} />
        </div>
        <div className="account-panel__fields">
          <TextField label={t('settings.yourName')} value={form.name} onChange={(name) => setForm((f) => ({ ...f, name }))} disabled={isGuest} autoComplete="name" />
          <TextField label={t('settings.email')} type="email" value={form.email} onChange={(email) => setForm((f) => ({ ...f, email }))} disabled={isGuest} autoComplete="email" />
          {emailDirty && (
            <TextField label={t('settings.currentPassword')} type="password" value={form.currentPassword} onChange={(currentPassword) => setForm((f) => ({ ...f, currentPassword }))} autoComplete="current-password" />
          )}
          <div className="settings-actions">
            <Button variant="primary" onClick={save} isLoading={isSaving} disabled={isGuest || !isDirty || !form.name.trim()}>
              {t('common.save')}
            </Button>
          </div>
        </div>
      </div>
    </SettingsGroup>
  );
}
