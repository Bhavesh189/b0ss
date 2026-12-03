import { useCallback, useEffect, useState } from 'react';
import { speakable } from '../features/voiceEngine/speakable';

const synth = typeof window !== 'undefined' ? window.speechSynthesis : null;

// Reads text aloud with the browser's built-in voices. One utterance at a time.
export function useSpeechSynthesis() {
  const [speakingId, setSpeakingId] = useState(null);

  const stop = useCallback(() => {
    synth?.cancel();
    setSpeakingId(null);
  }, []);

  const speak = useCallback((id, text) => {
    if (!synth) return;
    synth.cancel();
    // Speech only: "B0SS" is said "Boss", 0 is "zero"; links/code/markdown are not read out
    const utterance = new SpeechSynthesisUtterance(speakable(text, /[\u0900-\u097F]/.test(text) ? 'hi' : 'en') || text);
    utterance.onend = () => setSpeakingId((current) => (current === id ? null : current));
    setSpeakingId(id);
    synth.speak(utterance);
  }, []);

  useEffect(() => stop, [stop]);

  return { isSupported: Boolean(synth), speakingId, speak, stop };
}
