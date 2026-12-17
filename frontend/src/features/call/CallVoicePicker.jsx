/*
  CallVoicePicker
  ---------------------------------------------------------------------------
  The voice chip in the call screen's top bar, as a picker (Bhavesh,
  2026-12-03): tap it to see every voice (on-device Kokoro first once it is
  ready, then server voices, then this device's own), play a short sample of
  any of them, and pick one. The pick is saved exactly like Settings → Voice &
  Avatar (settings.voiceId) and the running call speaks the next reply with
  it; the call is not reconnected.
    - Desktop: a popover under the chip.
    - Phone: a bottom sheet.
  While a sample plays the call's mic is held, so B0SS doesn't hear the
  sample as you talking.
*/
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Icon from '../../components/Icon';
import { useSettings } from '../../context/SettingsContext';
import { useToast } from '../../context/ToastContext';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { useVoicePlayer } from '../../hooks/useVoices';
import { t } from '../../i18n';
import { errorMessage } from '../../utils/errors';
import * as engine from '../voiceEngine/voiceEngine';
import { describeLocale } from '../settings/voiceFilters';
import { callVoiceOptions, currentOption, shortVoiceName } from './callVoices';
import './CallVoicePicker.css';

const PHONE_QUERY = '(max-width: 640px)';

export default function CallVoicePicker({ items, liveVoice, language, onHoldListening }) {
  const { settings, updateSetting } = useSettings();
  const toast = useToast();
  const player = useVoicePlayer();
  const isPhone = useMediaQuery(PHONE_QUERY);
  const [isOpen, setIsOpen] = useState(false);
  const kokoroReady = useKokoroReady();
  const chipRef = useRef(null);
  const panelRef = useRef(null);

  const selectedId = settings.voiceId ?? null;
  const options = useMemo(() => callVoiceOptions(items, { kokoroReady, language, selectedId }), [items, kokoroReady, language, selectedId]);
  const shown = currentOption(options, selectedId, liveVoice);

  const close = useCallback(() => {
    player.stop();
    setIsOpen(false);
    chipRef.current?.focus({ preventScroll: true });
  }, [player]);

  // Hold the call's mic only while a sample is playing
  const isPreviewing = Boolean(player.playingId);
  useEffect(() => {
    onHoldListening?.(isPreviewing);
  }, [isPreviewing, onHoldListening]);
  useEffect(() => () => onHoldListening?.(false), [onHoldListening]);

  // Esc / outside click close it; focus starts on the current voice
  useEffect(() => {
    if (!isOpen) return undefined;
    const panel = panelRef.current;
    (panel?.querySelector('[aria-checked="true"]') ?? panel?.querySelector('button'))?.focus({ preventScroll: true });
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
    };
    const onDown = (event) => {
      if (panel?.contains(event.target) || chipRef.current?.contains(event.target)) return;
      close();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, [isOpen, close]);

  const choose = (voice) => {
    if (voice.id !== selectedId) updateSetting('voiceId', voice.id);
    close();
  };

  const preview = async (voice) => {
    if (player.playingId === voice.id) return player.stop();
    try {
      await player.play(voice, { language });
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  // Arrow keys move between voices
  const onListKey = (event) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const rows = [...panelRef.current.querySelectorAll('.call-voice__pick')];
    if (!rows.length) return;
    event.preventDefault();
    const index = rows.indexOf(document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : event.key === 'ArrowDown' ? index + 1 : index - 1;
    rows[(next + rows.length) % rows.length]?.focus({ preventScroll: true });
  };

  const list = (
    <div
      ref={panelRef}
      className={`call-voice__panel call-voice__panel--${isPhone ? 'sheet' : 'popover'}`}
      role="dialog"
      aria-modal={isPhone ? 'true' : undefined}
      aria-label={t('call.voicePicker.title')}
    >
      {isPhone && <span className="call-voice__grabber" aria-hidden="true" />}
      <p className="call-voice__title">{t('call.voicePicker.title')}</p>
      <p className="call-voice__hint">{t('call.voicePicker.hint')}</p>
      {options.length === 0 ? (
        <p className="call-voice__empty">{t('voice.noneTitle')}</p>
      ) : (
        <ul className="call-voice__list" role="radiogroup" aria-label={t('call.voicePicker.title')} onKeyDown={onListKey}>
          {options.map((voice) => {
            const isSelected = voice.id === shown?.id;
            const isPlaying = player.playingId === voice.id;
            return (
              <li key={voice.id} className={`call-voice__row ${isSelected ? 'call-voice__row--on' : ''}`}>
                <button type="button" role="radio" aria-checked={isSelected} className="call-voice__pick" onClick={() => choose(voice)}>
                  <span className="call-voice__name">{voice.name}</span>
                  <span className="call-voice__meta">
                    {[describeLocale(voice.locale), voice.gender && t(`voice.genders.${voice.gender}`), t(`voice.sources.${voice.source}`)].filter(Boolean).join(' · ')}
                  </span>
                  {isSelected && <Icon name="check" size={16} className="call-voice__check" />}
                </button>
                <button
                  type="button"
                  className="call-voice__play"
                  onClick={() => preview(voice)}
                  aria-label={t(isPlaying ? 'voice.stopPreview' : 'voice.preview', { name: voice.name })}
                >
                  <Icon name={isPlaying ? 'stop' : 'play'} size={14} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );

  return (
    <div className="call-voice">
      <button
        ref={chipRef}
        type="button"
        className="call-screen__voice call-voice__chip"
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-label={t('call.voicePicker.open', { voice: shown?.name ?? t('call.defaultVoice') })}
        onClick={() => (isOpen ? close() : setIsOpen(true))}
      >
        <span className="call-voice__chip-text">
          {/*
            Phones only get ~129px for this chip, so the full
            "B0SS (Andrew) voice" label truncated to "B0SS (ANDRE…".
            The person's name alone fits; the full label stays in
            aria-label and in the picker list.
          */}
          {isPhone ? shortVoiceName(shown?.name ?? t('call.defaultVoice')) : t('call.voice', { voice: shown?.name ?? t('call.defaultVoice') })}
        </span>
        <Icon name="chevronDown" size={13} />
      </button>
      {isOpen &&
        (isPhone
          ? createPortal(
              <div className="call-voice__sheet">
                <div className="call-voice__backdrop" aria-hidden="true" />
                {list}
              </div>,
              document.body,
            )
          : list)}
    </div>
  );
}

/** True once the browser's Kokoro voice can speak (it loads during the call). */
function useKokoroReady() {
  const [ready, setReady] = useState(() => engine.speakReady());
  useEffect(() => engine.subscribe(() => setReady(engine.speakReady())), []);
  return ready;
}
