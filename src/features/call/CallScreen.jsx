import { useNavigate } from 'react-router-dom';
import BossOrb from '../../components/BossOrb';
import Button from '../../components/Button';
import Icon from '../../components/Icon';
import { ROUTES } from '../../config/app';
import { useSettings } from '../../context/SettingsContext';
import { useAsync } from '../../hooks/useAsync';
import { t } from '../../i18n';
import { api } from '../../services';
import { formatDuration } from '../../utils/date';
import { useCallSession } from './useCallSession';
import Waveform from './Waveform';
import './CallScreen.css';

const ORB_STATE = { speaking: 'speaking', listening: 'listening', thinking: 'listening' };

export default function CallScreen() {
  const navigate = useNavigate();
  const { settings, isLoaded } = useSettings();

  // Wait for settings so we connect with the user's chosen voice
  if (!isLoaded) {
    return (
      <div className="call-screen">
        <div className="call-screen__stage">
          <BossOrb size={220} state="idle" />
          <p className="call-screen__status">{t('call.connecting')}</p>
        </div>
      </div>
    );
  }

  return <ActiveCall voiceId={settings.voiceId} assistantName={settings.assistantName} navigate={navigate} />;
}

function ActiveCall({ voiceId, assistantName, navigate }) {
  const call = useCallSession({ voiceId });
  const voices = useAsync(() => api.call.getVoices(), []);
  const voice = voices.data?.find((item) => item.id === voiceId);

  const isListening = call.phase === 'listening' && !call.isMuted;
  const statusText = call.isMuted && !['ended', 'failed'].includes(call.phase) ? t('call.muted') : t(`call.${call.phase}`);

  // Go back to wherever the call was opened from, or to the chat if opened directly
  const leave = () => (window.history.state?.idx > 0 ? navigate(-1) : navigate(ROUTES.home));

  const hangUp = async () => {
    await call.endCall();
    leave();
  };

  return (
    <div className={`call-screen call-screen--${call.phase}`}>
      <header className="call-screen__header">
        <button className="call-screen__minimize" onClick={leave} aria-label={t('call.back')}>
          <Icon name="close" />
        </button>
        <div className="call-screen__meta">
          <span className="call-screen__name">{assistantName}</span>
          <span className="call-screen__timer">{call.phase === 'connecting' ? t('call.connecting') : formatDuration(call.seconds)}</span>
        </div>
        <span className="call-screen__voice">{t('call.voice', { voice: voice?.label ?? t('call.defaultVoice') })}</span>
      </header>

      <div className="call-screen__stage">
        <BossOrb size={220} state={ORB_STATE[call.phase] ?? 'idle'} />
        <p className="call-screen__status" role="status">
          {statusText}
        </p>
        <Waveform isActive={isListening} />
        <p className="call-screen__caption" aria-live="polite">
          {call.phase === 'speaking' ? call.caption : '\u00a0'}
        </p>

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
