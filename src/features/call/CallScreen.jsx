import { useNavigate } from 'react-router-dom';
import BossOrb from '../../components/BossOrb';
import Icon from '../../components/Icon';
import { useSettings } from '../../context/SettingsContext';
import { getVoices } from '../../services/api';
import { useCallSession } from './useCallSession';
import Waveform from './Waveform';
import './CallScreen.css';

const statusLabels = {
  connecting: 'Connecting…',
  speaking: 'Speaking',
  listening: 'Listening',
  ended: 'Call ended',
};

function formatDuration(totalSeconds) {
  const minutes = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
  const seconds = String(totalSeconds % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
}

export default function CallScreen() {
  const navigate = useNavigate();
  const { settings } = useSettings();
  const call = useCallSession();

  const voice = getVoices().find((item) => item.id === settings.voiceId);
  const orbState = call.phase === 'speaking' ? 'speaking' : call.phase === 'listening' ? 'listening' : 'idle';
  const isListening = call.phase === 'listening' && !call.isMuted;

  // Go back to wherever the call was opened from, or to the chat if opened directly
  const leave = () => (window.history.state?.idx > 0 ? navigate(-1) : navigate('/'));

  const hangUp = async () => {
    await call.endCall();
    leave();
  };

  return (
    <div className="call-screen">
      <header className="call-screen__header">
        <button className="call-screen__minimize" onClick={leave} aria-label="Back to chat">
          <Icon name="close" />
        </button>
        <div className="call-screen__meta">
          <span className="call-screen__name">{settings.assistantName}</span>
          <span className="call-screen__timer">
            {call.phase === 'connecting' ? statusLabels.connecting : formatDuration(call.seconds)}
          </span>
        </div>
        <span className="call-screen__voice">{voice?.label ?? 'Default'} voice</span>
      </header>

      <div className="call-screen__stage">
        <BossOrb size={220} state={orbState} />
        <p className="call-screen__status">{call.isMuted ? 'Muted' : statusLabels[call.phase]}</p>
        <Waveform isActive={isListening} />
        <p className="call-screen__caption" aria-live="polite">
          {call.phase === 'speaking' ? call.caption : '\u00a0'}
        </p>
      </div>

      <footer className="call-screen__controls">
        <CallControl
          icon={call.isMuted ? 'micOff' : 'mic'}
          label={call.isMuted ? 'Unmute' : 'Mute'}
          isActive={call.isMuted}
          onClick={call.toggleMute}
        />
        <button className="call-screen__end" onClick={hangUp} aria-label="End call">
          <Icon name="phone" size={26} strokeWidth={2} />
        </button>
        <CallControl
          icon="speaker"
          label={call.isSpeakerOn ? 'Speaker on' : 'Speaker off'}
          isActive={!call.isSpeakerOn}
          onClick={call.toggleSpeaker}
        />
      </footer>
    </div>
  );
}

function CallControl({ icon, label, isActive, onClick }) {
  return (
    <button
      className={`call-screen__control ${isActive ? 'call-screen__control--active' : ''}`}
      onClick={onClick}
      aria-pressed={isActive}
    >
      <span className="call-screen__control-icon">
        <Icon name={icon} size={22} />
      </span>
      <span className="call-screen__control-label">{label}</span>
    </button>
  );
}
