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
             tucks the panel away; the edge line on its left edge — click,
             or hold + drag, like the left sidebar — brings it back)
    scheduled the user's scheduled messages (text, time, Cancel), or a
             quiet "Nothing scheduled" line
    steps    every step of this hunt as its own card, oldest at the top:
             a spinner while it runs, a green tick when done, the next
             step added underneath. Saved with the hunt (the server
             rebuilds them from the hunt's log), so they survive reloads.
  When closed, the edge line on the right edge brings it back. Below 1100px
  the panel is not rendered; the header DP opens <AvatarSheet> instead.
*/
import { useEffect, useRef, useState } from 'react';
import { Link, useMatch } from 'react-router-dom';
import Icon from '../../components/Icon';
import Wordmark from '../../components/brand/Wordmark';
import { APP, FEATURES } from '../../config/app';
import { useSettings } from '../../context/SettingsContext';
import { t } from '../../i18n';
import { StatusLabel, useAvatarActivity, useAvatarSteps } from '../avatar';
import { DEFAULT_LABELS } from '../avatar/avatarStore';
import { shouldFollowSteps, visibleSteps } from '../avatar/huntSteps';
import HuntTools from './HuntTools';
import AvatarStage from './AvatarStage';
import ScheduleMessageDialog from './ScheduleMessage';
import ScheduledList from './ScheduledList';
import { useCallPath } from '../call/callLink';
import { setAvatarPanelOpen, useAvatarPanel } from './avatarPanelStore';
import { dropComposerDraft } from '../chat/composerDraftStore';
import { CHANGE_AVATAR_DRAFT } from '../avatar/avatarChangeLogic';
import { useConnectionPhase } from '../../services/connectionStatus';
import {
  EDGE_DRAG_START_PX,
  EDGE_HOLD_MS,
  edgeProgress,
  snapOpenRight,
} from '../../layouts/sidebarEdgeLogic';
import './AvatarPanel.css';

export default function AvatarPanel() {
  const { panelOpen } = useAvatarPanel();
  const { settings } = useSettings();
  const callTo = useCallPath(); // a call from a hunt continues that hunt
  const chatId = useMatch('/chat/:chatId')?.params.chatId ?? null;
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const connection = useConnectionPhase();
  const panelRef = useRef(null);

  // The panel stays mounted at width 0 when shut so the edge line can
  // drag it open from anywhere (same interaction as the left sidebar).
  return (
    <>
      <aside
        ref={panelRef}
        id="avatar-panel"
        className={`avatar-panel ${panelOpen ? 'avatar-panel--open' : ''}`}
        aria-label={t('avatarPanel.label')}
        aria-hidden={!panelOpen}
        inert={!panelOpen}
        data-connection={connection}
      >
        <div className="avatar-panel__inner">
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
          {/* Scope + hunt options live here, inside the panel — the top
              of the chat stays simple (Bhavesh, 2026-12-17). */}
          <HuntTools chatId={chatId} />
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
        </div>
      </aside>
      {/* Outside the aside: closing the panel must never trap an open dialog
          inside the width-0, inert panel. */}
      <ScheduleMessageDialog isOpen={scheduleOpen} onClose={() => setScheduleOpen(false)} />
      <PanelEdge panelOpen={panelOpen} panelRef={panelRef} />
    </>
  );
}

/* Panel width mirrors the CSS clamp(280px, 23vw, 336px). */
function panelFullWidth() {
  return Math.min(336, Math.max(280, window.innerWidth * 0.23));
}

/*
  The right edge line (Bhavesh: same as the left sidebar's): a slim line on
  the B0SS panel's edge. Click/tap toggles it; hold it (it thickens) and
  drag to pull the panel open or push it shut from anywhere along the edge.
  Keyboard: it's a real button (aria-expanded / aria-controls).
*/
function PanelEdge({ panelOpen, panelRef }) {
  const drag = useRef(null);
  const suppressClick = useRef(false);
  const [held, setHeld] = useState(false);
  const [dragging, setDragging] = useState(false);

  const clearInline = () => {
    const panel = panelRef.current;
    if (!panel) return;
    panel.style.removeProperty('width');
    panel.style.removeProperty('transition');
    panel.style.removeProperty('border-left-color');
    const inner = panel.querySelector('.avatar-panel__inner');
    inner?.style.removeProperty('opacity');
    inner?.style.removeProperty('transform');
    inner?.style.removeProperty('transition');
  };

  const applyDrag = (reveal) => {
    const d = drag.current;
    const panel = panelRef.current;
    if (!d || !panel) return;
    const progress = edgeProgress(reveal, d.full);
    panel.style.transition = 'none';
    panel.style.width = `${reveal}px`;
    panel.style.borderLeftColor = reveal > 0 ? 'var(--border)' : 'transparent';
    const inner = panel.querySelector('.avatar-panel__inner');
    if (inner) {
      inner.style.transition = 'none';
      inner.style.opacity = String(progress);
      inner.style.transform = `translateX(${14 * (1 - progress)}px)`;
    }
    d.handle.style.right = `${reveal - 9}px`;
  };

  const finish = (event, cancelled = false) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    clearTimeout(d.holdTimer);
    setHeld(false);
    setDragging(false);
    d.handle.style.removeProperty('right');
    if (!d.moved) {
      clearInline();
      return; // plain click: onClick toggles
    }
    suppressClick.current = true;
    const velocity = d.lastT ? (event.clientX - d.lastX) / Math.max(1, event.timeStamp - d.lastT) : 0;
    const shouldOpen = !cancelled && snapOpenRight(d.reveal, d.full, velocity);
    const target = shouldOpen ? d.full : 0;
    const panel = panelRef.current;
    if (panel) {
      panel.style.transition = 'width 280ms cubic-bezier(0.32, 0.72, 0, 1)';
      panel.style.width = `${target}px`;
      const inner = panel.querySelector('.avatar-panel__inner');
      if (inner) {
        inner.style.transition = 'opacity 240ms ease, transform 280ms cubic-bezier(0.32, 0.72, 0, 1)';
        inner.style.opacity = shouldOpen ? '1' : '0';
        inner.style.transform = shouldOpen ? 'translateX(0)' : 'translateX(14px)';
      }
    }
    window.setTimeout(() => {
      clearInline();
      setAvatarPanelOpen(shouldOpen);
    }, 290);
  };

  const onPointerDown = (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    const full = panelFullWidth();
    const startReveal = panelOpen ? full : 0;
    drag.current = {
      full,
      startX: event.clientX,
      startReveal,
      reveal: startReveal,
      moved: false,
      lastX: event.clientX,
      lastT: event.timeStamp,
      handle: event.currentTarget,
      holdTimer: window.setTimeout(() => setHeld(true), EDGE_HOLD_MS),
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (event) => {
    const d = drag.current;
    if (!d) return;
    const dx = event.clientX - d.startX;
    if (!d.moved && Math.abs(dx) < EDGE_DRAG_START_PX) return;
    if (!d.moved) {
      d.moved = true;
      setDragging(true);
      setHeld(true);
    }
    d.lastX = event.clientX;
    d.lastT = event.timeStamp;
    // Reveal follows the pointer, anchored where the grab started so the
    // line never jumps out from under the finger.
    d.reveal = Math.min(d.full, Math.max(0, d.startReveal - dx));
    applyDrag(d.reveal);
  };

  const onClick = () => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    setAvatarPanelOpen(!panelOpen);
  };

  return (
    <button
      type="button"
      className={`sidebar-edge sidebar-edge--right ${panelOpen ? 'sidebar-edge--open' : ''} ${held ? 'sidebar-edge--held' : ''} ${dragging ? 'sidebar-edge--dragging' : ''}`}
      aria-label={panelOpen ? t('avatarPanel.close') : t('avatarPanel.open')}
      aria-expanded={panelOpen}
      aria-controls="avatar-panel"
      title={panelOpen ? t('avatarPanel.close') : t('avatarPanel.open')}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => finish(event)}
      onPointerCancel={(event) => finish(event, true)}
      onClick={onClick}
    >
      <span className="sidebar-edge__line" aria-hidden="true" />
    </button>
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
  const seenRef = useRef(false);
  const previousCountRef = useRef(0);

  // The panel must stay fixed on load/refresh/return: restored steps never
  // scroll it (that was the auto-scroll Bhavesh reported, 2026-12-17 — this
  // effect used to smooth-scroll the whole panel to the bottom on mount).
  // Only a new step arriving while the user is already near the bottom is
  // followed, and only the panel/list itself scrolls, never the page.
  useEffect(() => {
    const list = endRef.current?.closest('.avatar-panel__inner') ?? endRef.current?.closest('.step-log');
    const distanceFromBottom = list ? list.scrollHeight - list.scrollTop - list.clientHeight : Infinity;
    if (list && shouldFollowSteps({
      seen: seenRef.current,
      previousCount: previousCountRef.current,
      count: steps.length,
      distanceFromBottom,
    })) {
      list.scrollTo({ top: list.scrollHeight, behavior: 'smooth' });
    }
    seenRef.current = true;
    previousCountRef.current = steps.length;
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
