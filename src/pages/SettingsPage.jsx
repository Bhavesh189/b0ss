import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Avatar from '../components/Avatar';
import Button from '../components/Button';
import { SelectField, TextField } from '../components/Field';
import Icon from '../components/Icon';
import PageHeader from '../components/PageHeader';
import Skeleton from '../components/Skeleton';
import { ErrorState } from '../components/StateMessage';
import Toggle from '../components/Toggle';
import { REPLY_LANGUAGES, ROUTES, THEMES } from '../config/app';
import { useAuth } from '../context/AuthContext';
import { useSettings } from '../context/SettingsContext';
import { useToast } from '../context/ToastContext';
import { useAsync } from '../hooks/useAsync';
import { t } from '../i18n';
import { api } from '../services';
import { errorMessage } from '../utils/errors';
import './SettingsPage.css';

const PROFILE_SAVE_DELAY_MS = 600;

export default function SettingsPage() {
  const { settings, updateSetting } = useSettings();

  return (
    <div className="page page--narrow">
      <PageHeader title={t('settings.title')} subtitle={t('settings.subtitle')} />

      <SettingsSection title={t('settings.profile')}>
        <ProfileFields />
      </SettingsSection>

      <SettingsSection title={t('settings.assistant')}>
        <TextField
          label={t('settings.assistantName')}
          value={settings.assistantName}
          maxLength={40}
          onChange={(value) => updateSetting('assistantName', value)}
        />
        <VoicePicker value={settings.voiceId} onChange={(voiceId) => updateSetting('voiceId', voiceId)} />
        <SelectField
          label={t('settings.replyLanguage')}
          value={settings.replyLanguage}
          options={REPLY_LANGUAGES.map((language) => ({ value: language.id, label: t(language.labelKey) }))}
          onChange={(value) => updateSetting('replyLanguage', value)}
        />
      </SettingsSection>

      <SettingsSection title={t('settings.appearance')}>
        <div className="theme-switch" role="radiogroup" aria-label={t('settings.appearance')}>
          {THEMES.map((theme) => (
            <button
              key={theme}
              role="radio"
              aria-checked={settings.theme === theme}
              className={`theme-switch__option ${settings.theme === theme ? 'theme-switch__option--active' : ''}`}
              onClick={() => updateSetting('theme', theme)}
            >
              <Icon name={theme === 'light' ? 'sun' : 'moon'} size={18} />
              {t(`settings.${theme}`)}
            </button>
          ))}
        </div>
      </SettingsSection>

      <SettingsSection title={t('settings.notifications')}>
        <SwitchRow
          label={t('settings.push')}
          description={t('settings.pushHint')}
          checked={settings.notifications}
          onChange={(value) => updateSetting('notifications', value)}
        />
        <SwitchRow
          label={t('settings.tips')}
          description={t('settings.tipsHint')}
          checked={settings.proactiveTips}
          onChange={(value) => updateSetting('proactiveTips', value)}
        />
      </SettingsSection>

      <AccountSection />
    </div>
  );
}

// Name is saved to the user profile (not settings), a moment after typing stops
function ProfileFields() {
  const { user, updateProfile } = useAuth();
  const toast = useToast();
  const [name, setName] = useState(user?.name ?? '');

  useEffect(() => setName(user?.name ?? ''), [user?.name]);

  useEffect(() => {
    const trimmed = name.trim();
    if (!user || !trimmed || trimmed === user.name) return undefined;
    const timer = setTimeout(() => updateProfile({ name: trimmed }).catch((error) => toast.error(errorMessage(error))), PROFILE_SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [name, user, updateProfile, toast]);

  if (!user) return <Skeleton count={1} height={56} />;

  return (
    <div className="settings-profile">
      <Avatar name={name || user.name} src={user.avatarUrl} size={56} />
      <div className="settings-profile__fields">
        <TextField label={t('settings.yourName')} value={name} maxLength={60} onChange={setName} autoComplete="name" />
        {user.email && <p className="settings-profile__email">{user.email}</p>}
      </div>
    </div>
  );
}

function VoicePicker({ value, onChange }) {
  const voices = useAsync(() => api.call.getVoices(), []);

  return (
    <div className="settings-field">
      <span className="settings-field__label" id="voice-label">
        {t('settings.voice')}
      </span>
      {voices.isLoading && <Skeleton count={2} height={64} layout="grid" minWidth={200} />}
      {voices.error && <ErrorState error={voices.error} onRetry={voices.reload} />}
      {voices.data && (
        <div className="voice-picker" role="radiogroup" aria-labelledby="voice-label">
          {voices.data.map((voice, index) => {
            // With no saved choice, the first voice is the default
            const isSelected = value ? value === voice.id : index === 0;
            return (
              <button
                key={voice.id}
                role="radio"
                aria-checked={isSelected}
                className={`voice-option ${isSelected ? 'voice-option--selected' : ''}`}
                onClick={() => onChange(voice.id)}
              >
                <span className="voice-option__label">
                  {voice.label}
                  {isSelected && <Icon name="check" size={16} />}
                </span>
                <span className="voice-option__description">{voice.description}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function AccountSection() {
  const { isAuthRequired, logout } = useAuth();
  const navigate = useNavigate();
  const [isSigningOut, setIsSigningOut] = useState(false);

  if (!isAuthRequired) return null;

  const signOut = async () => {
    setIsSigningOut(true);
    await logout().catch(() => {});
    navigate(ROUTES.login, { replace: true });
  };

  return (
    <SettingsSection title={t('settings.account')}>
      <div>
        <Button variant="danger" icon={<Icon name="logout" size={17} />} onClick={signOut} isLoading={isSigningOut}>
          {t('settings.signOut')}
        </Button>
      </div>
    </SettingsSection>
  );
}

function SettingsSection({ title, children }) {
  return (
    <section className="settings-section">
      <h2 className="settings-section__title">{title}</h2>
      <div className="card settings-section__body">{children}</div>
    </section>
  );
}

function SwitchRow({ label, description, checked, onChange }) {
  return (
    <div className="switch-row">
      <div>
        <p className="switch-row__label">{label}</p>
        <p className="switch-row__description">{description}</p>
      </div>
      <Toggle checked={checked} onChange={onChange} label={label} />
    </div>
  );
}
