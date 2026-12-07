import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../services';
import { createSpeechSync } from './speechSync';
import { loadOutputId, loadSpeakerOn, saveOutputId, saveSpeakerOn } from './callDevice';
import { expireLiveTurn, LISTENING_TIMEOUT_MS, nextLiveTurn, SENT_TIMEOUT_MS } from './liveTurn';

/*
  State for the voice screen, driven by events from api.call.connect():
    { type: 'state', state: 'connecting' | 'listening' | 'thinking' | 'speaking' }
    { type: 'status', state, label }   optional finer activity for the avatar
    { type: 'caption', role, text, final }
    { type: 'card', card: { kind: 'connect' | 'vault', approvalId, ... } }
    { type: 'error', error: { code } }
    { type: 'ended' }
    { type: 'end_call' }               B0SS hung up because the user asked it to
    { type: 'mute', muted }            B0SS muted the user's mic on request ("mute me")
  phase: connecting | listening | thinking | speaking | ended | failed
*/
// How long a reply waits for its voice before it types out on its own
const HOLD_FOR_VOICE_MS = 6000;
/** One quick typewriter pass for a reply that was never spoken (2–3 s for a long one). */
const typingPassMs = (text) => Math.min(3000, Math.max(600, String(text).length * 12));

export function useCallSession({ voiceId, chatId = null, language = 'en', ringId = null }) {
  const [phase, setPhase] = useState('connecting');
  const [caption, setCaption] = useState('');
  // The conversation so far, shown beside the avatar on wide screens.
  // Final captions become lines; a partial one is the live line at the end.
  const [transcript, setTranscript] = useState([]);
  const [partial, setPartial] = useState(null); // { role, text }
  const [errorCode, setErrorCode] = useState(null);
  const [errorDetails, setErrorDetails] = useState(null); // e.g. the localized recharge text
  const [activity, setActivity] = useState(null); // { state, label } from `status` frames
  const [cards, setCards] = useState([]); // Connect / Secure Vault cards B0SS put on screen
  const [isMuted, setIsMuted] = useState(false);
  const [isHeld, setIsHeld] = useState(false); // the server put this call on hold
  const [isSpeakerOn, setIsSpeakerOn] = useState(loadSpeakerOn); // remembered on this device
  const speakerRef = useRef(isSpeakerOn);
  const [outputId, setOutputIdState] = useState(loadOutputId);
  const outputRef = useRef(outputId);
  const [seconds, setSeconds] = useState(0);
  const [endedByAgent, setEndedByAgent] = useState(false);
  // B0SS's line being spoken now, for the typewriter:
  //   { text, startedAt, sync (speechSync.js, follows the voice), tick, done }
  const [speech, setSpeech] = useState(null);
  // A call started from home: the hunt the server created on the first spoken turn
  const [createdChatId, setCreatedChatId] = useState(null);
  const [liveTurn, setLiveTurn] = useState(null);
  // "listening…" that never got words, or a sent bubble never saved: let it go
  useEffect(() => {
    if (!liveTurn || liveTurn.status === 'speaking') return undefined;
    const timer = setTimeout(() => setLiveTurn((state) => expireLiveTurn(state, Date.now())), (liveTurn.status === 'listening' ? LISTENING_TIMEOUT_MS : SENT_TIMEOUT_MS) + 50);
    return () => clearTimeout(timer);
  }, [liveTurn]);
  const sessionRef = useRef(null);
  const holdTimer = useRef(null);
  useEffect(() => () => clearTimeout(holdTimer.current), []);
  const voiceIdRef = useRef(voiceId);
  const isMutedRef = useRef(false);
  useEffect(() => {
    isMutedRef.current = isMuted;
  }, [isMuted]);

  useEffect(() => {
    let isActive = true;
    let session = null;

    // A held line whose voice never starts (speech failed): one typewriter pass, then final
    const holdLine = (text) => {
      const now = performance.now();
      setSpeech((s) => (s && s.text === text && !s.done ? s : { text, startedAt: now, sync: createSpeechSync(text, { now }), tick: 0, done: false, held: true }));
      clearTimeout(holdTimer.current);
      holdTimer.current = setTimeout(() => {
        if (!isActive) return;
        setSpeech((s) => {
          if (!s || s.text !== text || !s.held || s.done) return s;
          clearTimeout(holdTimer.current);
          holdTimer.current = setTimeout(() => {
            if (!isActive) return;
            setSpeech((cur) => {
              if (!cur || cur.text !== text || cur.done) return cur;
              cur.sync.onEnd();
              return { ...cur, done: true };
            });
          }, typingPassMs(text));
          return { ...s, held: false, fallback: { at: performance.now(), ms: typingPassMs(text) }, tick: s.tick + 1 };
        });
      }, HOLD_FOR_VOICE_MS);
    };

    const onEvent = (event) => {
      if (!isActive) return;
      if (event.type === 'state') {
        setPhase(event.state);
        setActivity(null); // a coarse phase change resets any finer status
      } else if (event.type === 'status') setActivity({ state: event.state, label: event.label });
      else if (event.type === 'caption') {
        if (event.role === 'assistant') setCaption(event.text);
        // B0SS's reply: its line is held (nothing shown yet) from the moment the
        // text arrives until the voice starts, so the full reply never flashes
        // up and then re-types. Words then appear only with the voice, once.
        if (event.role === 'assistant' && event.final !== false && event.text?.trim()) holdLine(event.text);
        // The user's own words: one live bubble, faded while talking, solid once sent
        if (event.role === 'user') setLiveTurn((state) => nextLiveTurn(state, event, Date.now()));
        if (event.final === false) setPartial({ role: event.role, text: event.text });
        else if (!event.text?.trim()) setPartial(null); // the turn was silence: its live line goes
        else if (event.text?.trim()) {
          setPartial(null);
          setTranscript((lines) => [...lines.slice(-199), { id: `${Date.now()}-${lines.length}`, role: event.role, text: event.text, createdAt: new Date().toISOString() }]);
        }
      }
      else if (event.type === 'speech') {
        const now = performance.now();
        if (event.state === 'start') {
          clearTimeout(holdTimer.current);
          // The held line (same text) becomes the spoken line: same row, fresh timing from now
          setSpeech((s) => ({ text: event.text, startedAt: s && s.text === event.text && !s.done ? s.startedAt : now, sync: createSpeechSync(event.text, { rate: event.rate ?? 1, now }), tick: (s?.tick ?? 0) + 1, done: false }));
        } else if (event.state === 'progress') {
          setSpeech((s) => {
            if (!s || s.text !== event.text) return s;
            if (event.boundary === 'start') s.sync.onStart(now);
            else s.sync.onBoundary({ charIndex: event.charIndex, charLength: event.charLength, name: event.boundary }, now);
            return { ...s, tick: s.tick + 1 };
          });
        } else if (event.state === 'end') {
          setSpeech((s) => {
            if (!s || s.text !== event.text) return s;
            s.sync.onEnd(); // finished, failed or cut off: the whole line shows
            return { ...s, done: true, interrupted: Boolean(event.interrupted) };
          });
        }
      } else if (event.type === 'chat' && event.chatId) setCreatedChatId(event.chatId);
      else if (event.type === 'hold') setIsHeld(Boolean(event.held));
      else if (event.type === 'barge_in') setPhase('listening'); // the user talked over B0SS: it stops and listens
      else if (event.type === 'card' && event.card) setCards((current) => [...current.filter((c) => c.approvalId !== event.card.approvalId), event.card]);
      else if (event.type === 'ended') setPhase((current) => (current === 'failed' ? current : 'ended'));
      else if (event.type === 'end_call') {
        sessionRef.current = null; // already torn down by the call service
        setPhase('ended');
        setEndedByAgent(event.reason || 'user_asked');
      } else if (event.type === 'mute') {
        setIsMuted(Boolean(event.muted));
        sessionRef.current?.setMuted(Boolean(event.muted));
      }
      else if (event.type === 'error') {
        const code = event.error?.code ?? 'unknown';
        setErrorDetails(event.error?.details ?? null);
        setErrorCode(code);
        // A blocked mic still lets you hear the assistant; anything else ends the call
        if (code !== 'mic_blocked' && code !== 'no_speech_input') setPhase('failed');
      }
    };

    api.call
      .connect({ voiceId: voiceIdRef.current, chatId, language, ringId, onEvent })
      .then((connected) => {
        session = connected;
        // This device's remembered speaker / output choice applies from the first word
        if (!speakerRef.current) connected.setSpeaker(false);
        if (outputRef.current) connected.setOutput?.(outputRef.current);
        if (isActive) sessionRef.current = connected;
        else connected.end();
      })
      .catch((error) => {
        if (!isActive) return;
        setErrorDetails(error.details ?? null);
        setErrorCode(error.code ?? 'unknown');
        setPhase('failed');
      });

    return () => {
      isActive = false;
      session?.end();
      sessionRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one connection per call; language and voice are read once
  }, [chatId]);

  // Voice picked on the call screen: the SAME call carries on, the next
  // spoken reply uses the new voice (changing it never reconnects the call).
  useEffect(() => {
    if (voiceIdRef.current === voiceId) return;
    voiceIdRef.current = voiceId;
    sessionRef.current?.setVoice?.(voiceId);
  }, [voiceId]);

  /** Hold the mic while a voice sample plays, so B0SS doesn't hear it as you. */
  const holdListening = useCallback((hold) => {
    sessionRef.current?.setMuted(Boolean(hold) || isMutedRef.current);
  }, []);

  // Call timer, running only while connected
  const isLive = !['connecting', 'ended', 'failed'].includes(phase);
  useEffect(() => {
    if (!isLive) return undefined;
    const timer = setInterval(() => setSeconds((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [isLive]);

  const toggleMute = useCallback(() => {
    setIsMuted((muted) => {
      sessionRef.current?.setMuted(!muted);
      return !muted;
    });
  }, []);

  const toggleSpeaker = useCallback(() => {
    const next = !speakerRef.current;
    speakerRef.current = next;
    saveSpeakerOn(next);
    sessionRef.current?.setSpeaker(next);
    setIsSpeakerOn(next);
  }, []);

  /** Audio output (only offered where the browser can switch it). */
  const setOutput = useCallback((id) => {
    outputRef.current = id || null;
    saveOutputId(id || null);
    sessionRef.current?.setOutput?.(id || null);
    setOutputIdState(id || null);
  }, []);

  const endCall = useCallback(async () => {
    setPhase('ended');
    const session = sessionRef.current;
    sessionRef.current = null;
    await session?.end();
  }, []);

  const dropCard = useCallback((approvalId) => setCards((current) => current.filter((c) => c.approvalId !== approvalId)), []);

  return { phase, activity, caption, transcript, partial, speech, errorCode, errorDetails, seconds, endedByAgent, isMuted, isHeld, isSpeakerOn, toggleMute, toggleSpeaker, endCall, cards, dropCard, createdChatId, holdListening, liveTurn, outputId, setOutput };
}
