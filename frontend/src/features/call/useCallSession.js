import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../services';
import { createLiveTypedTracker, createSpeechSync, appendLineText, fallbackShownChars } from './speechSync';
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
// Accepted flow (Bhavesh, 2026-12-18): the reply text must NOT appear before
// the voice — it reveals word by word WITH the audio. The old 800 ms hold
// typed the text out while TTS was still synthesizing (text first, voice
// later — exactly what he rejected). Now the line stays held (quiet dots)
// until speech actually starts; this timer is only a dead-voice backstop
// (Edge synthesis can legitimately take seconds; a truly silent caption is
// flagged `silent` by the server and types at once, see holdLine).
const HOLD_FOR_VOICE_MS = 20000;
/** One quick typewriter pass for a reply that was never spoken (2–3 s for a long one). */
const typingPassMs = (text) => Math.min(3000, Math.max(600, String(text).length * 12));
/**
 * After a line's voice ends, the rest of the same reply may still be coming
 * (the server speaks the first sentence, then the rest): the line stays on
 * screen this long before it leaves for the transcript, or it would vanish
 * and come back again. 12 s, not 1.5 s: Edge rest-audio latency is seconds,
 * so the old grace unmounted the live line, the saved copy appeared, and
 * caption 2 revived the line and re-typed it. While held the line shows
 * its full text statically; a new turn's caption ends the hold at once.
 */
const END_GRACE_MS = 12000;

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
  //   { text, lineId, startedAt, sync (speechSync.js, follows the voice), tick, done, ending, held, fallback }
  const [speech, setSpeech] = useState(null);
  // The speech state is a small state machine driven by async socket events;
  // a ref mirror keeps every handler looking at the latest line, so a
  // caption that extends the line never re-types it and a late voice never
  // restarts it.
  const speechRef = useRef(null);
  const updateSpeech = (next) => {
    if (next !== speechRef.current) {
      speechRef.current = next;
      setSpeech(next);
    }
  };
  // A call started from home: the hunt the server created on the first spoken turn
  const [createdChatId, setCreatedChatId] = useState(null);
  const [liveTurn, setLiveTurn] = useState(null);
  const liveTurnRef = useRef(null);
  // Call-wide order of live lines (user turns and B0SS's spoken lines share
  // one counter): the screen draws them oldest-first by seq, so a new
  // utterance never appears above B0SS's previous reply (liveTurn.js).
  const lineSeqRef = useRef(0);
  const nextSeq = () => { lineSeqRef.current += 1; return lineSeqRef.current; };
  // The replies B0SS already typed live on this call (first sentence, then
  // the full reply): a saved copy of one must never animate again
  // (typewriter-once; the tracker itself is pure — see speechSync.js).
  // Only the latest line is kept — a new turn records its own line before
  // its save arrives, so an earlier turn's words can never silence a later
  // reply.
  const typedTrackerRef = useRef(null);
  if (typedTrackerRef.current === null) typedTrackerRef.current = createLiveTypedTracker();
  /** True when this saved text is the reply already typed live on this call. */
  const wasLiveTyped = useCallback((text, lineId = null) => typedTrackerRef.current.wasTyped(text, lineId), []);
  // "listening…" that never got words, or a sent bubble never saved: let it go
  useEffect(() => {
    if (!liveTurn || liveTurn.status === 'speaking') return undefined;
    const timer = setTimeout(() => setLiveTurn((state) => expireLiveTurn(state, Date.now())), (liveTurn.status === 'listening' ? LISTENING_TIMEOUT_MS : SENT_TIMEOUT_MS) + 50);
    return () => clearTimeout(timer);
  }, [liveTurn]);
  const sessionRef = useRef(null);
  const holdTimer = useRef(null);
  const endTimer = useRef(null);
  useEffect(
    () => () => {
      clearTimeout(holdTimer.current);
      clearTimeout(endTimer.current);
    },
    [],
  );
  const voiceIdRef = useRef(voiceId);
  const isMutedRef = useRef(false);
  useEffect(() => {
    isMutedRef.current = isMuted;
  }, [isMuted]);

  useEffect(() => {
    let isActive = true;
    let session = null;

    // A held line whose voice never starts (speech failed): one typewriter pass, then final.
    // Captions of one spoken line (first sentence, then the rest) share a lineId:
    // they extend the same line — words already shown stay shown, nothing re-types.
    const holdLine = (text, lineId = null, { silent = false, incomplete = false, spokenText = null, turn = null } = {}) => {
      const now = performance.now();
      const current = speechRef.current;
      // A caption with no lineId (older server) continues the live line
      // instead of starting a fresh one at 0. Current servers give every
      // line — opening, idle check-in, bye — its own unique lineId.
      if (!lineId && current && !current.done) lineId = current.lineId;
      if (incomplete && current && lineId && current.lineId === lineId) {
        // Part spoken, rest never synthesized: freeze the typewriter
        // at the spoken words and mark the line incomplete — the
        // unspoken rest must not dump onto the screen as if spoken.
        const full = appendLineText(current.text, text);
        current.sync.extendText(full);
        if (spokenText) current.sync.revealUpTo(Math.min(full.length, spokenText.length), now);
        current.sync.onInterrupt();
        clearTimeout(holdTimer.current);
        updateSpeech({ ...current, text: full, incomplete: true, held: false, ending: true, tick: current.tick + 1 });
        return;
      }
      if (current && lineId && current.lineId === lineId) {
        const full = appendLineText(current.text, text);
        if (full === current.text) return; // duplicate caption: ignore, never re-type
        clearTimeout(endTimer.current); // more of this line is coming: it is not done
        if (current.sync.done) current.sync.revive(now);
        current.sync.extendText(full);
        typedTrackerRef.current.note(full, lineId);
        if (silent && current.held) {
          // Held for a voice that the server now says is not coming.
          clearTimeout(holdTimer.current);
          updateSpeech({ ...current, text: full, done: false, ending: false, held: false, fallback: { at: performance.now(), ms: typingPassMs(full) }, tick: current.tick + 1 });
          return;
        }
        updateSpeech({ ...current, text: full, done: false, ending: false, tick: current.tick + 1 });
        return;
      }
      if (current && current.text === text && !current.done) return;
      // A new turn's caption ends the previous line's hold at once.
      if (current && current.ending) clearTimeout(endTimer.current);
      typedTrackerRef.current.note(text, lineId);
      if (silent) {
        // The server confirmed no audio will play for this line (fixed
        // voice failed): caption-only, word-by-word pass at once instead
        // of holding dots for a voice that is never coming.
        clearTimeout(holdTimer.current);
        updateSpeech({ text, lineId, seq: turn != null ? (lineSeqRef.current = Math.max(lineSeqRef.current, turn * 2 + 1)) : nextSeq(), startedAt: now, wallAt: Date.now(), sync: createSpeechSync(text, { now }), tick: 0, done: false, held: false, fallback: { at: now, ms: typingPassMs(text) } });
        clearTimeout(endTimer.current);
        endTimer.current = setTimeout(() => {
          if (!isActive) return;
          const cur = speechRef.current;
          if (!cur || cur.lineId !== lineId || cur.done) return;
          cur.sync.onEnd();
          updateSpeech({ ...cur, done: true });
        }, typingPassMs(text));
        return;
      }
      updateSpeech({ text, lineId, seq: turn != null ? (lineSeqRef.current = Math.max(lineSeqRef.current, turn * 2 + 1)) : nextSeq(), startedAt: now, wallAt: Date.now(), sync: createSpeechSync(text, { now }), tick: 0, done: false, held: true });
      clearTimeout(holdTimer.current);
      holdTimer.current = setTimeout(() => {
        if (!isActive) return;
        const s = speechRef.current;
        if (!s || s.lineId !== lineId || !s.held || s.done) return;
        clearTimeout(holdTimer.current);
        holdTimer.current = setTimeout(() => {
          if (!isActive) return;
          const cur = speechRef.current;
          if (!cur || cur.lineId !== lineId || cur.done) return;
          cur.sync.onEnd();
          updateSpeech({ ...cur, done: true });
        }, typingPassMs(s.text));
        updateSpeech({ ...s, held: false, fallback: { at: performance.now(), ms: typingPassMs(s.text) }, tick: s.tick + 1 });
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
        if (event.role === 'assistant' && event.final !== false && event.text?.trim()) holdLine(event.text, event.lineId ?? null, { silent: Boolean(event.silent), incomplete: Boolean(event.incomplete), spokenText: event.spokenText ?? null, turn: event.turn ?? null });
        // The user's own words: one live bubble, faded while talking, solid once sent
        if (event.role === 'user') {
          // Order by turn start: the server's turn number when known
          // (final caption), else a local seq only for a fresh turn —
          // interim/final updates of the same turn keep their place
          // instead of jumping below B0SS's reply.
          let seq;
          if (event.turn != null) {
            seq = event.turn * 2;
            lineSeqRef.current = Math.max(lineSeqRef.current, seq + 1);
          } else if (liveTurnRef.current && liveTurnRef.current.status !== 'sent' && event.final === false) {
            seq = liveTurnRef.current.seq ?? nextSeq(); // same turn: keep its slot
          } else seq = nextSeq();
          setLiveTurn((state) => {
            const next = nextLiveTurn(state, event, Date.now(), seq);
            liveTurnRef.current = next;
            return next;
          });
        }
        if (event.final === false) setPartial({ role: event.role, text: event.text });
        else if (event.pending) setPartial(null); // instant caption, voice not confirmed yet: held line only, no transcript (a superseded reply must not appear)
        else if (!event.text?.trim()) setPartial(null); // the turn was silence: its live line goes
        else if (event.text?.trim()) {
          setPartial(null);
          setTranscript((lines) => {
            // One spoken line, one transcript line: a second caption for
            // the same lineId extends that line IN PLACE, wherever it
            // sits — if the user's next caption landed between the first
            // sentence and the rest, the rest must not become a new line
            // below the user's message (order + split reply).
            if (event.role === 'assistant' && event.lineId) {
              const at = lines.findIndex((l) => l.role === 'assistant' && l.lineId === event.lineId);
              if (at !== -1) {
                const merged = appendLineText(lines[at].text, event.text);
                if (merged === lines[at].text) return lines;
                return lines.map((l, i) => (i === at ? { ...l, text: merged } : l));
              }
            }
            return [...lines.slice(-199), { id: `${Date.now()}-${lines.length}`, role: event.role, text: event.text, lineId: event.lineId ?? null, createdAt: new Date().toISOString() }];
          });
        }
      }
      else if (event.type === 'speech') {
        const now = performance.now();
        if (event.state === 'start') {
          clearTimeout(holdTimer.current);
          clearTimeout(endTimer.current);
          const s = speechRef.current;
          // A voice start with no lineId continues the held line (same text
          // or an extension of it) instead of remounting a fresh line at 0.
          const startLineId = event.lineId ?? (s && !s.done && (event.text === s.text || String(event.text ?? '').startsWith(s.text) || s.text.startsWith(String(event.text ?? ''))) ? s.lineId : null);
          if (s && startLineId && s.lineId === startLineId) {
            // The held line (same turn) becomes the spoken line: same sync,
            // same words already shown — a late voice never re-types it.
            if (s.sync.done) s.sync.revive(now);
            if (s.fallback) {
              // The fallback pass already typed some words: keep them shown.
              const shownChars = fallbackShownChars(s.text, now - s.fallback.at, s.fallback.ms);
              s.sync.revealUpTo(shownChars, now);
            }
            s.sync.setProgressMs(event.progressMs ?? null);
            updateSpeech({ ...s, held: false, ending: false, done: false, fallback: undefined, tick: s.tick + 1 });
          } else {
            // A new line: fresh timing from now (keep startedAt only when the
            // held line is the same text and not done). The voice arrived
            // without a caption holding it: the line is still live-typed, so
            // its saved copy must never animate either.
            typedTrackerRef.current.note(event.text, startLineId);
            const startedAt = s && s.text === event.text && !s.done ? s.startedAt : now;
            updateSpeech({ text: event.text, lineId: startLineId, seq: nextSeq(), startedAt, wallAt: Date.now(), sync: createSpeechSync(event.text, { rate: event.rate ?? 1, now, progressMs: event.progressMs ?? null }), tick: (s?.tick ?? 0) + 1, done: false });
          }
        } else if (event.state === 'progress') {
          const s = speechRef.current;
          if (!s) return;
          if (event.lineId && s.lineId && event.lineId !== s.lineId) return;
          if (!event.lineId && s.text !== event.text) return;
          if (event.boundary === 'part') {
            s.sync.onPartStart?.(now);
          } else if (event.boundary === 'start') {
            // A fallback voice taking over mid-line resumes from the word it
            // starts at; a fresh start begins at the first word.
            if (event.charIndex > 0) s.sync.onResume(now, event.charIndex);
            else s.sync.onStart(now);
          } else s.sync.onBoundary({ charIndex: event.charIndex, charLength: event.charLength, name: event.boundary }, now);
          updateSpeech({ ...s, tick: s.tick + 1 });
        } else if (event.state === 'end') {
          const s = speechRef.current;
          if (!s) return;
          if (event.lineId && s.lineId && event.lineId !== s.lineId) return;
          if (!event.lineId && s.text !== event.text) return;
          // Finished: the whole line shows. Cut off (barge-in): freeze at
          // the words actually spoken — the unspoken rest never dumps
          // onto the screen (accepted flow, 2026-12-18).
          if (event.interrupted) s.sync.onInterrupt();
          else s.sync.onEnd();
          // The rest of this line may still be coming (the server speaks the
          // first sentence, then the rest): give it a moment before the line
          // leaves the screen, or it would vanish and come back again.
          clearTimeout(endTimer.current);
          updateSpeech({ ...s, ending: true, tick: s.tick + 1 });
          endTimer.current = setTimeout(() => {
            if (!isActive) return;
            const cur = speechRef.current;
            if (!cur || cur.lineId !== s.lineId || !cur.ending) return;
            updateSpeech({ ...cur, done: true, ending: false });
          }, END_GRACE_MS);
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
        // A blocked mic still lets you hear the assistant; anything else ends the call.
        // recorder_unsupported is handled inside the call service (it falls
        // back to device recognition) and must never fail/retry-loop the call.
        if (code !== 'mic_blocked' && code !== 'no_speech_input' && code !== 'recorder_unsupported') setPhase('failed');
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

  // Avatar/phase say "speaking" only when audio is actually audible:
  // a held line (voice synthesizing) or silent fallback is thinking.
  const audible = Boolean(speech && !speech.held && !speech.fallback && !speech.done);
  const shownPhase = phase === 'speaking' && !audible ? 'thinking' : phase;
  return { phase: shownPhase, audible, activity, caption, transcript, partial, speech, errorCode, errorDetails, seconds, endedByAgent, isMuted, isHeld, isSpeakerOn, toggleMute, toggleSpeaker, endCall, cards, dropCard, createdChatId, holdListening, liveTurn, outputId, setOutput, wasLiveTyped };
}
