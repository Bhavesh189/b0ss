import { SelectField, TextField } from '../../components/Field';
import Toggle from '../../components/Toggle';
import { REPLY_LANGUAGES } from '../../config/app';
import { useSettings } from '../../context/SettingsContext';
import { t } from '../../i18n';
import { useAuth } from '../../context/AuthContext';
import AccountPanel from './AccountPanel';
import SaveAccountPanel from './SaveAccountPanel';
import AppearancePanel from './AppearancePanel';
import SecurityPanel from './SecurityPanel';
import { SettingsGroup, SettingsRow, SettingsSectionHeader } from './SettingsBlocks';
import UsagePanel from './UsagePanel';

export default function GeneralSection({ isGuest }) {
  const { settings, updateSetting } = useSettings();
  const { isGuestAccount } = useAuth();

  return (
    <>
      <SettingsSectionHeader title={t('settings.sections.general')} description={t('settings.descriptions.general')} />
      {/* Guests save their account here; everyone else edits their profile */}
      {isGuestAccount ? <SaveAccountPanel /> : <AccountPanel isGuest={isGuest} />}
      <SecurityPanel isGuest={isGuest} />
      <UsagePanel />

      <SettingsGroup title={t('settings.language')} description={t('settings.languageHint')}>
        <div className="settings-grid-2">
          <SelectField
            label={t('settings.replyLanguage')}
            value={settings.replyLanguage}
            options={REPLY_LANGUAGES.map((language) => ({ value: language.id, label: t(language.labelKey) }))}
            onChange={(value) => updateSetting('replyLanguage', value)}
          />
          <TextField
            label={t('settings.assistantName')}
            value={settings.assistantName}
            maxLength={24}
            onChange={(value) => updateSetting('assistantName', value)}
          />
        </div>
      </SettingsGroup>

      <AppearancePanel />

      <SettingsGroup title={t('settings.notifications')}>
        <SettingsRow label={t('settings.push')} hint={t('settings.pushHint')}>
          <Toggle checked={settings.notifications} onChange={(value) => updateSetting('notifications', value)} label={t('settings.push')} />
        </SettingsRow>
        <SettingsRow label={t('settings.tips')} hint={t('settings.tipsHint')}>
          <Toggle checked={settings.proactiveTips} onChange={(value) => updateSetting('proactiveTips', value)} label={t('settings.tips')} />
        </SettingsRow>
      </SettingsGroup>
    </>
  );
}
