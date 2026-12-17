/*
  AvatarSheet
  ---------------------------------------------------------------------------
  Phones and small tablets: the avatar opens as a bottom sheet (from the
  avatar dock in the hunt header). Swipe down, tap the backdrop or press
  Escape to close. Desktop uses <AvatarPanel> instead.
*/
import { useEffect, useRef, useState } from 'react';
import { Link, useMatch } from 'react-router-dom';
import Icon from '../../components/Icon';
import { FEATURES, ROUTES } from '../../config/app';
import { useSettings } from '../../context/SettingsContext';
import { t } from '../../i18n';
import { AgentTitle, StepLog } from './AvatarPanel';
import HuntTools from './HuntTools';
import AvatarStage from './AvatarStage';
import ScheduleMessageDialog from './ScheduleMessage';
import { setAvatarSheetOpen, useAvatarPanel } from './avatarPanelStore';
import './AvatarSheet.css';
import { useCallPath } from '../call/callLink';
import { dropComposerDraft } from '../chat/composerDraftStore';
import { CHANGE_AVATAR_DRAFT } from '../avatar/avatarChangeLogic';

const CLOSE_DRAG_PX = 90;

export default function AvatarSheet() {
  const callTo = useCallPath(); // a call from a hunt continues that hunt
  const chatId = useMatch('/chat/:chatId')?.params.chatId ?? null;
  const { sheetOpen } = useAvatarPanel();
  const { settings } = useSettings();
  const sheetRef = useRef(null);
  const drag = useRef(null);
  const [scheduleOpen, setScheduleOpen] = useState(false);

  useEffect(() => {
    if (!sheetOpen) return undefined;
    const onKey = (event) => event.key === 'Escape' && setAvatarSheetOpen(false);
    window.addEventListener('keydown', onKey);
    sheetRef.current?.focus({ preventScroll: true });
    return () => window.removeEventListener('keydown', onKey);
  }, [sheetOpen]);

  const onTouchStart = (event) => {
    drag.current = { y: event.touches[0].clientY, dy: 0 };
  };
  const onTouchMove = (event) => {
    if (!drag.current || !sheetRef.current) return;
    drag.current.dy = Math.max(0, event.touches[0].clientY - drag.current.y);
    sheetRef.current.style.transition = 'none';
    sheetRef.current.style.transform = `translateY(${drag.current.dy}px)`;
  };
  const onTouchEnd = () => {
    const dy = drag.current?.dy ?? 0;
    drag.current = null;
    if (sheetRef.current) {
      sheetRef.current.style.removeProperty('transition');
      sheetRef.current.style.removeProperty('transform');
    }
    if (dy > CLOSE_DRAG_PX) setAvatarSheetOpen(false);
  };

  return (
    <>
    <div className={`avatar-sheet ${sheetOpen ? 'avatar-sheet--open' : ''}`} aria-hidden={!sheetOpen}>
      <div className="avatar-sheet__backdrop" onClick={() => setAvatarSheetOpen(false)} />
      <div
        ref={sheetRef}
        className="avatar-sheet__panel"
        role="dialog"
        aria-modal="true"
        aria-label={t('avatarPanel.label')}
        tabIndex={-1}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
      >
        <span className="avatar-sheet__grabber" aria-hidden="true" />
        {/* Only mounted while open, so the animation doesn't run off-screen */}
        {sheetOpen && (
          <>
            <AvatarStage shape="circle" size={184} name={settings.assistantName} showStatus={false} followWork />
            <AgentTitle name={settings.assistantName} />
            {/* Scope + hunt options tucked in here, not on top of the chat */}
            <HuntTools chatId={chatId} />
            <StepLog />
          </>
        )}
        {/* New Hunt on its own, big; Call, Schedule message and Hide in one row at the very bottom */}
        <div className="avatar-sheet__actions">
          <Link to={ROUTES.home} className="avatar-sheet__btn avatar-sheet__btn--hunt" onClick={() => setAvatarSheetOpen(false)}>
            <Icon name="plus" size={18} strokeWidth={2.4} />
            {t('nav.newChat')}
          </Link>
          <div className="avatar-sheet__row">
            {FEATURES.voiceCall && (
              <Link to={callTo} className="avatar-sheet__btn avatar-sheet__btn--primary" onClick={() => setAvatarSheetOpen(false)}>
                <Icon name="phone" size={16} />
                <span>{t('chat.call')}</span>
              </Link>
            )}
            <button
              type="button"
              className="avatar-sheet__btn"
              onClick={() => {
                setAvatarSheetOpen(false);
                setScheduleOpen(true);
              }}
            >
              <Icon name="calendarClock" size={16} />
              <span>{t('avatarPanel.schedule')}</span>
            </button>
            <button type="button" className="avatar-sheet__btn avatar-sheet__btn--quiet" onClick={() => setAvatarSheetOpen(false)} aria-label={t('avatarPanel.hideSheet')}>
              <Icon name="chevronDown" size={16} />
              <span>{t('avatarPanel.closeShort')}</span>
            </button>
          </div>
          {/* Quiet footer action, not squeezed into the action row */}
          <button
            type="button"
            className="avatar-sheet__change-avatar"
            onClick={() => {
              setAvatarSheetOpen(false);
              dropComposerDraft(CHANGE_AVATAR_DRAFT);
            }}
          >
            <Icon name="palette" size={15} />
            <span>{t('voice.avatarChange')}</span>
          </button>
        </div>
      </div>
    </div>
    {/* Outside the sheet: the sheet ignores pointer events while closed */}
    <ScheduleMessageDialog isOpen={scheduleOpen} onClose={() => setScheduleOpen(false)} />
    </>
  );
}
