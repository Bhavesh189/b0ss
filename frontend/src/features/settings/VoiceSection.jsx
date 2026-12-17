import { SPEAKING_STYLES } from '../../config/app';
import { useSettings } from '../../context/SettingsContext';
import { t } from '../../i18n';
import { SettingsGroup, SettingsRow, SettingsSectionHeader } from './SettingsBlocks';
import AvatarStage from '../avatarPanel/AvatarStage';
import AvatarPicker from '../avatar/AvatarPicker';
import VoicePicker from './VoicePicker';
import VoiceSample from './VoiceSample';

export default function VoiceSection() {
  const { settings, updateSetting } = useSettings();

  return (
    <>
      <SettingsSectionHeader title={t('settings.sections.voice')} description={t('settings.descriptions.voice')} />

      <SettingsGroup title={t('voice.avatar')} description={t('voice.avatarHint')}>
        {/* Same theme-matched stage as the side panel; it shrinks to fit any width */}
        <AvatarStage size={180} name="B0SS" className="avatar-preview" />
        <AvatarPicker />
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
        {/* What a call sounds like right now: the picked voice, or B0SS's default */}
        <VoiceSample voiceId={settings.voiceId} language={settings.replyLanguage} />
        <VoicePicker value={settings.voiceId} onChange={(voiceId) => updateSetting('voiceId', voiceId)} />
      </SettingsGroup>

      <SettingsGroup title={t('voice.calls')}>
        <SettingsRow label={t('voice.autoHangup')} hint={t('voice.autoHangupHint')}>
          {/* Always on for everyone (saves server cost); the server enforces it too */}
          <span className="tag">{t('voice.alwaysOn')}</span>
        </SettingsRow>
      </SettingsGroup>
    </>
  );
}
