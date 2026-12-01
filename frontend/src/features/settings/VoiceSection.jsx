import { SPEAKING_STYLES } from '../../config/app';
import { useSettings } from '../../context/SettingsContext';
import { t } from '../../i18n';
import { SettingsGroup, SettingsSectionHeader } from './SettingsBlocks';
import Avatar from '../avatar';
import VoicePicker from './VoicePicker';

export default function VoiceSection() {
  const { settings, updateSetting } = useSettings();

  return (
    <>
      <SettingsSectionHeader title={t('settings.sections.voice')} description={t('settings.descriptions.voice')} />

      <SettingsGroup title={t('voice.avatar')} description={t('voice.avatarHint')}>
        <div className="avatar-preview">
          {/* Avatar loads its 3D scene as a separate chunk on its own */}
          <Avatar size="md" name={settings.assistantName} showStatus />
        </div>
      </SettingsGroup>

      <SettingsGroup title={t('voice.speakingStyle')} description={t('voice.speakingStyleHint')}>
        <div className="segmented" role="radiogroup" aria-label={t('voice.speakingStyle')}>
          {SPEAKING_STYLES.map((style) => (
            <button key={style} type="button" role="radio" aria-checked={settings.speakingStyle === style} className="segmented__item" onClick={() => updateSetting('speakingStyle', style)}>
              {t(`voice.styles.${style}`)}
            </button>
          ))}
        </div>
      </SettingsGroup>

      <SettingsGroup title={t('voice.title')} description={t('voice.hint')}>
        <VoicePicker value={settings.voiceId} onChange={(voiceId) => updateSetting('voiceId', voiceId)} />
      </SettingsGroup>
    </>
  );
}
