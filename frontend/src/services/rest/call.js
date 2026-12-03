import { openSocket } from '../http/socket';
import { tokenStore } from '../http/tokenStore';
import { pulseSpeech } from '../../features/avatar/avatarStore';
import { createBargeInDetector, createEndOfTurnDetector, createTurnBuffer, estimateSpeechMs, isLikelyEcho } from '../../features/call/turnTaking';
import { pickDeviceVoice } from '../../features/call/voiceChoice';

const AUDIO_CHUNK_MS = 250;
const LEVEL_MS = 50;
const SPEECH_RATE = 1; // speechSynthesis rate for call replies (the typewriter estimate uses it too)
const VOICES_WAIT_MS = 1200; // voices load asynchronously in Chrome; wait this long at most

const Recognition = typeof window !== 'undefined' ? window.SpeechRecognition || window.webkitSpeechRecognition : null;
const synth = typeof window !== 'undefined' ? window.speechSynthesis : null;

/*
  Real voice call:
    1. POST /calls { voiceId, chatId }  -> { callId, socketUrl?, stt }
    2. open the WebSocket                -> state / caption / audio frames
    3. listen to the user:
       - server STT (`stt: true`): stream the mic as webm/opus chunks
       - otherwise recognise speech on the device (Web Speech API) and send
         each finished turn as { type: 'text' }

  Turn-taking (see features/call/turnTaking.js):
    - the mic is opened with echo cancellation, noise suppression and AGC
    - while B0SS speaks nothing the mic hears is sent, except a barge-in:
      the user's level staying clearly above B0SS's own echo (or a sentence
      that is not B0SS's own words). Then B0SS's voice stops at once, the
      server is told ({ type: 'barge_in' }) and B0SS listens.
    - transcripts that match what B0SS just said are dropped (never answers
      itself); the server checks the same thing again
    - the user's sentences are joined until a short pause, so B0SS lets
      them finish
    - the client tells the server when B0SS's spoken reply has finished
      playing ({ type: 'playback', state: 'end' }), so "listening" means
      B0SS really is quiet

  Extra events for the call screen (besides the server's own frames):
    { type: 'caption', role: 'user', text, final: false }  live caption
    { type: 'speech', state: 'start', text, durationMs, rate }
    { type: 'speech', state: 'progress', text, boundary: 'start'|'word'|'sentence', charIndex, charLength }
        'start' = the audio really began; 'word'/'sentence' = a speechSynthesis
        boundary event. The call screen's typewriter follows these
        (features/call/speechSync.js) so text appears as it is spoken.
    { type: 'speech', state: 'end', text, interrupted }
    { type: 'barge_in' }
*/
export function createCallApi(http, { voiceSocketUrl }) {
  return {
    async connect({ voiceId, chatId = null, language = 'en', onEvent }) {
      onEvent({ type: 'state', state: 'connecting' });
      const { callId, socketUrl, stt: serverStt } = await http.post('/calls', { voiceId, ...(chatId && { chatId }) });

      // The session token never goes in the URL (URLs end up in proxy and server
      // logs). It is the first frame instead, queued until the socket opens.
      const url = new URL(socketUrl || voiceSocketUrl);
      url.searchParams.set('callId', callId);

      const player = createAudioPlayer();
      const voice = createDeviceVoice(voiceId);
      let recorder = null;
      let micStream = null;
      let recognizer = null;
      let levelMeter = null;
      let endedByAgent = false;
      let ended = false;
      let muted = false;
      let speaking = null; // { text, startedAt, kind: 'audio' | 'device' }
      let awaitingAudio = null; // caption that a server audio frame will voice
      const spoken = []; // recent B0SS lines (echo check)
      const detector = createBargeInDetector();
      const endOfTurn = createEndOfTurnDetector();

      // The user's finished turn (sentences joined until a short pause)
      const turns = createTurnBuffer({
        onTurn: (text) => {
          if (isLikelyEcho(text, spoken, Date.now())) return;
          socket.send({ type: 'text', text });
        },
      });

      const socket = openSocket(url.toString(), {
        onMessage(message) {
          if (message.type === 'audio') {
            const text = awaitingAudio ?? '';
            awaitingAudio = null;
            startSpeaking(text, 'audio');
            player.enqueue(message.data, message.mimeType);
            // Server audio has no word events: the typewriter estimates from now
            onEvent({ type: 'speech', state: 'progress', text, boundary: 'start', charIndex: 0, charLength: 0 });
            player.whenIdle(estimateSpeechMs(text) * 3 + 5000).then(() => speaking?.kind === 'audio' && finishSpeaking(false));
          } else if (message.type === 'caption' && message.role === 'assistant' && message.final !== false) {
            onEvent(message);
            if (message.speak) {
              startSpeaking(message.text, 'device');
              const progress = (boundary, charIndex = 0, charLength = 0) => onEvent({ type: 'speech', state: 'progress', text: message.text, boundary, charIndex, charLength });
              voice.speak(message.text, message.lang ?? language, {
                onStart: () => progress('start'),
                onBoundary: ({ charIndex, charLength, name }) => progress(name === 'sentence' ? 'sentence' : 'word', charIndex, charLength),
                onEnd: () => speaking?.kind === 'device' && finishSpeaking(false),
              });
            } else awaitingAudio = message.text;
          } else if (message.type === 'end_call') {
            // B0SS hung up because the user asked it to ("call kaat de", "bye").
            // Same as the End button: stop the mic now, let the goodbye finish
            // playing (max a few seconds), then leave the call.
            endedByAgent = true;
            stopListening();
            Promise.all([player.whenIdle(5000), voice.whenIdle(8000)]).then(() => {
              player.stop();
              voice.stop();
              onEvent({ type: 'end_call', reason: message.reason });
            });
          } else onEvent(message);
        },
        onClose: () => {
          ended = true;
          stopListening();
          if (!endedByAgent) onEvent({ type: 'ended' });
        },
        onError: () => onEvent({ type: 'error', error: { code: 'network' } }),
      });
      socket.send({ type: 'auth', token: tokenStore.get(), caps: ['playback', 'eot'] });

      function startSpeaking(text, kind) {
        const now = Date.now();
        speaking = { text, startedAt: now, kind };
        spoken.push({ text, startedAt: now, endsAt: now + estimateSpeechMs(text) });
        if (spoken.length > 4) spoken.shift();
        turns.clear(); // nothing half-heard before B0SS spoke is a new turn
        detector.reset();
        onEvent({ type: 'speech', state: 'start', text, durationMs: estimateSpeechMs(text), rate: SPEECH_RATE });
      }

      function finishSpeaking(interrupted) {
        if (!speaking) return;
        const line = spoken.at(-1);
        if (line) line.endsAt = Date.now();
        const { text } = speaking;
        speaking = null;
        onEvent({ type: 'speech', state: 'end', text, interrupted });
        socket.send({ type: 'playback', state: 'end' });
      }

      /** The user talks over B0SS: silence it at once and listen. */
      function bargeIn() {
        if (!speaking) return;
        player.stop();
        voice.stop();
        socket.send({ type: 'barge_in' });
        finishSpeaking(true);
        onEvent({ type: 'barge_in' });
      }

      function onHeard(text, isFinal) {
        if (muted || ended) return;
        const clean = String(text ?? '').trim();
        if (!clean) return;
        if (isLikelyEcho(clean, spoken, Date.now())) return; // B0SS hearing itself
        if (speaking) {
          // Real words over B0SS that are not its own: a barge-in too
          if (clean.split(/\s+/).length >= 3) bargeIn();
          else return;
        }
        if (isFinal) {
          turns.add(clean);
          onEvent({ type: 'caption', role: 'user', text: turns.pending(), final: false });
        } else {
          turns.stillTalking();
          socket.send({ type: 'user_speaking' });
          const sofar = turns.pending();
          onEvent({ type: 'caption', role: 'user', text: sofar ? `${sofar} ${clean}` : clean, final: false });
        }
      }

      // Server STT: close this utterance as one complete recording (with its own
      // header), tell the server the turn ended, then start recording the next one.
      function endServerTurn() {
        if (!recorder || recorder.state !== 'recording') return;
        recorder.onstop = () => {
          recorder.onstop = null;
          socket.send({ type: 'eot' });
          if (!ended) recorder.start(AUDIO_CHUNK_MS);
        };
        recorder.stop();
      }

      function stopListening() {
        if (recorder) recorder.onstop = null;
        if (recorder && recorder.state !== 'inactive') recorder.stop();
        micStream?.getTracks().forEach((track) => track.stop());
        recognizer?.stop();
        levelMeter?.stop();
        turns.clear();
      }

      try {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        });
        levelMeter = createLevelMeter(micStream, (level) => {
          if (!muted && detector.update(level, Date.now(), { assistantSpeaking: Boolean(speaking) })) bargeIn();
          // Server STT: tell the server the user finished, so it transcribes the whole turn
          if (serverStt && !muted && !speaking && endOfTurn.update(level, Date.now())) endServerTurn();
        });
        if (serverStt) {
          recorder = new MediaRecorder(micStream, { mimeType: 'audio/webm;codecs=opus' });
          // The server drops audio while B0SS speaks; don't even send it
          recorder.ondataavailable = (event) => event.data.size && !speaking && !muted && socket.sendBinary(event.data);
          recorder.start(AUDIO_CHUNK_MS);
        } else if (Recognition) {
          recognizer = createRecognizer({ language, onHeard, isActive: () => !ended && !muted });
          recognizer.start();
        } else {
          onEvent({ type: 'error', error: { code: 'no_speech_input' } });
        }
      } catch {
        onEvent({ type: 'error', error: { code: 'mic_blocked' } });
      }

      return {
        setMuted(value) {
          muted = Boolean(value);
          if (recorder) {
            if (muted && recorder.state === 'recording') recorder.pause();
            if (!muted && recorder.state === 'paused') recorder.resume();
          }
          if (muted) {
            recognizer?.stop();
            turns.clear();
          } else recognizer?.start();
          socket.send({ type: 'mute', muted });
        },
        setSpeaker(on) {
          player.setMuted(!on);
          voice.setMuted(!on);
        },
        async end() {
          ended = true;
          socket.send({ type: 'end' });
          stopListening();
          player.stop();
          voice.stop();
          socket.close();
          await http.post(`/calls/${callId}/end`).catch(() => {});
        },
      };
    },
  };
}

/* ------------------------------------------------------------------------ */
/* Device speech recognition (continuous, restarts itself)                  */
/* ------------------------------------------------------------------------ */

const RECOGNITION_LANG = { en: 'en-IN', hi: 'hi-IN', hinglish: 'en-IN' };

function createRecognizer({ language, onHeard, isActive }) {
  let recognition = null;
  let running = false;
  let wanted = false;

  const make = () => {
    const r = new Recognition();
    r.lang = RECOGNITION_LANG[language] ?? 'en-IN';
    r.continuous = true;
    r.interimResults = true;
    r.onresult = (event) => {
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        onHeard(result[0]?.transcript ?? '', result.isFinal);
      }
    };
    r.onend = () => {
      running = false;
      // Browsers stop after a silence; keep listening for the whole call
      if (wanted && isActive()) setTimeout(() => wanted && isActive() && start(), 150);
    };
    r.onerror = (event) => {
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') wanted = false;
    };
    return r;
  };

  function start() {
    wanted = true;
    if (running) return;
    try {
      recognition = recognition ?? make();
      recognition.start();
      running = true;
    } catch {
      /* already started */
    }
  }

  return {
    start,
    stop() {
      wanted = false;
      try {
        recognition?.abort();
      } catch {
        /* not started */
      }
      running = false;
    },
  };
}

/* ------------------------------------------------------------------------ */
/* Mic level (RMS) for barge-in                                             */
/* ------------------------------------------------------------------------ */

function createLevelMeter(stream, onLevel) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return { stop() {} };
  const ctx = new Ctx();
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  source.connect(analyser); // analysis only, never to the speakers
  const data = new Float32Array(analyser.fftSize);
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i += 1) sum += data[i] * data[i];
    onLevel(Math.sqrt(sum / data.length));
  }, LEVEL_MS);
  return {
    stop() {
      clearInterval(timer);
      source.disconnect();
      ctx.close().catch(() => {});
    },
  };
}

/* ------------------------------------------------------------------------ */
/* Device voice (speechSynthesis) for replies without server audio          */
/* ------------------------------------------------------------------------ */

/**
 * The device's voice list, waiting briefly for it when it is still loading
 * (Chrome fills getVoices() only after a `voiceschanged` event).
 */
function loadVoices(timeoutMs = VOICES_WAIT_MS) {
  const now = synth?.getVoices() ?? [];
  if (!synth || now.length) return Promise.resolve(now);
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      synth.removeEventListener?.('voiceschanged', done);
      resolve(synth.getVoices());
    };
    const timer = setTimeout(done, timeoutMs);
    synth.addEventListener?.('voiceschanged', done);
  });
}

/*
  Speaks B0SS's replies with a device voice. Voice choice (user's pick, else
  "Microsoft Mark" and other male voices) is in features/call/voiceChoice.js.
  Callbacks: onStart (audio began), onBoundary({ charIndex, charLength, name })
  per word/sentence when the voice reports them, onEnd (finished, failed or
  stuck: a watchdog ends a line that never reports `end`).
*/
function createDeviceVoice(voiceId) {
  const preferredUri = String(voiceId ?? '').startsWith('device:') ? String(voiceId).slice(7) : null;
  let muted = false;
  let current = null;
  let fallbackTimer = null;
  let watchdog = null;
  const idleWaiters = [];
  const notifyIdle = () => {
    while (idleWaiters.length) idleWaiters.shift()();
  };

  return {
    speak(text, language, { onStart, onBoundary, onEnd } = {}) {
      if (!synth || !text) {
        // No device voice: the reply still shows; timing follows its length
        current = { text };
        const marker = current;
        onStart?.();
        fallbackTimer = setTimeout(() => {
          if (current !== marker) return;
          current = null;
          onEnd?.();
          notifyIdle();
        }, estimateSpeechMs(text));
        return;
      }
      synth.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.rate = SPEECH_RATE;
      utterance.volume = muted ? 0 : 1;
      utterance.onstart = () => onStart?.();
      utterance.onboundary = (event) => {
        onBoundary?.({ charIndex: event.charIndex ?? 0, charLength: event.charLength ?? 0, name: event.name ?? 'word' });
        pulseSpeech(0.9);
      };
      const done = () => {
        if (current !== utterance) return;
        clearTimeout(watchdog);
        current = null;
        onEnd?.();
        notifyIdle();
      };
      utterance.onend = done;
      utterance.onerror = done;
      current = utterance;
      // Voices may still be loading on the first reply of a session
      loadVoices().then((voices) => {
        if (current !== utterance) return; // stopped meanwhile
        const v = pickDeviceVoice(voices, language, preferredUri);
        if (v) {
          utterance.voice = v;
          utterance.lang = v.lang;
        }
        // Some browsers drop an utterance silently; never leave the call "speaking"
        watchdog = setTimeout(done, estimateSpeechMs(text) * 3 + 5000);
        synth.speak(utterance);
      });
    },
    whenIdle(timeoutMs = 8000) {
      if (!current) return Promise.resolve();
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
        setTimeout(resolve, timeoutMs);
      });
    },
    setMuted(value) {
      muted = value;
    },
    stop() {
      const was = current;
      current = null;
      clearTimeout(fallbackTimer);
      clearTimeout(watchdog);
      if (was) synth?.cancel();
      notifyIdle();
    },
  };
}

// Plays base64 audio chunks from the server one after another
function createAudioPlayer() {
  const queue = [];
  let current = null;
  let muted = false;

  const playNext = () => {
    if (current || queue.length === 0) return;
    current = new Audio(queue.shift());
    current.muted = muted;
    current.onended = () => {
      current = null;
      playNext();
      notifyIdle();
    };
    current.play().catch(() => {
      current = null;
      playNext();
      notifyIdle();
    });
  };

  const idleWaiters = [];
  const notifyIdle = () => {
    if (current || queue.length) return;
    while (idleWaiters.length) idleWaiters.shift()();
  };

  return {
    /** Resolves once everything queued has played (or after timeoutMs). */
    whenIdle(timeoutMs = 5000) {
      if (!current && !queue.length) return Promise.resolve();
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
        setTimeout(resolve, timeoutMs);
      });
    },
    enqueue(base64, mimeType = 'audio/mpeg') {
      queue.push(`data:${mimeType};base64,${base64}`);
      playNext();
    },
    setMuted(value) {
      muted = value;
      if (current) current.muted = value;
    },
    stop() {
      queue.length = 0;
      current?.pause();
      current = null;
      notifyIdle();
    },
  };
}
