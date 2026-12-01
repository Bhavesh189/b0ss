import { useCallback, useEffect, useState } from 'react';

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
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.onend = () => setSpeakingId((current) => (current === id ? null : current));
    setSpeakingId(id);
    synth.speak(utterance);
  }, []);

  useEffect(() => stop, [stop]);

  return { isSupported: Boolean(synth), speakingId, speak, stop };
}
