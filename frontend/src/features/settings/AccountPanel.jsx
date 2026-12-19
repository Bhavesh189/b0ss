import { useEffect, useRef, useState } from 'react';
import Avatar from '../../components/Avatar';
import Button from '../../components/Button';
import { TextField } from '../../components/Field';
import Icon from '../../components/Icon';
import { useAuth } from '../../context/AuthContext';
import { t } from '../../i18n';
import { PHOTO_LIMIT, profileChanges, profileFields } from './profileForm';
import { useSettingsAction } from './useSettingsAction';
import './AccountPanel.css';

export default function AccountPanel({ isGuest }) {
  const { user, updateProfile, uploadProfilePhoto } = useAuth();
  const run = useSettingsAction();
  const fileInput = useRef(null);
  const [form, setForm] = useState(() => profileFields(user));
  const [busy, setBusy] = useState(null);
  const [photoError, setPhotoError] = useState('');

  useEffect(() => {
    setForm(profileFields(user));
  }, [user?.id, user?.name, user?.email, user?.hasPassword]);

  const changes = profileChanges(user, form);
  const locked = isGuest || Boolean(busy);
  const emailDirty = 'email' in changes;
  const valid = form.name.trim() && (!emailDirty || (changes.email && form.currentPassword));
  const canSave = !locked && Boolean(valid) && Object.keys(changes).length > 0;
  const managed = !isGuest && user?.hasPassword === false;
  const edited = form.name !== (user?.name ?? '') || form.email !== (user?.email ?? '');

  const save = async (event) => {
    event.preventDefault();
    if (!canSave) return;
    setBusy('save');
    await run(async () => setForm(profileFields(await updateProfile(changes))), t('settings.saved'));
    setBusy(null);
  };

  const uploadAvatar = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || locked) return;
    if (file.size > PHOTO_LIMIT) {
      setPhotoError(t('settings.photoTooLarge'));
      return;
    }
    setPhotoError('');
    setBusy('photo');
    await run(() => uploadProfilePhoto(file), t('settings.avatarUpdated'));
    setBusy(null);
  };

  return (
    <section className="profile-card">
      <header className="profile-card__head">
        <h3>{t('settings.account')}</h3>
        <p>{isGuest ? t('settings.accountGuest') : t('settings.accountHint')}</p>
      </header>
      <form className="profile-form" onSubmit={save}>
        <div className="profile-form__identity">
          <Avatar name={user?.name || t('account.guest')} src={user?.avatarUrl} size={64} />
          <div className="profile-form__who">
            <strong>{user?.name || t('account.guest')}</strong>
            {user?.email && <span>{user.email}</span>}
          </div>
          <div className="profile-form__upload">
            <Button size="sm" icon={<Icon name="upload" size={15} />} onClick={() => fileInput.current?.click()}
              isLoading={busy === 'photo'} disabled={locked}>
              {t('settings.changePhoto')}
            </Button>
            <p className="profile-form__limit">{t('settings.photoLimit')}</p>
            <input ref={fileInput} type="file" accept="image/*" hidden onChange={uploadAvatar} />
          </div>
        </div>
        {photoError && <p className="field__error" role="alert">{photoError}</p>}
        <div className="profile-form__fields">
          <TextField label={t('settings.yourName')} value={form.name} required maxLength={60}
            onChange={(name) => setForm((f) => ({ ...f, name }))} disabled={locked} autoComplete="name" />
          <TextField label={t('settings.email')} type="email" value={form.email} maxLength={254}
            onChange={(email) => setForm((f) => ({ ...f, email, currentPassword: '' }))}
            disabled={locked || managed} hint={managed ? t('settings.managedEmail') : undefined} autoComplete="email" />
        </div>
        {emailDirty && (
          <TextField label={t('settings.currentPassword')} type="password" required maxLength={200}
            value={form.currentPassword} onChange={(currentPassword) => setForm((f) => ({ ...f, currentPassword }))}
            disabled={locked} autoComplete="current-password" />
        )}
        {!isGuest && (
          <div className="settings-actions">
            <small role="status">{edited ? t('settings.unsavedChanges') : null}</small>
            {edited && <Button variant="ghost" disabled={locked} onClick={() => setForm(profileFields(user))}>{t('settings.discardChanges')}</Button>}
            <Button type="submit" variant="primary" isLoading={busy === 'save'} disabled={!canSave}>
              {t('common.save')}
            </Button>
          </div>
        )}
      </form>
    </section>
  );
}
