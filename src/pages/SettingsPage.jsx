import PageHeader from '../components/PageHeader';
import Toggle from '../components/Toggle';
import Icon from '../components/Icon';
import { useSettings } from '../context/SettingsContext';
import { getVoices } from '../services/api';
import './SettingsPage.css';

export default function SettingsPage() {
  const { settings, updateSetting } = useSettings();
  const voices = getVoices();

  return (
    <div className="page page--narrow">
      <PageHeader title="Settings" subtitle="Make the assistant feel like yours." />

      <SettingsSection title="Profile">
        <div className="settings-profile">
          <span className="settings-profile__avatar">{settings.userName.charAt(0)}</span>
          <TextField
            label="Your name"
            value={settings.userName}
            onChange={(value) => updateSetting('userName', value)}
          />
        </div>
      </SettingsSection>

      <SettingsSection title="Assistant">
        <TextField
          label="Assistant name"
          value={settings.assistantName}
          onChange={(value) => updateSetting('assistantName', value)}
        />

        <div className="settings-field">
          <span className="settings-field__label">Voice</span>
          <div className="voice-picker" role="radiogroup" aria-label="Voice">
            {voices.map((voice) => {
              const isSelected = settings.voiceId === voice.id;
              return (
                <button
                  key={voice.id}
                  role="radio"
                  aria-checked={isSelected}
                  className={`voice-option ${isSelected ? 'voice-option--selected' : ''}`}
                  onClick={() => updateSetting('voiceId', voice.id)}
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
        </div>

        <div className="settings-field">
          <label className="settings-field__label" htmlFor="language">
            Reply language
          </label>
          <select
            id="language"
            className="settings-input"
            value={settings.language}
            onChange={(event) => updateSetting('language', event.target.value)}
          >
            <option>English</option>
            <option>Hindi</option>
            <option>Hinglish</option>
          </select>
        </div>
      </SettingsSection>

      <SettingsSection title="Appearance">
        <div className="theme-switch" role="radiogroup" aria-label="Theme">
          {['light', 'dark'].map((theme) => (
            <button
              key={theme}
              role="radio"
              aria-checked={settings.theme === theme}
              className={`theme-switch__option ${settings.theme === theme ? 'theme-switch__option--active' : ''}`}
              onClick={() => updateSetting('theme', theme)}
            >
              <Icon name={theme === 'light' ? 'sun' : 'moon'} size={18} />
              {theme === 'light' ? 'Light' : 'Dark'}
            </button>
          ))}
        </div>
      </SettingsSection>

      <SettingsSection title="Notifications">
        <SwitchRow
          label="Push notifications"
          description="Reminders and replies when you're away."
          checked={settings.notifications}
          onChange={(value) => updateSetting('notifications', value)}
        />
        <SwitchRow
          label="Proactive tips"
          description="Let the assistant suggest things before you ask."
          checked={settings.proactiveTips}
          onChange={(value) => updateSetting('proactiveTips', value)}
        />
      </SettingsSection>
    </div>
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

function TextField({ label, value, onChange }) {
  const id = label.toLowerCase().replace(/\s+/g, '-');
  return (
    <div className="settings-field">
      <label className="settings-field__label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        className="settings-input"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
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
