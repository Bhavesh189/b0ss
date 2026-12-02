/*
  AvatarPanel
  ---------------------------------------------------------------------------
  Desktop (>= 1100px) right-side panel on Home and hunt screens, like an
  assistant side panel: the avatar standing on its stage, the live step
  title under it, and a close button. When closed, a small tab on the right
  edge brings it back. Below 1100px the panel is not rendered; the avatar
  dock in the chat header opens <AvatarSheet> instead.
*/
import Icon from '../../components/Icon';
import { useSettings } from '../../context/SettingsContext';
import { t } from '../../i18n';
import AvatarStage from './AvatarStage';
import { setAvatarPanelOpen, useAvatarPanel } from './avatarPanelStore';
import './AvatarPanel.css';

export default function AvatarPanel() {
  const { panelOpen } = useAvatarPanel();
  const { settings } = useSettings();

  if (!panelOpen) {
    return (
      <button type="button" className="avatar-panel-tab" onClick={() => setAvatarPanelOpen(true)} aria-label={t('avatarPanel.open')} title={t('avatarPanel.open')}>
        <Icon name="chevronLeft" size={15} strokeWidth={2.2} />
      </button>
    );
  }

  return (
    <aside className="avatar-panel" aria-label={t('avatarPanel.label')}>
      <header className="avatar-panel__head">
        <span className="avatar-panel__title">{settings.assistantName}</span>
        <button type="button" className="avatar-panel__close" onClick={() => setAvatarPanelOpen(false)} aria-label={t('avatarPanel.close')} title={t('avatarPanel.close')}>
          <Icon name="chevronRight" size={16} strokeWidth={2.2} />
        </button>
      </header>
      <AvatarStage size={250} name={settings.assistantName} showName={false} className="avatar-panel__stage" followWork />
      <p className="avatar-panel__hint">{t('avatarPanel.hint')}</p>
    </aside>
  );
}
