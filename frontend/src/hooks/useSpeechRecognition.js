import { useCallback, useEffect, useRef, useState } from 'react';

const Recognition = typeof window !== 'undefined' ? window.SpeechRecognition || window.webkitSpeechRecognition : null;

const langByReplyLanguage = Object.assign(Object.create(null), { en: 'en-IN', hi: 'hi-IN', hinglish: 'en-IN' });

/*
  Browser dictation (Web Speech API). onText receives the final transcript.
  isSupported is false in browsers without the API (e.g. Firefox).
*/
export function useSpeechRecognition({ onText, language = 'en' }) {
  const [isListening, setIsListening] = useState(false);
  const recognitionRef = useRef(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  const stop = useCallback(() => recognitionRef.current?.stop(), []);

  const start = useCallback(() => {
    if (!Recognition) return;
    const recognition = new Recognition();
    recognition.lang = langByReplyLanguage[language] ?? 'en-IN';
    recognition.interimResults = false;
    recognition.onresult = (event) => {
      const transcript = Array.from(event.results)
        .map((result) => result[0].transcript)
        .join(' ');
      onTextRef.current(transcript);
    };
    recognition.onend = () => setIsListening(false);
    recognition.onerror = () => setIsListening(false);
    recognitionRef.current = recognition;
    recognition.start();
    setIsListening(true);
  }, [language]);

  useEffect(() => stop, [stop]);

  return { isSupported: Boolean(Recognition), isListening, start, stop, toggle: isListening ? stop : start };
}
