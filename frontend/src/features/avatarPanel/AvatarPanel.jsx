/*
  AvatarPanel
  ---------------------------------------------------------------------------
  Desktop (>= 1100px) right-side panel on Home and hunt screens, like an
  assistant side panel:
    stage    the avatar (bust) in a round portrait, which reacts to what
             it is doing; a ring turns around it while it works
    name     B0SS under the avatar, with a live state line: "Free right
             now", "Working…", or "Hunting · <current step>"
    actions  Call (full-width accent), then Schedule message + Hide (Hide
             tucks the panel away; the tab on the right edge brings it back)
    scheduled the user's scheduled messages (text, time, Cancel), or a
             quiet "Nothing scheduled" line
    steps    every step of this hunt as its own card, oldest at the top:
             a spinner while it runs, a green tick when done, the next
             step added underneath. Saved with the hunt (the server
             rebuilds them from the hunt's log), so they survive reloads.
  When closed, a small tab on the right edge brings it back. Below 1100px
  the panel is not rendered; the header DP opens <AvatarSheet> instead.
*/
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import Icon from '../../components/Icon';
import Wordmark from '../../components/brand/Wordmark';
import { APP, FEATURES } from '../../config/app';
import { useSettings } from '../../context/SettingsContext';
import { t } from '../../i18n';
import { StatusLabel, useAvatarActivity, useAvatarSteps } from '../avatar';
import { DEFAULT_LABELS } from '../avatar/avatarStore';
import { visibleSteps } from '../avatar/huntSteps';
import AvatarStage from './AvatarStage';
import ScheduleMessageDialog from './ScheduleMessage';
import ScheduledList from './ScheduledList';
import { useCallPath } from '../call/callLink';
import { setAvatarPanelOpen, useAvatarPanel } from './avatarPanelStore';
import { dropComposerDraft } from '../chat/composerDraftStore';
import { CHANGE_AVATAR_DRAFT } from '../avatar/avatarChangeLogic';
import { useConnectionPhase } from '../../services/connectionStatus';
import './AvatarPanel.css';

export default function AvatarPanel() {
  const { panelOpen } = useAvatarPanel();
  const { settings } = useSettings();
  const callTo = useCallPath(); // a call from a hunt continues that hunt
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const connection = useConnectionPhase();

  if (!panelOpen) {
    return (
      <button type="button" className="avatar-panel-tab" onClick={() => setAvatarPanelOpen(true)} aria-label={t('avatarPanel.open')} title={t('avatarPanel.open')}>
        <Icon name="chevronLeft" size={15} strokeWidth={2.2} />
      </button>
    );
  }

  return (
    <aside className="avatar-panel" aria-label={t('avatarPanel.label')} data-connection={connection}>
      <AvatarStage shape="circle" size={196} name={settings.assistantName} showStatus={false} className="avatar-panel__stage" followWork />
      <AgentTitle name={settings.assistantName} />
      <div className="avatar-panel__actions">
        {FEATURES.voiceCall && (
          <Link to={callTo} className="avatar-panel__action avatar-panel__action--primary">
            <Icon name="phone" size={16} strokeWidth={2.2} />
            <span>{t('avatarPanel.call')}</span>
          </Link>
        )}
        <button type="button" className="avatar-panel__action" onClick={() => setScheduleOpen(true)}>
          <Icon name="calendarClock" size={16} />
          <span>{t('avatarPanel.schedule')}</span>
        </button>
        <button type="button" className="avatar-panel__action avatar-panel__action--quiet" onClick={() => setAvatarPanelOpen(false)} aria-label={t('avatarPanel.close')} title={t('avatarPanel.close')}>
          <Icon name="hidePanel" size={16} />
          <span>{t('avatarPanel.closeShort')}</span>
        </button>
      </div>
      <ScheduledList />
      <StepLog />
      {/* Quiet footer action: changing the avatar is a settings-like tweak,
          not a primary action under the portrait (Bhavesh, 2026-12-17). */}
      <button
        type="button"
        className="avatar-panel__change-avatar"
        onClick={() => dropComposerDraft(CHANGE_AVATAR_DRAFT)}
      >
        <Icon name="palette" size={15} />
        <span>{t('voice.avatarChange')}</span>
      </button>
      <ScheduleMessageDialog isOpen={scheduleOpen} onClose={() => setScheduleOpen(false)} />
    </aside>
  );
}

const HUNT_STATES = ['searching', 'scanning', 'recon'];

/**
 * The live state line under the name: "Free right now" when idle, "Working…"
 * / "Thinking…" while busy, and "Hunting · <what it is doing>" during recon
 * and scans (the backend sends the real step, e.g. "Probing api.example.com").
 */
export function statusLine(state, label) {
  const base = DEFAULT_LABELS[state] ?? DEFAULT_LABELS.writing;
  const specific = label && label !== base && !Object.values(DEFAULT_LABELS).includes(label) ? label : null;
  if (state === 'idle') return DEFAULT_LABELS.idle;
  if (!specific) return base;
  return HUNT_STATES.includes(state) ? `Hunting · ${specific}` : specific;
}

/** Name under the avatar (in the logo's own lettering), live state line under it. */
export function AgentTitle({ name }) {
  const activity = useAvatarActivity();
  const connection = useConnectionPhase();
  // Offline / reconnecting wins over the normal line; "Connected" shows briefly after
  const state = connection === 'connecting' ? 'connecting' : connection === 'connected' ? 'connected' : activity.state;
  const label = connection === 'connecting' ? t('avatarPanel.connecting') : connection === 'connected' ? t('avatarPanel.connected') : activity.label;
  return (
    <div className="agent-title">
      <span className="agent-title__name">
        {name === APP.name ? <Wordmark height={18} label={APP.name} /> : name}
      </span>
      <StatusLabel state={state} label={connection === 'ok' ? statusLine(state, label) : label} />
    </div>
  );
}

const STEP_STATUS = { active: 'avatarPanel.stepRunning', done: 'avatarPanel.stepDone', error: 'avatarPanel.stepFailed', stopped: 'avatarPanel.stepStopped' };

/** Every step of this hunt as a card (oldest first); nothing when there are none yet. */
export function StepLog() {
  const steps = visibleSteps(useAvatarSteps());
  const endRef = useRef(null);
  const last = steps.at(-1);

  // Follow the newest step as it is added (or finishes). Scroll ONLY the step
  // list itself: scrollIntoView also scrolled the panel and the whole page
  // (the page slid up and showed blank space under the app).
  useEffect(() => {
    // desktop: the whole panel scrolls; phone sheet: the list scrolls itself
    const list = endRef.current?.closest('.avatar-panel') ?? endRef.current?.closest('.step-log');
    if (list && list.scrollHeight > list.clientHeight) list.scrollTo({ top: list.scrollHeight, behavior: 'smooth' });
  }, [steps.length, last?.status]);

  if (steps.length === 0) return null;

  return (
    <ol className="step-log" aria-label={t('avatarPanel.steps')}>
      {steps.map((step, index) => (
        <li
          key={step.id}
          className={`step-card step-card--${step.status} ${index > 0 && steps[index - 1].turn !== step.turn ? 'step-card--new-turn' : ''}`}
          aria-current={step.status === 'active' ? 'step' : undefined}
        >
          <span className="step-card__mark" aria-hidden="true">
            {step.status === 'active' && <span className="step-card__spinner" />}
            {step.status === 'done' && <Icon name="check" size={12} strokeWidth={3} />}
            {step.status === 'error' && <Icon name="close" size={12} strokeWidth={3} />}
            {step.status === 'stopped' && <span className="step-card__stop" />}
          </span>
          <span className="step-card__text" title={step.text}>
            {step.text}
          </span>
          <span className="visually-hidden">{t(STEP_STATUS[step.status] ?? STEP_STATUS.done)}</span>
        </li>
      ))}
      <li ref={endRef} className="step-log__end" aria-hidden="true" />
    </ol>
  );
}
