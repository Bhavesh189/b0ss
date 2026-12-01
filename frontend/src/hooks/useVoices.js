import { useCallback, useEffect, useRef, useState } from 'react';
import { pulseSpeech, setAudioSource, setAvatarActivity } from '../features/avatar/avatarStore';
import { api } from '../services';

const DEVICE_PREFIX = 'device:';
const PREVIEW_TEXT = {
  en: "Hi, I'm B0SS. Point me at an in-scope target and I'll get to work.",
  hi: 'नमस्ते, मैं B0SS हूँ। एक in-scope target दीजिए, मैं काम शुरू करता हूँ।',
  hinglish: 'Hi, main B0SS hoon. Ek in-scope target do, main kaam shuru karta hoon.',
};

const languageOf = (lang = '') => (lang.toLowerCase().startsWith('hi') ? 'hi' : lang.toLowerCase().startsWith('en') ? 'en' : lang.split('-')[0]);

const HINGLISH_LOCALES = ['en-IN', 'hi-IN'];

// Every speechSynthesis voice on this device, shaped like an API voice
function readDeviceVoices() {
  if (typeof window === 'undefined' || !window.speechSynthesis) return [];
  return window.speechSynthesis.getVoices().map((voice) => ({
    id: `${DEVICE_PREFIX}${voice.voiceURI}`,
    name: voice.name,
    provider: 'device',
    source: 'device',
    gender: null, // the Web Speech API doesn't say
    language: languageOf(voice.lang),
    locale: voice.lang || null,
    accent: null,
    tags: voice.localService ? ['offline'] : ['online'],
    hinglishCapable: HINGLISH_LOCALES.includes(voice.lang),
    previewUrl: null,
    isDevice: true,
    native: voice,
  }));
}

/*
  All free voices for the picker and the call screen, merged:
  - open-source voices from the backend (Kokoro, Piper) via GET /voices
  - every voice the browser offers through the Web Speech API ("Device voices")
  Nothing is invented: if neither source has voices, the list is empty.
*/
export function useVoices() {
  const [server, setServer] = useState({ items: [], isLoading: true });
  const [device, setDevice] = useState(readDeviceVoices);

  useEffect(() => {
    let isActive = true;
    api.voices
      .list()
      .then((result) => isActive && setServer({ items: result?.ttsAvailable ? (result.items ?? []).map((voice) => ({ ...voice, source: voice.source ?? 'open-source' })) : [], isLoading: false }))
      .catch(() => isActive && setServer({ items: [], isLoading: false }));

    // Device voices often arrive asynchronously
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : null;
    const onChange = () => setDevice(readDeviceVoices());
    synth?.addEventListener?.('voiceschanged', onChange);
    onChange();
    return () => {
      isActive = false;
      synth?.removeEventListener?.('voiceschanged', onChange);
    };
  }, []);

  return { items: [...server.items, ...device], isLoading: server.isLoading };
}

/*
  Plays a short sample (or any text) in a voice and drives the avatar:
  server voices stream from POST /tts into an <audio> element whose output
  feeds the avatar's lip-sync; device voices use speechSynthesis (no audio
  stream to analyse, so the avatar uses its synthetic speech rhythm).
*/
export function useVoicePlayer() {
  const [playingId, setPlayingId] = useState(null);
  const audioRef = useRef(null);
  const urlRef = useRef(null);

  const stop = useCallback(() => {
    audioRef.current?.pause();
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = null;
    window.speechSynthesis?.cancel();
    setAudioSource(null);
    setAvatarActivity({ state: 'idle' });
    setPlayingId(null);
  }, []);

  useEffect(() => stop, [stop]);

  const play = useCallback(
    async (voice, { text, language = 'en' } = {}) => {
      stop();
      if (!voice) return;
      const sample = text || PREVIEW_TEXT[voice.language] || PREVIEW_TEXT[language] || PREVIEW_TEXT.en;
      setPlayingId(voice.id);
      setAvatarActivity({ state: 'speaking' });

      if (voice.isDevice) {
        const utterance = new SpeechSynthesisUtterance(sample);
        utterance.voice = voice.native;
        // No audio stream to analyse: word boundaries drive the avatar's mouth instead
        utterance.onboundary = () => pulseSpeech(1);
        utterance.onend = stop;
        utterance.onerror = stop;
        window.speechSynthesis.speak(utterance);
        return;
      }

      try {
        const blob = voice.previewUrl && !text ? null : await api.voices.speak({ voiceId: voice.id, text: sample });
        const src = blob ? URL.createObjectURL(blob) : voice.previewUrl;
        if (blob) urlRef.current = src;
        const audio = audioRef.current ?? new Audio();
        audio.crossOrigin = 'anonymous';
        audioRef.current = audio;
        audio.src = src;
        audio.onended = stop;
        audio.onerror = stop;
        setAudioSource(audio);
        await audio.play();
      } catch (error) {
        stop();
        throw error;
      }
    },
    [stop],
  );

  return { play, stop, playingId };
}
