import Button from '../../components/Button';
import Icon from '../../components/Icon';
import { useToast } from '../../context/ToastContext';
import { sampleText, useCallVoice, useVoicePlayer, useVoices } from '../../hooks/useVoices';
import { t } from '../../i18n';
import { errorMessage } from '../../utils/errors';

/*
  "Play sample": speaks a short line with exactly the voice a call would use
  now (the user's pick, else B0SS's default, e.g. "Microsoft Mark - English
  (United States)"), and names that voice so it's clear what you'll hear.
*/
export default function VoiceSample({ voiceId, language = 'en' }) {
  const toast = useToast();
  const voices = useVoices();
  const player = useVoicePlayer();
  const { voice, isChosen } = useCallVoice(voices.items, voiceId, language);
  const isPlaying = Boolean(voice && player.playingId === voice.id);

  const toggle = async () => {
    if (isPlaying) return player.stop();
    try {
      await player.play(voice, { text: sampleText(language), language });
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  return (
    <div className="voice-sample">
      <div className="voice-sample__text">
        <span className="voice-sample__label">{t(isChosen ? 'voice.sampleChosen' : 'voice.sampleDefault')}</span>
        <span className="voice-sample__name">{voice ? voice.name : voices.isLoading ? t('voice.sampleLoading') : t('voice.sampleNone')}</span>
      </div>
      <Button variant="secondary" size="sm" icon={<Icon name={isPlaying ? 'stop' : 'play'} size={15} />} onClick={toggle} disabled={!voice}>
        {isPlaying ? t('voice.sampleStop') : t('voice.sample')}
      </Button>
    </div>
  );
}
