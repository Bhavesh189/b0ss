import { openSocket } from '../http/socket';
import { tokenStore } from '../http/tokenStore';
import { pulseSpeech } from '../../features/avatar/avatarStore';
import { createBargeInDetector, createEndOfTurnDetector, createTurnBuffer, echoTrimSamples, estimateSpeechMs, isLikelyEcho, MIN_UTTERANCE_MS, readRecognitionResults, recognitionLang, scriptLanguage, stripEcho } from '../../features/call/turnTaking';
import { createAudioPlayer } from '../../features/call/audioPlayer';
import { createAudioLineTracker } from '../../features/call/audioLine';
import { createPreRoll } from '../../features/call/preRoll';
import { estimateWordStarts, wordSpans } from '../../features/call/speechSync';
import { pickDeviceVoice } from '../../features/call/voiceChoice';
import { speakable, speechChunks } from '../../features/voiceEngine/speakable';
import { createLatencyGuard, preferHindiOverUrdu } from '../../features/voiceEngine/deviceGate';
import * as engine from '../../features/voiceEngine/voiceEngine';
import { capText } from '../../utils/format.js';

const AUDIO_CHUNK_MS = 250;
const LEVEL_MS = 50;
const SPEECH_RATE = 0.97; // a touch slower than default sounds calmer and more human (typewriter uses it too)
const SPEECH_PITCH = 1; // natural pitch, never shifted
const SENTENCE_PAUSE_MS = 80; // short breath between sentences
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
    async connect({ voiceId, chatId = null, language = 'en', ringId = null, onEvent }) {
      onEvent({ type: 'state', state: 'connecting' });
      const { callId, socketUrl, stt: serverStt } = await http.post('/calls', { voiceId, ...(chatId && { chatId }), ...(ringId && { ringId }) });

      // The session token never goes in the URL (URLs end up in proxy and server
      // logs). It is the first frame instead, queued until the socket opens.
      const url = new URL(socketUrl || voiceSocketUrl);
      url.searchParams.set('callId', callId);

      const player = createAudioPlayer({
        // Server audio could not be heard (autoplay policy / dead output):
        // the device voice speaks only the part of this line that was not
        // heard yet, so the user still hears the reply — once, not twice.
        // speakViaDevice runs first, so by the time the player's idle
        // waiters resolve, speaking.kind is 'device' and
        // endAudioLineWhenPlayed's guard does not finish the line twice.
        onPlayFailed: (reason, info) => {
          audioFailed = true;
          audioFailedLineId = info?.lineId ?? null;
          console.warn('[call] server audio failed to play, falling back to device voice', reason);
          socket.send({ type: 'playback_failed', reason });
          const line = speaking;
          const text = line?.text ?? '';
          if (!text) {
            player.stop();
            return;
          }
          // How much of the line was already heard: speak only the rest.
          const rest = remainderAfter(text, info?.playedMs ?? 0);
          // ONE fixed voice: server audio failing must never substitute the
          // device voice mid-call (Bhavesh: awaaz change ho ja rahi hai).
          // Only a device voice the user explicitly picked may speak.
          if (rest.text && userPickedVoice) speakViaDevice(rest.text, scriptLanguage(text) ?? undefined, undefined, { lineId: info?.lineId ?? null, charOffset: rest.charOffset, fullText: text });
          else if (speaking?.kind === 'audio') finishSpeaking(true);
          player.stop(); // drop the rest of this line's queued chunks
        },
        // Mid-line chunk gap measured on this device -> server log, so a
        // "ruk ruk ke bolta hai" report comes with a number attached.
        onGap: (gapMs) => { try { socket.send({ type: 'call_timing', audioGapMs: gapMs }); } catch { /* socket not up yet */ } },
      });
      const voice = createDeviceVoice(voiceId);
      // Load the device voice list now, while the call connects: a fallback
      // line later must never sit silent waiting for voiceschanged (up to
      // VOICES_WAIT_MS) before its first word.
      loadVoices().catch(() => {});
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
      let speaking = null; // { text, startedAt, kind: 'audio' | 'device', lineId }
      const awaitingAudio = new Map(); // lineId -> { text }: captions a server audio frame will voice (per line: a new caption never overwrites another line's held text)
      let serverPhase = 'connecting'; // last state frame: barge-in also works while thinking/held
      const preRoll = createPreRoll(); // mic chunks while B0SS speaks: interrupting words are kept
      let recordingHeader = null; // first chunk of the current recording (container header)
      let headerSent = false;
      let bargedRecording = false; // current recording holds a barge-in utterance: never discard it
      let tentativeBarge = null; // { timer, loudFrames }: level barge paused playback, awaiting confirmation
      let audioFailed = false; // this line's server audio could not play: the device voice speaks it, later audio frames for the line are ignored
      let audioFailedLineId = null; // the line that failed: only its audio is ignored, the next line plays
      let lastAudioLineId = null;
      let audioStream = null; // { lineId, session } streamed first chunk in flight
      const deadLineIds = new Set(); // barged-in lines: later parts never play again // the line whose part 0 started speaking last (a later part 0 for it is a continuation, not a new line)
      const audioLine = createAudioLineTracker(); // a line ends only on server audio_end + queue drain, never on a part's last flag
      const lineTexts = new Map(); // lineId -> latest caption text (restart speaking if a part arrives after a premature finish)
      const spokenLineTexts = new Map(); // lineId -> caption texts already spoken by the device voice: a re-sent caption never speaks twice, but the rest of a line (a different caption, same lineId) still speaks
      const deviceLineChars = new Map(); // lineId -> chars of the line already handed to the device voice (boundary offset for the rest)
      const deviceSpeechQueue = []; // rest-of-line device speech waiting for the first chunk to finish (pipelined captions arrive while it plays)
      // The device voice for this call, decided ONCE (first fallback line):
      // Kokoro readiness / the voice list must not flip it mid-call.
      let pinnedDeviceMode = null; // 'model' | 'device'
      const spoken = []; // recent B0SS lines (echo check)
      let lastSpokeEndedAt = -Infinity; // when B0SS last stopped talking (echo trim)
      let segmentStartAt = null; // VAD: when the current utterance started
      let serverListeningShown = false; // server STT: the "listening…" bubble is up
      let specPaused = false; // speculative endpointing: recorder paused at first quiet pause
      let discardRecording = false; // server STT: dropping a recording that held B0SS's voice
      let modelStarting = false; // on-device VAD is starting (never two at once)
      let liveWords = null; // server STT: a display-only browser recogniser for the live bubble
      let liveText = { finals: '', interim: '' }; // what it heard in the current turn
      let serverSttOn = Boolean(serverStt); // false after the server said its Whisper is unavailable
      const detector = createBargeInDetector();
      // Per-turn timing (accepted design: har turn measure hoga). Endpoint =
      // the turn frame leaving this device; first audio = first reply audio
      // frame / device-voice start. Sent to the server log, no text content.
      let turnSentAt = null;
      const markFirstAudio = () => {
        if (!turnSentAt) return;
        const ms = Math.round(performance.now() - turnSentAt);
        turnSentAt = null;
        socket.send({ type: 'call_timing', endpointToFirstAudioMs: ms });
      };
      const endOfTurn = createEndOfTurnDetector();

      // The user's finished turn (sentences joined until a short pause)
      const turns = createTurnBuffer({
        onTurn: (text) => {
          if (isLikelyEcho(text, spoken, Date.now())) return;
          turnSentAt = performance.now();
          socket.send({ type: 'text', text, uid: newUid() });
        },
      });

      const socket = openSocket(url.toString(), {
        onMessage(message) {
          if (message.type === 'audio') {
            // A reply can come in parts (first sentence first, then the
            // rest). Parts NEVER end the line: only the server's
            // audio_end (after every part) + a drained queue does
            // (audioLine.js). The old part-level `last` finished the
            // line while the rest was still synthesizing, and the rest
            // was dropped unspoken.
            const isFirst = !(message.part > 0);
            const lineId = message.lineId ?? null;
            if (isFirst && lineId !== audioFailedLineId) {
              audioFailed = false; // a new line: its audio is tried again
              audioFailedLineId = null;
            }
            if (audioFailed || deadLineIds.has(lineId)) {
              if (audioStream?.lineId === lineId) { audioStream.session.abort(); audioStream = null; }
              return; // failed/interrupted line: never resurrect
            }
            const part = audioLine.onPart(lineId);
            if (part === 'ignore') return;
            if (part === 'continue' && message.part > 0) {
              onEvent({ type: 'speech', state: 'progress', text: lineTexts.get(lineId) ?? '', boundary: 'part', charIndex: 0, charLength: 0, lineId });
            }
            if (part === 'start' || !speaking) {
              // New line, or a continuation arriving after a premature
              // finish: (re)start speaking so barge-in, the typewriter
              // and the playback ack all track this audio.
              markFirstAudio();
              const awaited = lineId ? awaitingAudio.get(lineId) : null;
              if (lineId) awaitingAudio.delete(lineId);
              lastAudioLineId = lineId;
              const lineText = awaited?.text ?? lineTexts.get(lineId) ?? '';
              startSpeaking(lineText, 'audio', lineId);
              onEvent({ type: 'speech', state: 'progress', text: lineText, boundary: 'start', charIndex: 0, charLength: 0, lineId });
            }
            if (message.stream) {
              // Streamed first chunk: bytes play as they arrive (MSE) or
              // are joined and played whole where MSE is unavailable.
              if (!audioStream || audioStream.lineId !== lineId) {
                audioStream = { lineId, session: player.enqueueStream(lineId, message.mimeType) };
              }
              if (message.data) audioStream.session.append(message.data);
              if (message.streamEnd) {
                audioStream.session.end();
                audioStream = null;
              }
              return;
            }
            player.enqueue(message.data, message.mimeType, lineId);
          } else if (message.type === 'audio_end') {
            if (audioStream && (!message.lineId || audioStream.lineId === message.lineId)) { audioStream.session.end(); audioStream = null; }
            if (message.lineId) awaitingAudio.delete(message.lineId);
            if (message.cancelled && message.lineId) deadLineIds.add(message.lineId);
            if (audioLine.onAudioEnd(message.lineId ?? null, { cancelled: Boolean(message.cancelled) })) endAudioLineWhenPlayed(message.lineId ?? null);
            else if (message.incomplete || message.silent) endAudioLineWhenPlayed(message.lineId ?? null);
          } else if (message.type === 'stt_fallback') {
            // The server's Whisper is down or out of free requests: listen on the device,
            // in the language the server last heard - never silently back to English.
            if (message.lang) setHeardLanguage(message.lang);
            useDeviceListening();
          } else if (message.type === 'caption' && message.role === 'assistant' && message.final !== false) {
            if (message.lineId && message.text) lineTexts.set(message.lineId, message.text);
            onEvent(message);
            if (message.speak) {
              // One line, one voice: a re-sent caption never speaks twice.
              // The rest of the same line is a different caption under the
              // same lineId and MUST speak (it used to be dropped by the
              // lineId dedup, silencing everything after the first chunk
              // on the device-voice fallback).
              const lineId = message.lineId ?? null;
              const already = lineId ? spokenLineTexts.get(lineId) : null;
              if (already?.includes(message.text)) {
                // already spoken: the typewriter already has this line
              } else {
                if (lineId) spokenLineTexts.set(lineId, [...(already ?? []), message.text]);
                const charOffset = lineId ? deviceLineChars.get(lineId) ?? 0 : 0;
                if (lineId) deviceLineChars.set(lineId, charOffset + String(message.text).length + 1);
                speakViaDevice(message.text, message.lang, message.say, { lineId, charOffset });
              }
            } else {
              if (message.lineId !== audioFailedLineId) {
                audioFailed = false; // a new line: its audio is tried again
                audioFailedLineId = null;
              }
              if (message.silent || message.incomplete) {
                if (message.lineId) awaitingAudio.delete(message.lineId);
              } else if (message.lineId) {
                awaitingAudio.set(message.lineId, { text: message.text });
              }
            }
          } else if (message.type === 'end_call') {
            // B0SS hung up because the user asked it to ("call kaat de", "bye").
            // Same as the End button: stop the mic now, let the goodbye finish
            // playing (a short capped wait, never the full playback idle),
            // then leave the call.
            endedByAgent = true;
            stopListening();
            Promise.all([player.whenIdle(1500), voice.whenIdle(1500), modelVoice.whenIdle(1500)]).then(() => {
              player.stop();
              voice.stop();
              modelVoice.stop();
              onEvent({ type: 'end_call', reason: message.reason });
            });
          } else if (message.type === 'state') {
            serverPhase = message.state;
            onEvent(message);
          } else if (message.type === 'lang') {
            // The server noticed which language the user speaks: listen in it
            setHeardLanguage(message.code);
          } else onEvent(message);
        },
        onClose: () => {
          ended = true;
          player.stop(); voice.stop(); modelVoice.stop();
          stopListening();
          engine.releaseAfterCall();
          if (!endedByAgent) onEvent({ type: 'ended' });
        },
        onError: () => { player.stop(); voice.stop(); modelVoice.stop(); onEvent({ type: 'error', error: { code: 'network' } }); },
      });
      socket.send({ type: 'auth', token: tokenStore.get(), caps: ['playback', 'eot'] });

      function endAudioLineWhenPlayed(lineId = null) {
        const text = speaking?.text ?? lineTexts.get(lineId) ?? '';
        const deadline = Date.now() + Math.min(estimateSpeechMs(text) * 3 + 30000, 180000);
        const check = () => {
          // Only finish if this line is still the speaking one, the
          // queue really drained, and the server closed the line (a
          // late part reopens it in the tracker, so a drained queue
          // alone never ends a line). A whenIdle timeout is not a
          // drain: re-arm instead of finishing mid-audio.
          if (speaking?.kind !== 'audio' || (lineId && speaking.lineId !== lineId)) return;
          if (!player.isIdle() && Date.now() < deadline) { player.whenIdle(30000).then(check); return; }
          if (!player.isIdle()) player.stop(); // stuck stream past deadline: never sit in "speaking" forever
          if (audioLine.canFinish(lineId)) finishSpeaking(false);
        };
        player.whenIdle(Math.min(estimateSpeechMs(text) * 3 + 30000, 180000)).then(check);
      }

      /**
       * The part of a line not yet heard, after `playedMs` of its audio
       * played: from the word playing at the failure point, so a word cut
       * off mid-way is heard whole. Empty when the line was (nearly) done.
       */
      function remainderAfter(text, playedMs) {
        const str = String(text ?? '');
        if (!str.trim() || playedMs >= estimateSpeechMs(str)) return { text: '', charOffset: str.length };
        const spans = wordSpans(str);
        const starts = estimateWordStarts(str, { rate: SPEECH_RATE });
        let i = 0;
        while (i + 1 < spans.length && starts[i + 1] <= playedMs) i += 1;
        const at = spans[i]?.start ?? str.length;
        return { text: str.slice(at).trim(), charOffset: at };
      }

      /**
       * Speak a reply with a device voice (browser voice, or Kokoro for
       * English). The rest of a line now arrives while its first chunk is
       * still playing (the server pipelines it): queue it behind the chunk
       * instead of letting synth.cancel() cut the chunk off mid-word.
       */
      function speakViaDevice(text, lang = language, say = undefined, opts = {}) {
        if (speaking?.kind === 'device' && opts.lineId && speaking.lineId === opts.lineId) {
          deviceSpeechQueue.push([text, lang, say, opts]);
          return;
        }
        speakViaDeviceNow(text, lang, say, opts);
      }

      function speakViaDeviceNow(text, lang = language, say = undefined, { lineId = null, charOffset = 0, fullText = null } = {}) {
        // `text` is what is spoken (the whole line, or only its unplayed
        // remainder after a server-audio failure); `fullText` is the line
        // the typewriter shows. Boundary offsets are in the full line.
        startSpeaking(fullText ?? text, 'device', lineId, text);
        const progress = (boundary, charIndex = 0, charLength = 0) =>
          onEvent({ type: 'speech', state: 'progress', text: fullText ?? text, boundary, charIndex: charIndex + charOffset, charLength, lineId });
        lang ??= language;
        // The voice never reads links, code or markdown; the caption keeps them
        say ??= speakable(text, lang);
        // Kokoro (on-device) speaks English replies unless the user picked a voice.
        // Decided ONCE per call and pinned: Kokoro readiness must not flip
        // the fallback voice mid-call (Andrew one turn, Kokoro the next).
        // The pin is not absolute, though: a voice the user picks mid-call
        // always wins (setVoice also resets the pin), and a tripped latency
        // guard / low memory unpins 'model' for the rest of the call — a
        // slow model must not keep speaking just because it was pinned
        // while it was still fast.
        if (pinnedDeviceMode === 'model' && (userPickedVoice || ttsGuard.tripped || engine.lowMemory())) pinnedDeviceMode = 'device';
        if (pinnedDeviceMode === null) {
          pinnedDeviceMode = lang === 'en' && !userPickedVoice && engine.speakReady() && !ttsGuard.tripped && !engine.lowMemory() ? 'model' : 'device';
        }
        const useModel = lang === 'en' && !userPickedVoice && pinnedDeviceMode === 'model'; // Kokoro is English-only: Hindi turns always use the browser voice
        (useModel ? modelVoice : voice).speak(say, lang, {
          onStart: () => { markFirstAudio(); progress('start'); },
          onBoundary: ({ charIndex, charLength, name }) => progress(name === 'sentence' ? 'sentence' : 'word', charIndex, charLength),
          // Kokoro too slow / failed and the browser voice took over: trip
          // the guard and unpin, so later lines go straight to the device
          // voice instead of paying the slow-model wait every turn.
          onSlow: () => {
            ttsGuard.trip();
            if (pinnedDeviceMode === 'model') pinnedDeviceMode = 'device';
          },
          onEnd: () => speaking?.kind === 'device' && finishSpeaking(false),
        });
      }

      /** A fresh id for one utterance, so the server can never save it twice. */
      const newUid = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);

      function startSpeaking(text, kind, lineId = null, spokenText = text) {
        const now = Date.now();
        speaking = { text: spokenText, startedAt: now, kind, lineId };
        spoken.push({ text: spokenText, startedAt: now, endsAt: now + estimateSpeechMs(spokenText) });
        if (spoken.length > 4) spoken.shift();
        turns.clear(); // nothing half-heard before B0SS spoke is a new turn
        liveText = { finals: '', interim: '' };
        detector.reset();
        // The typewriter reads the real audio position for this line, so its
        // words follow the audio that is actually playing.
        const progressMs = kind === 'audio' ? () => player.positionMs(lineId) : null;
        onEvent({ type: 'speech', state: 'start', text, durationMs: estimateSpeechMs(text), rate: SPEECH_RATE, lineId, progressMs });
      }

      function finishSpeaking(interrupted) {
        if (!speaking) return;
        if (interrupted) deviceSpeechQueue.length = 0;
        else if (speaking.kind === 'device' && deviceSpeechQueue.length) {
          // The rest of this line is queued: speak it now, without ending
          // the line (no speech-end / playback-end until it really finishes).
          const [text, lang, say, opts] = deviceSpeechQueue.shift();
          speakViaDeviceNow(text, lang, say, opts);
          return;
        }
        const line = spoken.at(-1);
        if (line) line.endsAt = Date.now();
        const { text, lineId } = speaking;
        speaking = null;
        audioLine.finished(lineId);
        lastSpokeEndedAt = Date.now();
        onEvent({ type: 'speech', state: 'end', text, interrupted, lineId });
        socket.send({ type: 'playback', state: 'end', lineId, playedMs: Math.round(player.positionMs?.(lineId) ?? 0), interrupted: Boolean(interrupted) });
        // Second-turn fix: the next turn must start clean, not continue the
        // recording / phrase that holds B0SS's own voice (see turnTaking.js).
        if (listenMode === 'device' && !interrupted) recognizer?.restart();
        // Barge-in: the current recording holds the interrupting
        // words — keep it and let end-of-turn close it. Only a clean
        // finish restarts (discarding B0SS's echo recording).
        if (listenMode === 'server' && !interrupted) restartServerRecording();
      }

      /** The user talks over B0SS: silence it at once and listen. */
      function bargeIn({ tentative = false } = {}) {
        // False-interruption handling (Pipecat pattern): a level-only
        // barge over server audio PAUSES playback instantly and waits
        // ~400 ms for continued speech. A cough resumes the line; real
        // speech confirms the barge. Word-based barges (live recogniser
        // heard real words) and thinking/held barges confirm at once.
        if (tentative && speaking?.kind === 'audio' && !tentativeBarge) {
          player.pause();
          tentativeBarge = { loudFrames: 0, timer: null };
          tentativeBarge.timer = setTimeout(() => {
            const wasTentative = tentativeBarge;
            tentativeBarge = null;
            if (!wasTentative || ended) return;
            if (wasTentative.loudFrames >= 2) bargeIn();
            else {
              player.resume(); // false interruption: line continues
              detector.reset();
              preRoll.clear();
            }
          }, 400);
          return;
        }
        if (tentativeBarge) { clearTimeout(tentativeBarge.timer); tentativeBarge = null; }
        const detectedAt = performance.now();
        if (audioStream) { audioStream.session.abort(); audioStream = null; }
        if (speaking?.lineId) { deadLineIds.add(speaking.lineId); audioLine.kill(speaking.lineId); }
        // Held lines (caption waiting for voice, or reply still
        // thinking) die too: their audio must never start after this.
        for (const heldLineId of awaitingAudio.keys()) { deadLineIds.add(heldLineId); audioLine.kill(heldLineId); }
        awaitingAudio.clear();
        // Flush interruption pre-roll BEFORE the barge frame: the
        // server buffers it while speaking and makes it the start of
        // the next utterance. Header first if it never went out.
        if (listenMode === 'server' && recorder && recorder.state !== 'inactive') {
          bargedRecording = true;
          const headerToSend = !headerSent ? recordingHeader : null;
          if (headerToSend) { socket.sendBinary(headerToSend); headerSent = true; }
          for (const chunk of preRoll.flush(undefined, Date.now(), headerToSend)) socket.sendBinary(chunk);
          endOfTurn.prime?.(Date.now());
        } else preRoll.clear();
        if (!speaking) {
          socket.send({ type: 'barge_in', stopMs: Math.round(performance.now() - detectedAt) });
          onEvent({ type: 'barge_in' });
          return;
        }
        player.stop();
        voice.stop();
        modelVoice.stop();
        // Measured stop latency (target: voice silent <=300 ms from the
        // detector firing; the detector itself needs ~200 ms of clear
        // speech first so a cough never stops B0SS).
        socket.send({ type: 'barge_in', stopMs: Math.round(performance.now() - detectedAt) });
        socket.send({ type: 'call_timing', bargeInStopMs: Math.round(performance.now() - detectedAt) });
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
          // Real words over B0SS that are not its own: a barge-in too.
          // Short interjections can barge in as well when they are command
          // words ("ruko", "stop", "bas") — the old >= 3-word floor meant
          // "ruko!" over B0SS was ignored.
          const firstWord = clean.split(/\s+/)[0]?.toLowerCase().replace(/[^\p{L}]/gu, '');
          if (['ruko', 'ruk', 'stop', 'bas', 'rukoji'].includes(firstWord)) bargeIn();
          else if (clean.split(/\s+/).length >= 3) bargeIn();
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
            silenceMs: 700, // accepted design 2026-12-18: tez endpointing (500 long / 700 short); supersede keeps a cut thought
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
            recorder.onstop = null;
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

      function startFallbackListening() {
        if (serverSttOn) {
          listenMode = 'server';
          try {
            recorder = new MediaRecorder(micStream, { mimeType: pickRecorderMimeType() });
          } catch {
            // No recorder format this browser accepts (older Safari): the
            // mic works, the format doesn't. Fall back to on-device
            // recognition for the rest of the call instead of failing it —
            // a 'recorder_unsupported' error left the call in a
            // failed/retry loop on a browser that could still listen.
            recorder = null;
            serverSttOn = false;
            if (Recognition) {
              startFallbackListening(); // device recognition branch
            } else {
              onEvent({ type: 'error', error: { code: 'no_speech_input' } });
            }
            return;
          }
          // The server drops audio while B0SS speaks; don't even send it
          recordingHeader = null;
          headerSent = false;
          recorder.ondataavailable = (event) => {
            if (!event.data.size || muted) return;
            if (!recordingHeader) recordingHeader = event.data;
            const sendNow = !speaking && !discardRecording;
            preRoll.push(event.data, Date.now(), sendNow);
            if (sendNow) { socket.sendBinary(event.data); headerSent = true; }
          };
          recorder.start(AUDIO_CHUNK_MS);
          startLiveWords();
        } else if (Recognition) {
          listenMode = 'device';
          recognizer = createRecognizer({ language: heardLang, onHeard, onRestart: () => turns.promoteTail(), isActive: () => !ended && !muted });
          // The main recogniser's errors used to go nowhere: a dead
          // recogniser now reports to the session (fatal classes only — a
          // transient 'network'/'aborted' error must not end the call).
          recognizer.onError = (error) => {
            if (error === 'not-allowed' || error === 'service-not-allowed' || error === 'audio-capture') {
              onEvent({ type: 'error', error: { code: 'mic_blocked' } });
            } else {
              console.warn('[call] speech recognition error', error);
            }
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
            if (listenMode !== 'server' || muted || ended) return;
            const clean = stripEcho(String(text ?? '').trim(), spoken, Date.now());
            if (speaking) {
              // Real words over B0SS (not its echo): stop it NOW and
              // listen — the level detector is not the only path
              // (Bhavesh 2026-12-18: barge-in was not stopping it).
              const first = clean.split(/\s+/)[0]?.toLowerCase().replace(/[^\p{L}]/gu, '');
              if (clean && !isLikelyEcho(clean, spoken, Date.now())
                && (['ruko', 'ruk', 'stop', 'bas', 'rukoji', 'sun', 'suno'].includes(first) || clean.split(/\s+/).length >= 2)) {
                bargeIn();
                liveText = { finals: '', interim: clean };
                onEvent({ type: 'caption', role: 'user', text: clean, final: false });
              }
              return;
            }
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
          recorder.onstop = null;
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
        const live = capText(`${liveText.finals} ${liveText.interim}`.trim(), 2000);
        const liveLang = heardLang || null;
        liveText = { finals: '', interim: '' }; // the next turn's live words start fresh
        liveWords?.restart(); // late words of this turn never start a second bubble
        if (!recorder || recorder.state === 'inactive') return; // 'paused' = speculative snapshot, stop() still closes it
        const uid = newUid();
        const rec = recorder;
        rec.onstop = () => {
          rec.onstop = null;
          // The recorder's real format (Safari: audio/mp4, Chrome:
          // audio/webm;codecs=opus): the server must hand Whisper the
          // right container, not assume webm.
          turnSentAt = performance.now();
          socket.send({ type: 'eot', uid, ...(rec.mimeType && { mimeType: rec.mimeType }), ...(live && { live, liveLang }) });
          bargedRecording = false;
          preRoll.clear();
          recordingHeader = null;
          headerSent = false;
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
        rec.onstop = () => {
          rec.onstop = null;
          discardRecording = false;
          preRoll.clear();
          recordingHeader = null;
          headerSent = false;
          if (!ended && recorder === rec) rec.start(AUDIO_CHUNK_MS);
        };
        rec.stop();
      }

      function stopListening() {
        if (recorder) recorder.onstop = null;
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
        levelMeter = createLevelMeter(micStream, (level) => {
          if (tentativeBarge && level > 0.035) tentativeBarge.loudFrames += 1;
          const bargeEligible = Boolean(speaking) || serverPhase === 'thinking' || serverPhase === 'speaking' || awaitingAudio.size > 0;
          if (!muted && !tentativeBarge && detector.update(level, Date.now(), { assistantSpeaking: bargeEligible })) {
            bargeIn({ tentative: Boolean(speaking) });
          }
          // Server STT: tell the server the user finished, so it transcribes the whole turn
          if (listenMode === 'server' && !muted && !speaking) {
            const now = Date.now();
            // Speculative endpointing: long utterance + first quiet pause —
            // pause the recorder (snapshot stops growing) and let the server
            // transcribe while the real endpoint wait runs. Loud again =
            // he resumed: cancel the snapshot and keep recording.
            if (specPaused && level > 0.035) {
              specPaused = false;
              socket.send({ type: 'spec_cancel' });
              if (recorder?.state === 'paused') recorder.resume();
            } else if (!specPaused && endOfTurn.speculative(now) && recorder?.state === 'recording') {
              specPaused = true;
              const live = capText(`${liveText.finals} ${liveText.interim}`.trim(), 2000);
              // Pause FIRST, then send spec_eot after pending chunks
              // flush: the snapshot must include the tail, not race it.
              recorder.pause();
              const mimeType = recorder.mimeType;
              setTimeout(() => {
                if (specPaused) socket.send({ type: 'spec_eot', ...(mimeType && { mimeType }), ...(live && { live, liveLang: heardLang || null }) });
              }, 60);
            }
            if (endOfTurn.update(level, now)) { specPaused = false; endServerTurn(); }
            // The server writes the words after the turn: a "listening…" bubble meanwhile
            else if (!serverListeningShown && !liveText.finals && !liveText.interim && endOfTurn.isTalking(now)) {
              serverListeningShown = true;
              onEvent({ type: 'caption', role: 'user', text: '…', final: false });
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
          pinnedDeviceMode = null; // the pick re-decides the device mode from the next line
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
    } catch {
      /* already started */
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

/** First MediaRecorder mime the browser supports: Safari has no webm/opus. */
export function pickRecorderMimeType() {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return undefined;
  for (const mime of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return undefined; // the browser picks its default
}

function createLevelMeter(stream, onLevel) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return { stop() {} };
  const ctx = new Ctx();
  // An AudioContext starts suspended until a gesture / explicit resume:
  // without this the level meter (and the Kokoro player below) never runs.
  ctx.resume().catch(() => {});
  if (ctx.state === 'suspended') console.warn('[call] AudioContext still suspended after resume() — mic levels may not flow');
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
  // The browser voice for this call, pinned per language on first pick:
  // the voice list can reload mid-call and must not flip the voice.
  const pinnedByLang = {};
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
        let v = pinnedByLang[language];
        if (!v || !voices.some((voice) => voice.voiceURI === v.voiceURI)) {
          v = pickDeviceVoice(voices, language, preferredUri);
          if (v) pinnedByLang[language] = v;
        }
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
      // The user picked a new voice: the pin must follow, not keep the old one.
      for (const key of Object.keys(pinnedByLang)) delete pinnedByLang[key];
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
    ctx.resume().catch(() => {}); // a suspended context plays nothing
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
            cbs.onSlow?.();
            current = null;
            fallback.speak(chunks.slice(i).join(' '), language, { ...cbs, onStart: i === 0 ? cbs.onStart : undefined });
            return;
          }
          if (current !== line) return;
          next = i + 1 < chunks.length ? engine.synthesizeOnDevice(chunks[i + 1], { voice: voiceName }) : null;
          if (i === 0) cbs.onStart?.();
          cbs.onBoundary?.({ charIndex: offset, charLength: chunks[i].length, name: 'sentence' });
          pulseSpeech(0.9);
          await play(out.audio, out.sampleRate, line);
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
