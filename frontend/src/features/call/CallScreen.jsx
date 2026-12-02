import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import Button from '../../components/Button';
import Icon from '../../components/Icon';
import { ROUTES } from '../../config/app';
import { useAuth } from '../../context/AuthContext';
import { useSettings } from '../../context/SettingsContext';
import GoogleGateCard from '../googleGate/GoogleGateCard';
import SecureCard from '../cards/SecureCard';
import { useVoices } from '../../hooks/useVoices';
import { t } from '../../i18n';
import { formatDuration } from '../../utils/date';
import Avatar from '../avatar';
import { useCallSession } from './useCallSession';
import { setCallNotice } from './callNotice';
import Waveform from './Waveform';
import './CallScreen.css';

// Call phases the avatar can show directly; anything else (connecting, ended) is idle
const AVATAR_STATE = { speaking: 'speaking', listening: 'listening', thinking: 'thinking' };

export default function CallScreen() {
  const navigate = useNavigate();
  const { settings, isLoaded } = useSettings();
  const { needsGoogle } = useAuth();

  // Wait for settings so we connect with the user's chosen voice
  if (!isLoaded) {
    return (
      <div className="call-screen">
        <div className="call-screen__stage">
          <Avatar size="lg" variant="full" state="thinking" label={t('call.connecting')} showStatus={false} />
          <p className="call-screen__status">{t('call.connecting')}</p>
        </div>
      </div>
    );
  }

  // Google message gate: no free messages left, so no call until Google is linked.
  // Once linked, the gate flips and ActiveCall mounts (and connects) fresh.
  if (needsGoogle) return <GoogleGateCall assistantName={settings.assistantName} navigate={navigate} />;

  return <ActiveCall voiceId={settings.voiceId} assistantName={settings.assistantName} navigate={navigate} />;
}

const leaveCall = (navigate) => (window.history.state?.idx > 0 ? navigate(-1) : navigate(ROUTES.home));

function GoogleGateCall({ assistantName, navigate }) {
  const leave = () => leaveCall(navigate);
  return (
    <div className="call-screen call-screen--gate">
      <header className="call-screen__header">
        <button className="call-screen__minimize" onClick={leave} aria-label={t('call.back')}>
          <Icon name="close" />
        </button>
        <div className="call-screen__meta">
          <span className="call-screen__name">{assistantName}</span>
        </div>
        <span />
      </header>
      <div className="call-screen__stage">
        <Avatar size="lg" variant="full" name={assistantName} state="idle" label={t('gate.title')} />
        <GoogleGateCard className="call-screen__gate" body={t('gate.callBody')} />
      </div>
      <footer className="call-screen__controls">
        <button className="call-screen__end" onClick={leave} aria-label={t('call.end')}>
          <Icon name="phone" size={26} strokeWidth={2} />
        </button>
      </footer>
    </div>
  );
}

function ActiveCall({ voiceId, assistantName, navigate }) {
  const call = useCallSession({ voiceId });
  const voices = useVoices();
  const voice = voices.items.find((item) => item.id === voiceId);
  const { markNeedsGoogle } = useAuth();

  // The server ran out of free messages for this account: switch to the Google card
  useEffect(() => {
    if (call.errorCode === 'google_login_required') markNeedsGoogle();
  }, [call.errorCode, markNeedsGoogle]);

  const isListening = call.phase === 'listening' && !call.isMuted;
  // Before launch there is no voice server; say so calmly instead of "failed"
  const isNotLive = call.errorCode === 'not_live';
  const statusText = isNotLive
    ? t('errors.notLive')
    : call.isMuted && !['ended', 'failed'].includes(call.phase)
      ? t('call.muted')
      : t(`call.${call.phase}`);

  // Go back to wherever the call was opened from, or to the chat if opened directly
  const leave = () => leaveCall(navigate);

  // B0SS ended the call because you asked it to ("call kaat de"): leave like the End button
  useEffect(() => {
    if (!call.endedByAgent) return;
    if (call.endedByAgent === 'idle') setCallNotice(t('call.endedIdle'));
    leaveCall(navigate);
  }, [call.endedByAgent, navigate]);

  const hangUp = async () => {
    await call.endCall();
    leave();
  };

  return (
    <div className={`call-screen call-screen--${isNotLive ? 'standby' : call.phase}`}>
      <header className="call-screen__header">
        <button className="call-screen__minimize" onClick={leave} aria-label={t('call.back')}>
          <Icon name="close" />
        </button>
        <div className="call-screen__meta">
          <span className="call-screen__name">{assistantName}</span>
          <span className="call-screen__timer">{call.phase === 'connecting' ? t('call.connecting') : formatDuration(call.seconds)}</span>
        </div>
        <span className="call-screen__voice">{t('call.voice', { voice: voice?.name ?? t('call.defaultVoice') })}</span>
      </header>

      <div className="call-screen__body">
      <div className="call-screen__left">
      <div className="call-screen__stage">
        {/* The one place the avatar is shown large */}
        <Avatar
          size="lg"
          variant="full"
          name={assistantName}
          state={call.activity?.state ?? AVATAR_STATE[call.phase] ?? 'idle'}
          label={call.activity?.label ?? statusText}
          followWork
        />
        <Waveform isActive={isListening} />
        <p className="call-screen__caption" aria-live="polite">
          {call.phase === 'speaking' ? call.caption : '\u00a0'}
        </p>

        {call.cards.length > 0 && (
          <div className="call-cards" aria-label={t('secureCards.onScreen')}>
            {call.cards.map((card) => (
              <SecureCard key={card.approvalId} card={card} compact onResolved={() => call.dropCard(card.approvalId)} />
            ))}
          </div>
        )}

        {call.errorCode === 'mic_blocked' && (
          <div className="call-screen__error" role="alert">
            <Icon name="alert" size={16} />
            <span>{t('call.micBlocked')}</span>
          </div>
        )}
        {call.phase === 'failed' && (
          <Button variant="secondary" onClick={leave}>
            {t('call.back')}
          </Button>
        )}
      </div>

      <footer className="call-screen__controls">
        <CallControl
          icon={call.isMuted ? 'micOff' : 'mic'}
          label={call.isMuted ? t('call.unmute') : t('call.mute')}
          isActive={call.isMuted}
          onClick={call.toggleMute}
        />
        <button className="call-screen__end" onClick={hangUp} aria-label={t('call.end')}>
          <Icon name="phone" size={26} strokeWidth={2} />
        </button>
        <CallControl
          icon="speaker"
          label={call.isSpeakerOn ? t('call.speakerOn') : t('call.speakerOff')}
          isActive={!call.isSpeakerOn}
          onClick={call.toggleSpeaker}
        />
      </footer>
      </div>

      {/* Wide screens: the conversation sits on the right, the avatar on the left */}
      <CallTranscript lines={call.transcript} partial={call.partial} assistantName={assistantName} />
      </div>
    </div>
  );
}

function CallTranscript({ lines, partial, assistantName }) {
  const endRef = useRef(null);
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }, [lines.length, partial?.text]);

  const all = partial ? [...lines, { id: 'partial', ...partial, isPartial: true }] : lines;
  return (
    <section className="call-transcript" aria-label={t('call.transcript')}>
      <h2 className="call-transcript__title">{t('call.transcript')}</h2>
      {all.length === 0 ? (
        <p className="call-transcript__empty">{t('call.transcriptEmpty')}</p>
      ) : (
        <ol className="call-transcript__list">
          {all.map((line) => (
            <li key={line.id} className={`call-line call-line--${line.role === 'user' ? 'user' : 'assistant'} ${line.isPartial ? 'call-line--partial' : ''}`}>
              <span className="call-line__who">{line.role === 'user' ? t('call.you') : assistantName}</span>
              <p className="call-line__text">{line.text}</p>
            </li>
          ))}
        </ol>
      )}
      <span ref={endRef} />
    </section>
  );
}

function CallControl({ icon, label, isActive, onClick }) {
  return (
    <button className={`call-screen__control ${isActive ? 'call-screen__control--active' : ''}`} onClick={onClick} aria-pressed={isActive}>
      <span className="call-screen__control-icon">
        <Icon name={icon} size={22} />
      </span>
      <span className="call-screen__control-label">{label}</span>
    </button>
  );
}
