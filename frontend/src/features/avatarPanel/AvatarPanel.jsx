/*
  AvatarPanel
  ---------------------------------------------------------------------------
  Desktop (>= 1100px) right-side panel on Home and hunt screens, like an
  assistant side panel:
    header   the B0SS wordmark with the live step title right under it
    stage    the avatar (bust), which reacts to what it is doing
    steps    what B0SS has done in this hunt, newest first (max five);
             with nothing running, a single "Start hunt" action instead
  When closed, a small tab on the right edge brings it back. Below 1100px
  the panel is not rendered; the header DP opens <AvatarSheet> instead.
*/
import { Link } from 'react-router-dom';
import Icon from '../../components/Icon';
import Wordmark from '../../components/brand/Wordmark';
import { APP, ROUTES } from '../../config/app';
import { useSettings } from '../../context/SettingsContext';
import { t } from '../../i18n';
import { StatusLabel, useAvatarActivity, useAvatarSteps } from '../avatar';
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
        <AgentTitle name={settings.assistantName} />
        <button type="button" className="avatar-panel__close" onClick={() => setAvatarPanelOpen(false)} aria-label={t('avatarPanel.close')} title={t('avatarPanel.close')}>
          <Icon name="chevronRight" size={16} strokeWidth={2.2} />
        </button>
      </header>
      <AvatarStage size={190} name={settings.assistantName} showStatus={false} className="avatar-panel__stage" followWork />
      <StepLog />
    </aside>
  );
}

/** Brand name in the logo's own lettering, live step title underneath. */
export function AgentTitle({ name }) {
  const { state, label } = useAvatarActivity();
  return (
    <div className="agent-title">
      <span className="agent-title__name">
        {name === APP.name ? <Wordmark height={17} label={APP.name} /> : name}
      </span>
      <StatusLabel state={state} label={label} />
    </div>
  );
}

/** What B0SS has done in this hunt; "Start hunt" when there is nothing yet. */
export function StepLog({ onStart }) {
  const steps = useAvatarSteps();

  if (steps.length === 0) {
    return (
      <Link to={ROUTES.home} className="step-log__start" onClick={onStart}>
        <Icon name="plus" size={15} strokeWidth={2.4} />
        {t('avatarPanel.startHunt')}
      </Link>
    );
  }

  return (
    <ol className="step-log" aria-label={t('avatarPanel.steps')}>
      {steps.map((step) => (
        <li key={step.id} className={`step-log__item step-log__item--${step.status}`}>
          <span className="step-log__dot" aria-hidden="true">
            {step.status === 'done' && <Icon name="check" size={11} strokeWidth={3} />}
          </span>
          <span className="step-log__text" title={step.text}>
            {step.text}
          </span>
        </li>
      ))}
    </ol>
  );
}
