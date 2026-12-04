import { openSocket } from '../http/socket';
import { tokenStore } from '../http/tokenStore';
import { pulseSpeech } from '../../features/avatar/avatarStore';
import { createBargeInDetector, createEndOfTurnDetector, createTurnBuffer, echoTrimSamples, estimateSpeechMs, isLikelyEcho, MIN_UTTERANCE_MS, readRecognitionResults, recognitionLang, scriptLanguage, stripEcho } from '../../features/call/turnTaking';
import { pickDeviceVoice } from '../../features/call/voiceChoice';
import { speakable, speechChunks } from '../../features/voiceEngine/speakable';
import { createLatencyGuard, preferHindiOverUrdu } from '../../features/voiceEngine/deviceGate';
import * as engine from '../../features/voiceEngine/voiceEngine';

const AUDIO_CHUNK_MS = 250;
const LEVEL_MS = 50;
const SPEECH_RATE = 0.97; // a touch slower than default sounds calmer and more human (typewriter uses it too)
const SPEECH_PITCH = 1; // natural pitch, never shifted
const SENTENCE_PAUSE_MS = 250; // short breath between sentences
const VOICES_WAIT_MS = 1200; // voices load asynchronously in Chrome; wait this long at most
// One-word interruptions over B0SS that are a deliberate "stop", not a backchannel
const STOP_WORDS = new Set(['stop', 'bas', 'ruk', 'ruko', 'chup', 'enough', 'quiet', 'wait']);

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
    async connect({ voiceId, chatId = null, language = 'en', ringId = null, onEvent }) {
      onEvent({ type: 'state', state: 'connecting' });
      const { callId, socketUrl, stt: serverStt } = await http.post('/calls', { voiceId, ...(chatId && { chatId }), ...(ringId && { ringId }) });

      // The session token never goes in the URL (URLs end up in proxy and server
      // logs). It is the first frame instead, queued until the socket opens.
      const url = new URL(socketUrl || voiceSocketUrl);
      url.searchParams.set('callId', callId);

      const player = createAudioPlayer();
      const voice = createDeviceVoice(voiceId);
      // On-device models (voiceEngine.js) are only for calls without server
      // Whisper: with it (Groq whisper-large-v3) the server writes every turn,
      // which is far more accurate, and nothing heavy loads on the device.
      if (!serverStt) engine.prepareForCall();
      const modelVoice = createModelVoice(kokoroName(voiceId));
      // A device voice the user picked always speaks; otherwise Kokoro (its pick, or the default) for English
      let userPickedVoice = String(voiceId ?? '').startsWith('device:');
      const sttGuard = createLatencyGuard({ slowMs: 2000 });
      const ttsGuard = createLatencyGuard({ slowMs: 2000 });
      let listenMode = null; // 'model' | 'server' | 'device'
      let vad = null;
      let heardLang = language; // the language the user speaks now (recogniser follows it)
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
      let lastSpokeEndedAt = -Infinity; // when B0SS last stopped talking (echo trim)
      let segmentStartAt = null; // VAD: when the current utterance started
      let serverListeningShown = false; // server STT: the "listening…" bubble is up
      let discardRecording = false; // server STT: dropping a recording that held B0SS's voice
      let modelStarting = false; // on-device VAD is starting (never two at once)
      let liveWords = null; // server STT: a display-only browser recogniser for the live bubble
      let liveText = { finals: '', interim: '' }; // what it heard in the current turn
      let pendingRecorderStop = null; // server STT: the one stop handler for the current recording (see below)
      let lastUserSpeakingAt = 0; // server STT: last {type:'user_speaking'} sent, throttled
      let serverSttOn = Boolean(serverStt); // false after the server said its Whisper is unavailable
      const detector = createBargeInDetector();
      const endOfTurn = createEndOfTurnDetector();

      // The user's finished turn (sentences joined until a short pause)
      const turns = createTurnBuffer({
        onTurn: (text) => {
          if (isLikelyEcho(text, spoken, Date.now())) return;
          socket.send({ type: 'text', text, uid: newUid() });
        },
      });

      const socket = openSocket(url.toString(), {
        onMessage(message) {
          if (message.type === 'audio') {
            // A reply can come in parts (first sentence first, then the rest):
            // only part 0 starts the line, only the last part ends it.
            const isFirst = !(message.part > 0);
            const isLast = message.last !== false;
            if (isFirst) {
              const text = awaitingAudio ?? '';
              awaitingAudio = null;
              startSpeaking(text, 'audio');
              // Server audio has no word events: the typewriter estimates from now
              onEvent({ type: 'speech', state: 'progress', text, boundary: 'start', charIndex: 0, charLength: 0 });
            }
            player.enqueue(message.data, message.mimeType);
            if (isLast) endAudioLineWhenPlayed();
          } else if (message.type === 'audio_end') {
            endAudioLineWhenPlayed();
          } else if (message.type === 'stt_fallback') {
            // The server's Whisper is down or out of free requests: listen on the device
            useDeviceListening();
          } else if (message.type === 'caption' && message.role === 'assistant' && message.final !== false) {
            onEvent(message);
            if (message.speak) {
              startSpeaking(message.text, 'device');
              const progress = (boundary, charIndex = 0, charLength = 0) => onEvent({ type: 'speech', state: 'progress', text: message.text, boundary, charIndex, charLength });
              const lang = message.lang ?? language;
              // The voice never reads links, code or markdown; the caption keeps them
              const say = message.say ?? speakable(message.text, lang);
              // Kokoro (on-device) speaks English replies unless the user picked a voice
              const useModel = lang === 'en' && !userPickedVoice && engine.speakReady() && !ttsGuard.tripped && !engine.lowMemory();
              (useModel ? modelVoice : voice).speak(say, lang, {
                onStart: () => progress('start'),
                onBoundary: ({ charIndex, charLength, name }) => progress(name === 'sentence' ? 'sentence' : 'word', charIndex, charLength),
                onEnd: () => speaking?.kind === 'device' && finishSpeaking(false),
              });
            } else awaitingAudio = message.text;
          } else if (message.type === 'end_call') {
            // B0SS hung up because the user asked it to ("call kaat de", "bye").
            // Same as the End button: stop the mic now, let the goodbye finish
            // playing (a few seconds at most), then leave the call. The server
            // closes the socket 250 ms after this frame, so waiting the full
            // voice timeouts (up to 8 s) used to strand the screen on a call
            // that was already over.
            endedByAgent = true;
            stopListening();
            Promise.race([
              Promise.all([player.whenIdle(5000), voice.whenIdle(8000), modelVoice.whenIdle(8000)]),
              new Promise((r) => setTimeout(r, 3000)),
            ])
              .catch(() => {})
              .then(() => {
                player.stop();
                voice.stop();
                modelVoice.stop();
                onEvent({ type: 'end_call', reason: message.reason });
              });
          } else if (message.type === 'lang') {
            // The server noticed which language the user speaks: listen in it
            setHeardLanguage(message.code);
          } else onEvent(message);
        },
        onClose: () => {
          ended = true;
          stopListening();
          engine.releaseAfterCall();
          if (!endedByAgent) onEvent({ type: 'ended' });
        },
        onError: () => onEvent({ type: 'error', error: { code: 'network' } }),
      });
      socket.send({ type: 'auth', token: tokenStore.get(), caps: ['playback', 'eot'] });

      function endAudioLineWhenPlayed() {
        const text = speaking?.text ?? '';
        player.whenIdle(estimateSpeechMs(text) * 3 + 5000).then(() => speaking?.kind === 'audio' && finishSpeaking(false));
      }

      /** A fresh id for one utterance, so the server can never save it twice. */
      const newUid = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);

      function startSpeaking(text, kind) {
        const now = Date.now();
        speaking = { text, startedAt: now, kind };
        spoken.push({ text, startedAt: now, endsAt: now + estimateSpeechMs(text) });
        if (spoken.length > 4) spoken.shift();
        turns.clear(); // nothing half-heard before B0SS spoke is a new turn
        liveText = { finals: '', interim: '' };
        detector.reset();
        onEvent({ type: 'speech', state: 'start', text, durationMs: estimateSpeechMs(text), rate: SPEECH_RATE });
      }

      function finishSpeaking(interrupted) {
        if (!speaking) return;
        const line = spoken.at(-1);
        if (line) line.endsAt = Date.now();
        const { text } = speaking;
        speaking = null;
        lastSpokeEndedAt = Date.now();
        onEvent({ type: 'speech', state: 'end', text, interrupted });
        socket.send({ type: 'playback', state: 'end' });
        // Second-turn fix: the next turn must start clean, not continue the
        // recording / phrase that holds B0SS's own voice (see turnTaking.js).
        // That holds after a barge-in too: the interrupted phrase holds
        // B0SS's voice as well, so the recogniser restarts either way.
        if (listenMode === 'device') recognizer?.restart();
        if (listenMode === 'server') restartServerRecording();
      }

      /** The user talks over B0SS: silence it at once and listen. */
      function bargeIn() {
        if (!speaking) return;
        player.stop();
        voice.stop();
        modelVoice.stop();
        socket.send({ type: 'barge_in' });
        finishSpeaking(true);
        onEvent({ type: 'barge_in' });
      }

      function onHeard(text, isFinal) {
        if (muted || ended) return;
        // B0SS's own last words at the front of the phrase are cut off, the rest is the user
        const clean = stripEcho(String(text ?? '').trim(), spoken, Date.now());
        if (!clean) return;
        if (isLikelyEcho(clean, spoken, Date.now())) return; // B0SS hearing itself
        if (speaking) {
          // Real words over B0SS that are not its own: a barge-in too. A
          // one-word "stop" / "bas" / "ruk" is a deliberate interruption,
          // not a backchannel — it barges in as well.
          const words = clean.split(/\s+/);
          if (words.length >= 3 || STOP_WORDS.has(words[0].toLowerCase().replace(/[^a-z]/g, ''))) bargeIn();
          else return;
        }
        if (isFinal) {
          turns.add(clean);
          const script = scriptLanguage(clean);
          if (script && script !== 'hi' && script !== heardLang) setHeardLanguage(script);
        } else {
          turns.stillTalking(clean);
          socket.send({ type: 'user_speaking' });
        }
        // Live caption: exactly what was heard so far, in the script it was spoken
        onEvent({ type: 'caption', role: 'user', text: turns.pending(), final: false });
      }

      /** Listen in another language from now on (Hindi + Hinglish share hi-IN). */
      function setHeardLanguage(code) {
        if (!code || code === heardLang) return;
        heardLang = code;
        recognizer?.setLanguage(code);
        liveWords?.setLanguage(code);
      }

      /* ---- On-device listening: Silero VAD cuts the turn, Whisper writes it ---- */
      async function startModelListening() {
        if (listenMode === 'model' || modelStarting || ended || sttGuard.tripped || serverSttOn) return;
        modelStarting = true; // the engine can report "ready" more than once: one VAD only
        try {
          const started = await engine.startVad(micStream, {
            silenceMs: 1600,
            onSpeechStart: () => {
              segmentStartAt = Date.now();
              if (!speaking && !muted) {
                socket.send({ type: 'user_speaking' });
                // Whisper writes the words when the turn ends: show "listening…" now
                onEvent({ type: 'caption', role: 'user', text: '…', final: false });
              }
            },
            onSpeechEnd: (audio) => onModelUtterance(audio),
          });
          if (ended) return started.destroy();
          vad = started;
          // Hand over from the fallback the call started on
          if (recorder && recorder.state !== 'inactive') {
            pendingRecorderStop = null;
            recorder.ondataavailable = null;
            recorder.stop();
          }
          recorder = null;
          recognizer?.stop();
          recognizer = null;
          turns.clear();
          listenMode = 'model';
        } catch {
          sttGuard.trip(); // VAD could not start here: stay on the fallback
        } finally {
          modelStarting = false;
        }
      }

      async function onModelUtterance(rawAudio) {
        const startedAt = segmentStartAt;
        segmentStartAt = null;
        if (muted || ended || speaking) return; // B0SS talking: barge-in is the level detector's job
        // The utterance may have started while B0SS was still talking (its
        // echo, then the user's reply in one piece): keep only the user's part.
        const cut = echoTrimSamples({ length: rawAudio.length, speechStartAt: startedAt ?? NaN, assistantEndedAt: lastSpokeEndedAt });
        const audio = cut ? rawAudio.subarray(cut) : rawAudio;
        if (audio.length < (MIN_UTTERANCE_MS / 1000) * 16000) return;
        onEvent({ type: 'caption', role: 'user', text: '…', final: false });
        const t0 = performance.now();
        try {
          const out = await engine.transcribeOnDevice(audio, { userLanguage: language });
          const ms = performance.now() - t0;
          const text = stripEcho(String(out.text ?? '').trim(), spoken, Date.now());
          if (text && !isLikelyEcho(text, spoken, Date.now())) {
            onEvent({ type: 'caption', role: 'user', text, final: false });
            socket.send({ type: 'text', text, uid: newUid() });
            const lang = preferHindiOverUrdu(out.language, language);
            if (lang && lang !== heardLang) heardLang = lang;
          } else onEvent({ type: 'caption', role: 'user', text: '', final: false });
          if (sttGuard.record(ms, { audioMs: (audio.length / 16000) * 1000 }) || engine.lowMemory()) fallBackFromModel();
        } catch {
          fallBackFromModel();
        }
      }

      /** Whisper too slow or failed on this device: the rest of the call uses the fallback. */
      function fallBackFromModel() {
        sttGuard.trip();
        if (listenMode !== 'model' || ended) return;
        vad?.destroy?.();
        vad = null;
        startFallbackListening();
      }

      /**
       * A recorder for this browser, or null. MediaRecorder throws without a
       * supported mime type (Safari: no webm/opus), so the types are tried in
       * order. Only webm is tried: the server transcribes the audio as webm,
       * so an mp4 recording would come back undecodable. Null means "no
       * server recording here" — the caller falls back to device recognition.
       */
      function createRecorder() {
        if (typeof MediaRecorder === 'undefined' || !micStream) return null;
        for (const type of ['audio/webm;codecs=opus', 'audio/webm']) {
          try {
            if (!MediaRecorder.isTypeSupported(type)) continue;
            return new MediaRecorder(micStream, { mimeType: type });
          } catch {
            /* try the next type */
          }
        }
        return null;
      }

      function startFallbackListening() {
        if (serverSttOn) {
          listenMode = 'server';
          recorder = createRecorder();
          if (!recorder) {
            // No server recording in this browser: listen on the device
            // instead of going silently deaf.
            useDeviceListening();
            return;
          }
          // The server drops audio while B0SS speaks; don't even send it
          recorder.ondataavailable = (event) => event.data.size && !speaking && !muted && !discardRecording && socket.sendBinary(event.data);
          // One stop handler for the whole call: endServerTurn and
          // restartServerRecording queue their work through pendingRecorderStop,
          // so neither can overwrite the other's pending stop (a lost eot, or
          // a discardRecording that never resets and drops all later audio).
          recorder.onstop = () => {
            const run = pendingRecorderStop;
            pendingRecorderStop = null;
            run?.();
          };
          recorder.start(AUDIO_CHUNK_MS);
          startLiveWords();
        } else if (Recognition) {
          listenMode = 'device';
          recognizer = createRecognizer({ language: heardLang, onHeard, onRestart: () => turns.promoteTail(), isActive: () => !ended && !muted });
          // The main recogniser's errors must reach the call screen: without
          // this the mic dies silently (e.g. permission revoked mid-call)
          // and the user sits in "listening" with a dead mic.
          recognizer.onError = (code) => {
            onEvent({ type: 'error', error: { code: code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture' ? 'mic_blocked' : 'speech_error' } });
          };
          if (!muted) recognizer.start();
        } else {
          listenMode = null;
          onEvent({ type: 'error', error: { code: 'no_speech_input' } });
        }
      }

      /*
        Live words while the user talks (server STT calls), like Muse: a
        display-only browser recogniser grows the faded bubble word by word.
        It never sends anything; when the turn ends the server's Whisper text
        replaces it and the bubble turns solid (sent once). Desktop only: on
        phones the browser recogniser fights MediaRecorder for the mic, so the
        bubble shows "…" until Whisper's words arrive.
      */
      function startLiveWords() {
        if (!Recognition || liveWords || ended) return;
        const coarse = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
        if (coarse) return;
        liveWords = createRecognizer({
          language: heardLang,
          onHeard: (text, isFinal) => {
            if (listenMode !== 'server' || muted || ended || speaking) return;
            const clean = stripEcho(String(text ?? '').trim(), spoken, Date.now());
            if (isFinal) {
              if (clean) liveText.finals = `${liveText.finals} ${clean}`.trim();
              liveText.interim = '';
            } else liveText.interim = clean;
            const words = `${liveText.finals} ${liveText.interim}`.trim();
            if (words && !isLikelyEcho(words, spoken, Date.now())) {
              serverListeningShown = true;
              onEvent({ type: 'caption', role: 'user', text: words, final: false });
            }
          },
          onRestart: () => {
            if (liveText.interim) liveText = { finals: `${liveText.finals} ${liveText.interim}`.trim(), interim: '' };
          },
          isActive: () => !ended && !muted && listenMode === 'server',
        });
        liveWords.onError = () => {
          liveWords?.stop(); // no live words here (e.g. no network for it): the "…" bubble stays
          liveWords = null;
        };
        if (!muted) liveWords.start();
      }

      function stopLiveWords() {
        liveWords?.stop();
        liveWords = null;
        liveText = { finals: '', interim: '' };
      }

      /** Server Whisper unavailable: the rest of the call listens on the device. */
      function useDeviceListening() {
        if (!serverSttOn) return;
        serverSttOn = false;
        stopLiveWords();
        if (recorder) {
          pendingRecorderStop = null;
          recorder.ondataavailable = null;
          if (recorder.state !== 'inactive') recorder.stop();
        }
        recorder = null;
        listenMode = null;
        startFallbackListening();
      }

      // Server STT: close this utterance as one complete recording (with its own
      // header), tell the server the turn ended, then start recording the next one.
      function endServerTurn() {
        serverListeningShown = false;
        // What the live bubble showed: the server keeps it if Whisper's final text
        // comes back in another language (Hindi shown live, English after send).
        const live = `${liveText.finals} ${liveText.interim}`.trim().slice(0, 2000);
        const liveLang = heardLang || null;
        liveText = { finals: '', interim: '' }; // the next turn's live words start fresh
        liveWords?.restart(); // late words of this turn never start a second bubble
        if (!recorder || recorder.state !== 'recording') {
          // Nothing was recorded (the recorder was stopped, e.g. by a
          // handover): the live words still carry the turn — send them as
          // the eot so the server answers instead of dropping the turn.
          if (live) socket.send({ type: 'eot', uid: newUid(), live, liveLang });
          return;
        }
        const uid = newUid();
        const rec = recorder;
        pendingRecorderStop = () => {
          socket.send({ type: 'eot', uid, ...(live && { live, liveLang }) });
          if (!ended && recorder === rec) rec.start(AUDIO_CHUNK_MS);
        };
        rec.stop();
      }

      // Server STT: when B0SS stops talking, start a brand-new recording. The
      // server drops everything buffered when B0SS starts a line, which also
      // dropped the recording's header, so turn 2 onwards could not be decoded.
      function restartServerRecording() {
        endOfTurn.reset();
        liveText = { finals: '', interim: '' };
        if (!recorder || recorder.state === 'inactive' || ended) return;
        discardRecording = true;
        const rec = recorder;
        pendingRecorderStop = () => {
          discardRecording = false;
          if (!ended && recorder === rec) rec.start(AUDIO_CHUNK_MS);
        };
        rec.stop();
      }

      function stopListening() {
        pendingRecorderStop = null;
        if (recorder && recorder.state !== 'inactive') recorder.stop();
        micStream?.getTracks().forEach((track) => track.stop());
        recognizer?.stop();
        stopLiveWords();
        vad?.destroy?.();
        vad = null;
        levelMeter?.stop();
        turns.clear();
        unsubscribeEngine?.();
      }
      let unsubscribeEngine = null;

      try {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        });
      } catch {
        onEvent({ type: 'error', error: { code: 'mic_blocked' } });
      }
      if (micStream) {
        try {
          levelMeter = createLevelMeter(micStream, (level) => {
            if (!muted && detector.update(level, Date.now(), { assistantSpeaking: Boolean(speaking) })) bargeIn();
            // Server STT: tell the server the user finished, so it transcribes the whole turn
            if (listenMode === 'server' && !muted && !speaking) {
              const now = Date.now();
              if (endOfTurn.update(level, now)) endServerTurn();
              else if (endOfTurn.isTalking(now)) {
                // Speech in progress is not silence: the server's idle watch
                // only pauses on {type:'user_speaking'}, and nothing else
                // sends it in server-STT mode — without this, a long
                // utterance crossing the idle prompt is cut off mid-sentence.
                if (now - lastUserSpeakingAt > 5000) {
                  lastUserSpeakingAt = now;
                  socket.send({ type: 'user_speaking' });
                }
                // The server writes the words after the turn: a "listening…" bubble meanwhile
                if (!serverListeningShown && !liveText.finals && !liveText.interim) {
                  serverListeningShown = true;
                  onEvent({ type: 'caption', role: 'user', text: '…', final: false });
                }
              }
            }
          });
          // Order: on-device Whisper (once loaded) -> server Whisper -> browser recogniser.
          // The call starts at once on the fallback and switches when the model is ready.
          startFallbackListening();
          unsubscribeEngine = engine.subscribe((st) => {
            if (st.listen === 'ready' && listenMode !== 'model' && !ended && !serverSttOn) startModelListening();
          });
        } catch {
          // Only the mic request itself is a blocked mic. A failure here
          // (MediaRecorder / AudioContext / engine) used to be mislabelled
          // the same way — and leaked the mic tracks and the level meter.
          micStream.getTracks().forEach((track) => track.stop());
          levelMeter?.stop();
          onEvent({ type: 'error', error: { code: 'audio_failed' } });
        }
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
            liveWords?.stop();
            vad?.pause?.();
            turns.clear();
          } else {
            recognizer?.start();
            liveWords?.start();
            vad?.start?.();
          }
          socket.send({ type: 'mute', muted });
        },
        /** Voice picked on the call screen: used from the next spoken reply on. */
        setVoice(nextId) {
          userPickedVoice = String(nextId ?? '').startsWith('device:');
          voice.setVoiceId(nextId);
          modelVoice.setVoice(kokoroName(nextId));
          socket.send({ type: 'voice', voiceId: nextId ?? null }); // the server voice follows too
        },
        setSpeaker(on) {
          player.setMuted(!on);
          voice.setMuted(!on);
          modelVoice.setMuted(!on);
        },
        /** Audio output for B0SS's own audio (the browser voice can't be routed). */
        setOutput(id) {
          player.setOutput(id);
          modelVoice.setOutput(id);
        },
        async end() {
          // Idempotent: the call screen ends on tap AND on unmount, so one
          // tap used to send {type:'end'} and POST /calls/:id/end twice.
          if (ended) return;
          ended = true;
          socket.send({ type: 'end' });
          stopListening();
          player.stop();
          voice.stop();
          modelVoice.stop();
          engine.releaseAfterCall();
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

/*
  The browser recogniser stops by itself after a silence or ~60 s; it is
  restarted for the whole call. A restart can end a phrase without a final
  result, so onRestart lets the turn buffer keep those last words.
  setLanguage() switches the locale (abort + restart in the new language).
*/
function createRecognizer({ language, onHeard, onRestart, isActive }) {
  let recognition = null;
  let running = false;
  let wanted = false;
  let lang = recognitionLang(language);
  let restarts = 0; // consecutive onend restarts inside the current window
  let restartWindowAt = 0;

  const make = () => {
    const r = new Recognition();
    r.lang = lang;
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;
    r.onresult = (event) => {
      if (r !== recognition) return;
      // Finals first, then every unfinished phrase as ONE interim (the live
      // caption must hold the whole utterance, not only the newest phrase)
      const { finals, interim } = readRecognitionResults(event.results, event.resultIndex);
      for (const phrase of finals) onHeard(phrase, true);
      onHeard(interim, false);
    };
    r.onend = () => {
      if (r !== recognition) return; // an old session ending after restart()/setLanguage(): ignore
      running = false;
      onRestart?.();
      // A persistently failing recogniser (e.g. no network for the speech
      // service) used to restart every 120 ms forever: stop after 15
      // restarts in 10 s and report it, so the call fails visibly. A real
      // call restarts at most once per turn, far below this.
      const now = Date.now();
      if (now - restartWindowAt > 10_000) {
        restartWindowAt = now;
        restarts = 0;
      }
      restarts += 1;
      if (restarts > 15) {
        wanted = false;
        api.onError?.('restart-loop');
        return;
      }
      // Browsers stop after a silence; keep listening for the whole call
      if (wanted && isActive()) setTimeout(() => wanted && isActive() && start(), 120);
    };
    r.onerror = (event) => {
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed' || event.error === 'audio-capture') {
        wanted = false;
        api.onError?.(event.error);
      }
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
    } catch (err) {
      // Only "already started" is harmless; anything else (security,
      // invalid state) used to vanish silently with a dead recogniser.
      if (err?.name !== 'InvalidStateError') api.onError?.('start-failed');
    }
  }

  const api = {
    onError: null, // set by the caller: the recogniser can't run here
    start,
    /** A fresh session (same language): the next phrase never continues the last one. */
    restart() {
      if (!wanted) return;
      try {
        recognition?.abort();
      } catch {
        /* not started */
      }
      recognition = null;
      running = false;
      setTimeout(() => wanted && isActive() && start(), 120);
    },
    setLanguage(code) {
      const next = recognitionLang(code);
      if (next === lang) return;
      lang = next;
      const was = wanted;
      try {
        recognition?.abort();
      } catch {
        /* not started */
      }
      recognition = null; // the next start() builds one in the new language
      running = false;
      if (was && isActive()) setTimeout(() => isActive() && start(), 120);
    },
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
  return api;
}

/* ------------------------------------------------------------------------ */
/* Mic level (RMS) for barge-in                                             */
/* ------------------------------------------------------------------------ */

function createLevelMeter(stream, onLevel) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return { stop() {} };
  const ctx = new Ctx();
  // A context created outside a user gesture starts suspended: without this
  // the analyser reads zeros and barge-in / end-of-turn never trigger.
  ctx.resume?.().catch(() => {});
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
  Speaks B0SS's replies with a device voice, sentence by sentence (rate
  0.97, pitch 1, short pauses). Voice choice (user's pick, else a Natural
  neural voice, then Google, then local) is in features/call/voiceChoice.js.
  Callbacks: onStart (audio began), onBoundary({ charIndex, charLength, name })
  per word/sentence when the voice reports them, onEnd (finished, failed or
  stuck: a watchdog ends a line that never reports `end`).
*/
/** 'kokoro:am_michael' -> 'am_michael' (null for any other voice id). */
const kokoroName = (voiceId) => (String(voiceId ?? '').startsWith('kokoro:') ? String(voiceId).slice(7) : null);

function createDeviceVoice(voiceId) {
  let preferredUri = String(voiceId ?? '').startsWith('device:') ? String(voiceId).slice(7) : null;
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
      // Sentence by sentence with a short breath in between: sounds like a
      // person talking, not one long robotic run-on.
      const chunks = speechChunks(text);
      const offsets = [];
      let at = 0;
      for (const c of chunks) {
        const i = text.indexOf(c, at);
        offsets.push(i < 0 ? at : i);
        at = (i < 0 ? at : i) + c.length;
      }
      const line = { text }; // identifies this reply while it plays
      current = line;
      const done = () => {
        if (current !== line) return;
        clearTimeout(watchdog);
        clearTimeout(fallbackTimer);
        current = null;
        onEnd?.();
        notifyIdle();
      };
      loadVoices().then((voices) => {
        if (current !== line) return; // stopped meanwhile
        const v = pickDeviceVoice(voices, language, preferredUri);
        // Some browsers drop an utterance silently; never leave the call "speaking"
        watchdog = setTimeout(done, estimateSpeechMs(text) * 3 + 5000 + chunks.length * SENTENCE_PAUSE_MS);
        const sayChunk = (index) => {
          if (current !== line) return;
          if (index >= chunks.length) return done();
          const utterance = new SpeechSynthesisUtterance(chunks[index]);
          utterance.rate = SPEECH_RATE;
          utterance.pitch = SPEECH_PITCH;
          utterance.volume = muted ? 0 : 1;
          if (v) {
            utterance.voice = v;
            utterance.lang = v.lang;
          }
          if (index === 0) utterance.onstart = () => onStart?.();
          utterance.onboundary = (event) => {
            onBoundary?.({ charIndex: offsets[index] + (event.charIndex ?? 0), charLength: event.charLength ?? 0, name: event.name ?? 'word' });
            pulseSpeech(0.9);
          };
          const next = () => {
            if (current !== line) return;
            fallbackTimer = setTimeout(() => sayChunk(index + 1), index + 1 < chunks.length ? SENTENCE_PAUSE_MS : 0);
          };
          utterance.onend = next;
          utterance.onerror = next;
          synth.speak(utterance);
        };
        sayChunk(0);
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
    setVoiceId(nextId) {
      preferredUri = String(nextId ?? '').startsWith('device:') ? String(nextId).slice(7) : null;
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

/*
  Kokoro (on-device) voice, same interface as createDeviceVoice. Sentences
  are generated in the worker one ahead of playback, so the next one is ready
  when the current one ends. If the first sentence takes longer than ~2 s the
  reply is handed to the browser voice instead (onSlow), so B0SS never sits
  silent waiting for the model.
*/
function createModelVoice(initialVoice = null) {
  let kokoroVoice = initialVoice; // null = the engine's default (am_michael)
  let ctx = null;
  let muted = false;
  let current = null; // { text, sources: [] }
  const idleWaiters = [];
  const notifyIdle = () => {
    while (idleWaiters.length) idleWaiters.shift()();
  };
  const fallback = createDeviceVoice(null);
  const FIRST_CHUNK_MS = 2000;

  let sinkId = null;
  function play(audio, sampleRate, line) {
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (sinkId && ctx.setSinkId) ctx.setSinkId(sinkId).catch(() => {});
    }
    // A context created outside a user gesture starts suspended: without
    // this, play() schedules silently and onended never fires.
    ctx.resume?.().catch(() => {});
    const buffer = ctx.createBuffer(1, audio.length, sampleRate);
    buffer.copyToChannel(audio, 0);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = muted ? 0 : 1;
    src.connect(gain).connect(ctx.destination);
    line.sources.push({ src, gain });
    return new Promise((resolve) => {
      src.onended = resolve;
      src.start();
    });
  }

  return {
    speak(text, language, cbs = {}) {
      const chunks = speechChunks(text);
      const line = { text, sources: [] };
      current = line;
      const finish = () => {
        if (current !== line) return;
        current = null;
        cbs.onEnd?.();
        notifyIdle();
      };
      /**
       * Hand the rest of this reply to the browser voice. The rest is the
       * ORIGINAL text from this chunk on (not the chunks re-joined with
       * single spaces), so the boundary offsets the device voice reports
       * still line up with the caption the typewriter follows.
       */
      const handToDeviceVoice = (fromIndex, fromOffset, { started = false } = {}) => {
        current = null;
        const restAt = text.indexOf(chunks[fromIndex], fromOffset);
        const rest = restAt < 0 ? chunks.slice(fromIndex).join(' ') : text.slice(restAt);
        const shift = restAt < 0 ? 0 : restAt;
        fallback.speak(rest, language, {
          ...cbs,
          onStart: fromIndex === 0 && !started ? cbs.onStart : undefined,
          onBoundary: (b) => cbs.onBoundary?.({ ...b, charIndex: (b.charIndex ?? 0) + shift }),
        });
      };
      (async () => {
        const voiceName = kokoroVoice ?? undefined;
        let next = chunks.length ? engine.synthesizeOnDevice(chunks[0], { voice: voiceName }) : null;
        let offset = 0;
        for (let i = 0; i < chunks.length; i += 1) {
          let out;
          try {
            out = i === 0 ? await Promise.race([next, new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), FIRST_CHUNK_MS))]) : await next;
          } catch {
            if (current !== line) return;
            // Too slow / failed: the browser voice says the rest of this reply
            handToDeviceVoice(i, offset);
            return;
          }
          if (current !== line) return;
          next = i + 1 < chunks.length ? engine.synthesizeOnDevice(chunks[i + 1], { voice: voiceName }) : null;
          if (i === 0) cbs.onStart?.();
          cbs.onBoundary?.({ charIndex: offset, charLength: chunks[i].length, name: 'sentence' });
          pulseSpeech(0.9);
          try {
            // A stalled play (suspended context) must not hang the reply
            // forever: time it out like the device voice's watchdog does.
            await Promise.race([
              play(out.audio, out.sampleRate, line),
              new Promise((_, rej) => setTimeout(() => rej(new Error('play-timeout')), estimateSpeechMs(chunks[i]) * 3 + 5000)),
            ]);
          } catch {
            // Playback failed or stalled: stop the stalled sources and hand
            // the rest to the browser voice. A throw here used to reject
            // this whole IIFE unhandled, leaving the call stuck "speaking"
            // with no onEnd while the server waited on its playback ack.
            for (const s of line.sources) {
              try {
                s.src.stop();
              } catch {
                /* already ended */
              }
            }
            if (current !== line) return;
            handToDeviceVoice(i, offset, { started: true });
            return;
          }
          offset += chunks[i].length + 1;
          if (current !== line) return;
          if (i + 1 < chunks.length) await new Promise((r) => setTimeout(r, SENTENCE_PAUSE_MS));
        }
        finish();
      })();
    },
    whenIdle(timeoutMs = 8000) {
      if (!current) return fallback.whenIdle(timeoutMs);
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
        setTimeout(resolve, timeoutMs);
      });
    },
    setVoice(name) {
      kokoroVoice = name ?? null;
    },
    setOutput(id) {
      sinkId = id || null;
      if (ctx?.setSinkId) ctx.setSinkId(sinkId ?? '').catch(() => {});
    },
    setMuted(value) {
      muted = value;
      fallback.setMuted(value);
      for (const s of current?.sources ?? []) s.gain.gain.value = value ? 0 : 1;
    },
    stop() {
      const was = current;
      current = null;
      for (const s of was?.sources ?? []) {
        try {
          s.src.stop();
        } catch {
          /* already ended */
        }
      }
      fallback.stop();
      notifyIdle();
    },
  };
}

// Plays base64 audio chunks from the server one after another
function createAudioPlayer() {
  const queue = [];
  let current = null;
  let muted = false;
  let sinkId = null; // chosen audio output (where the browser supports it)

  const playNext = () => {
    if (current || queue.length === 0) return;
    current = new Audio(queue.shift());
    current.muted = muted;
    if (sinkId && current.setSinkId) current.setSinkId(sinkId).catch(() => {});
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
    setOutput(id) {
      sinkId = id || null;
      if (current?.setSinkId) current.setSinkId(sinkId ?? '').catch(() => {});
    },
    stop() {
      queue.length = 0;
      current?.pause();
      current = null;
      notifyIdle();
    },
  };
}
