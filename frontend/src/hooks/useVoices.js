import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { pickDeviceVoice } from '../features/call/voiceChoice';
import { pulseSpeech, setAudioSource, setAvatarActivity } from '../features/avatar/avatarStore';
import { api } from '../services';
import * as engine from '../features/voiceEngine/voiceEngine';
import { pronounce } from '../features/voiceEngine/speakable';

const DEVICE_PREFIX = 'device:';
const PREVIEW_TEXT = Object.assign(Object.create(null), {
  en: "Hi, I'm B0SS. Point me at an in-scope target and I'll get to work.",
  hi: 'नमस्ते, मैं B0SS हूँ। एक in-scope target दीजिए, मैं काम शुरू करता हूँ।',
  hinglish: 'Hi, main B0SS hoon. Ek in-scope target do, main kaam shuru karta hoon.',
});

/** The short sample spoken by "Play sample", in the user's reply language. */
export const sampleText = (language) => PREVIEW_TEXT[language] ?? PREVIEW_TEXT.en;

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

/**
 * The voice a call would speak with right now, from the merged list above:
 * the user's pick when it is set (and, for device voices, can say the
 * language), otherwise B0SS's default device voice ("Microsoft Mark" and
 * the other male voices; see features/call/voiceChoice.js). Same rule as
 * the call itself, so "Play sample" sounds exactly like a call.
 * @returns {{ voice: object|null, isChosen: boolean }}
 */
export function useCallVoice(items, voiceId, language = 'en') {
  return useMemo(() => {
    const chosen = items.find((voice) => voice.id === voiceId);
    if (chosen && !chosen.isDevice) return { voice: chosen, isChosen: true };
    const device = items.filter((voice) => voice.isDevice);
    const preferredUri = String(voiceId ?? '').startsWith(DEVICE_PREFIX) ? String(voiceId).slice(DEVICE_PREFIX.length) : null;
    const native = pickDeviceVoice(device.map((voice) => voice.native), language, preferredUri);
    const voice = device.find((item) => item.native === native) ?? null;
    return { voice, isChosen: Boolean(voice && voice.id === voiceId) };
  }, [items, voiceId, language]);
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
  const ctxRef = useRef(null); // on-device Kokoro samples play through Web Audio
  const srcRef = useRef(null);
  const tokenRef = useRef(0);

  const stop = useCallback(() => {
    tokenRef.current += 1; // a sample still being made is dropped
    try {
      srcRef.current?.stop();
    } catch {
      /* already ended */
    }
    srcRef.current = null;
    audioRef.current?.pause();
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = null;
    window.speechSynthesis?.cancel();
    setAudioSource(null);
    setAvatarActivity({ state: 'idle' });
    setPlayingId(null);
  }, []);

  useEffect(
    () => () => {
      stop();
      ctxRef.current?.close?.();
    },
    [stop],
  );

  const play = useCallback(
    async (voice, { text, language = 'en' } = {}) => {
      stop();
      if (!voice) return;
      // What the voice says ("B0SS" -> "Boss", 0 -> "zero"); the server applies the same rules
      const sample = pronounce(text || PREVIEW_TEXT[voice.language] || PREVIEW_TEXT[language] || PREVIEW_TEXT.en, language);
      setPlayingId(voice.id);
      setAvatarActivity({ state: 'speaking' });

      if (voice.onDevice) {
        // Kokoro running in this browser (call screen picker)
        const token = tokenRef.current;
        try {
          const out = await engine.synthesizeOnDevice(sample, { voice: voice.kokoroName });
          if (token !== tokenRef.current) return;
          const ctx = ctxRef.current ?? new (window.AudioContext || window.webkitAudioContext)();
          ctxRef.current = ctx;
          const buffer = ctx.createBuffer(1, out.audio.length, out.sampleRate);
          buffer.copyToChannel(out.audio, 0);
          const src = ctx.createBufferSource();
          src.buffer = buffer;
          src.connect(ctx.destination);
          src.onended = () => srcRef.current === src && stop();
          srcRef.current = src;
          pulseSpeech(1);
          src.start();
        } catch (error) {
          if (token === tokenRef.current) stop();
          throw error;
        }
        return;
      }

      if (voice.isDevice) {
        const utterance = new SpeechSynthesisUtterance(sample);
        utterance.voice = voice.native;
        utterance.lang = voice.native?.lang ?? utterance.lang;
        utterance.rate = 1; // same pace as calls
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
