import { useEffect, useRef, useState } from 'react';
import { endVoiceCall, startVoiceCall } from '../../services/api';

/*
  Call state for the voice screen. In demo mode it fakes the
  "assistant speaking / user speaking" turns with a timer.
  Once a real voice API is connected, drive `phase` from its events instead.
*/

const demoCaptions = [
  'Hi Bhavesh! Bolo, kya help chahiye?',
  'Theek hai, main sun raha hoon…',
  'Samajh gaya. Main abhi ye kar deta hoon.',
];

export function useCallSession() {
  const [phase, setPhase] = useState('connecting'); // connecting | listening | speaking | ended
  const [isMuted, setIsMuted] = useState(false);
  const [isSpeakerOn, setIsSpeakerOn] = useState(true);
  const [seconds, setSeconds] = useState(0);
  const [caption, setCaption] = useState('');
  const turnRef = useRef(0);

  useEffect(() => {
    let isActive = true;
    startVoiceCall().then(() => isActive && setPhase('speaking'));
    return () => {
      isActive = false;
    };
  }, []);

  // Call timer
  useEffect(() => {
    if (phase === 'connecting' || phase === 'ended') return;
    const timer = setInterval(() => setSeconds((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [phase]);

  // Demo turn-taking between assistant and user
  useEffect(() => {
    if (phase === 'speaking') {
      setCaption(demoCaptions[turnRef.current % demoCaptions.length]);
      turnRef.current += 1;
      const timer = setTimeout(() => setPhase('listening'), 3200);
      return () => clearTimeout(timer);
    }
    if (phase === 'listening') {
      const timer = setTimeout(() => setPhase('speaking'), 4000);
      return () => clearTimeout(timer);
    }
  }, [phase]);

  const endCall = async () => {
    setPhase('ended');
    await endVoiceCall();
  };

  return {
    phase,
    caption,
    seconds,
    isMuted,
    isSpeakerOn,
    toggleMute: () => setIsMuted((value) => !value),
    toggleSpeaker: () => setIsSpeakerOn((value) => !value),
    endCall,
  };
}
