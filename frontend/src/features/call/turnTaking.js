/*
  turnTaking.js
  ---------------------------------------------------------------------------
  Pure helpers that make a call feel like talking to a person (unit-tested in
  test/turnTaking.test.mjs; no browser APIs here).

  - isLikelyEcho(): B0SS must never answer its own voice. The mic can pick up
    the speaker even with echo cancellation, so a transcript that is just a
    piece of what B0SS said a moment ago is dropped. Same rule as the server
    (backend/src/services/voiceTurns.js); both sides check.
  - createBargeInDetector(): while B0SS talks, the mic level has to stay
    clearly above the echo it hears of itself for a moment before it counts
    as the user talking over it. Then B0SS stops and listens.
  - createTurnBuffer(): the recogniser reports a phrase at a time; people
    pause mid-thought. Phrases (and words still being recognised) are joined
    and sent only after a short quiet gap, so B0SS lets the user finish
    without sitting silent for over a second after they have.
  - recognitionLang() / scriptLanguage(): which language the browser
    recogniser listens in, and switching it when the user changes language.
  (The typewriter's sync with the voice is in speechSync.js; the device
  voice choice is in voiceChoice.js.)
*/

export function normalizeSpeech(text) {
  return String(text ?? '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Rough speaking time for a line: ~14 characters a second, 1.2 s minimum, 45 s cap. */
export function estimateSpeechMs(text) {
  const chars = String(text ?? '').length;
  return Math.min(45000, Math.max(1200, Math.round((chars / 14) * 1000)));
}

export const ECHO_TAIL_MS = 2000;

/**
 * True when `heard` is most likely B0SS's own voice coming back through the mic.
 * @param {string} heard
 * @param {{ text: string, startedAt: number, endsAt: number }[]} spoken
 * @param {number} now
 */
export function isLikelyEcho(heard, spoken, now) {
  const said = normalizeSpeech(heard);
  if (!said) return false;
  const words = said.split(' ');
  for (const line of spoken ?? []) {
    if (!line?.text) continue;
    if (now < (line.startedAt ?? 0) - 250 || now > (line.endsAt ?? 0) + ECHO_TAIL_MS) continue;
    const ref = normalizeSpeech(line.text);
    if (!ref) continue;
    if (words.length <= 2) {
      if (` ${ref} `.includes(` ${said} `)) return true;
      continue;
    }
    const refWords = new Set(ref.split(' '));
    const hits = words.filter((w) => refWords.has(w)).length;
    if (hits / words.length >= 0.7) return true;
  }
  return false;
}

/*
  Second-turn fix (Bhavesh, 2026-12-03: "first turn is heard, later turns
  are cut off / not heard"). Root cause: the mic keeps listening while B0SS
  talks, so the tail of B0SS's own voice and the user's reply ended up in ONE
  utterance (the VAD only closes a turn after 1.6 s of quiet, and the browser
  recogniser keeps one running phrase). The echo check then threw the whole
  thing away (mostly B0SS's words) or sent B0SS's words + a clipped reply.
  The first turn worked because nothing was spoken right before it.
  Fix: cut B0SS's part off the front instead of judging the whole utterance:
    - echoTrimSamples(): on-device Whisper path, drop the audio recorded
      before B0SS stopped talking (+ a short tail), keep the user's part;
    - stripEcho(): on the transcript (both paths), remove a leading run of
      words that is B0SS's own recent line;
    - the browser recogniser starts a fresh session when B0SS finishes, so
      the next turn never continues B0SS's phrase (call.js).
*/

const STRIP_WINDOW_MS = 15000;

/** Words of a transcript with their normalised form (original text is kept). */
function tokens(text) {
  return String(text ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((raw) => ({ raw, norm: normalizeSpeech(raw) }))
    .filter((token) => token.norm);
}

/**
 * Removes B0SS's own words from the START of what the mic heard (echo of the
 * line it just finished) and returns the user's part, in their own words and
 * script. Needs a run of >= 2 words that appears, in order, in a line B0SS
 * spoke within the echo window, so a user who happens to start with the same
 * single word is never cut.
 * @returns {string} the user's words ('' when it was all echo)
 */
export function stripEcho(heard, spoken, now) {
  const words = tokens(heard);
  if (!words.length) return '';
  let best = 0;
  for (const line of spoken ?? []) {
    if (!line?.text) continue;
    // Wide window: the check runs when the turn ends, which can be many seconds
    // after its first (echo) words; the 2-word run keeps it safe
    if (now < (line.startedAt ?? 0) - 250 || now > (line.endsAt ?? 0) + STRIP_WINDOW_MS) continue;
    const ref = normalizeSpeech(line.text).split(' ').filter(Boolean);
    // Longest prefix of `words` that is a contiguous run somewhere in `ref`
    for (let start = 0; start < ref.length; start += 1) {
      let k = 0;
      while (k < words.length && start + k < ref.length && ref[start + k] === words[k].norm) k += 1;
      if (k > best) best = k;
    }
  }
  if (best < 2) return String(heard).trim();
  return words.slice(best).map((token) => token.raw).join(' ');
}

/**
 * On-device listening: how many samples at the start of a VAD utterance were
 * recorded while B0SS was still talking (plus `tailMs` of its echo dying out).
 * The utterance is assumed to start `prePadMs` before onSpeechStart fired.
 * @returns {number} samples to drop from the front (0..length)
 */
export function echoTrimSamples({ length, sampleRate = 16000, speechStartAt, assistantEndedAt, prePadMs = 300, tailMs = 250 }) {
  if (!Number.isFinite(speechStartAt) || !Number.isFinite(assistantEndedAt) || !(length > 0)) return 0;
  const audioStartAt = speechStartAt - prePadMs;
  const cutAt = assistantEndedAt + tailMs;
  if (cutAt <= audioStartAt) return 0;
  return Math.min(length, Math.round(((cutAt - audioStartAt) / 1000) * sampleRate));
}

/** Shortest piece of audio worth transcribing (shorter = a cough, a click, echo). */
export const MIN_UTTERANCE_MS = 300;

/**
 * Mic-level barge-in. Feed it the mic RMS (0..1) every ~50 ms.
 *   detector.update(level, now, { assistantSpeaking }) -> true once per barge-in
 * While B0SS is quiet it just learns the room's noise floor. While B0SS
 * talks it also learns how loud B0SS's own echo is, and fires only when the
 * level stays above both by a clear margin for `holdMs`.
 */
// Bhavesh 2026-12-18: "beech mein toke to turant ruk jaye — abhi rukta
// nahi hai." The old bar (echo x2.2 for 320 ms) sat above a normal
// speaking voice after echo cancellation, so it never fired. Now:
// clearly-above-echo (x1.5) for 200 ms fires; steady echo still never
// does (it defines the bar), a cough (<200 ms) still does not.
export function createBargeInDetector({ minLevel = 0.04, ratio = 1.5, holdMs = 200, warmupMs = 250 } = {}) {
  let noise = 0.01; // room noise, learnt while nobody talks
  let echo = 0; // B0SS's own voice as the mic hears it
  let speakingSince = null;
  let aboveSince = null;
  let fired = false;

  return {
    update(level, now, { assistantSpeaking }) {
      const value = Math.max(0, Number(level) || 0);
      if (!assistantSpeaking) {
        speakingSince = null;
        aboveSince = null;
        fired = false;
        echo = 0;
        noise = noise * 0.95 + Math.min(value, 0.2) * 0.05;
        return false;
      }
      if (speakingSince === null) speakingSince = now;
      const threshold = Math.max(minLevel, noise * ratio, echo * ratio);
      const isAbove = value > threshold;
      // The first moments of B0SS speaking only teach the echo level
      if (now - speakingSince < warmupMs || !isAbove) {
        // Cap learned echo: the user's own voice must not raise the bar
        // against itself while the detector is deciding.
        echo = Math.max(echo * 0.995, Math.min(value, 0.12) * (now - speakingSince < warmupMs ? 1 : 0.9));
        aboveSince = null;
        return false;
      }
      if (aboveSince === null) aboveSince = now;
      if (!fired && now - aboveSince >= holdMs) {
        fired = true;
        return true;
      }
      return false;
    },
    reset() {
      speakingSince = null;
      aboveSince = null;
      fired = false;
    },
  };
}

/** How long the user may pause before their turn counts as finished. */
export const TURN_GAP_MS = 700; // Accepted design (Bhavesh, 2026-12-18): tez endpointing 500 ms (long utterance) / 700 ms (short). A mid-thought pause under this stays one turn, and if he does continue after it the newer turn supersedes the old reply server-side, so a cut thought is never lost.

/**
 * Joins the user's sentences until a quiet gap, then flushes them as one turn.
 * People pause mid-thought, and the browser recogniser restarts itself every
 * so often (each restart can end a phrase without a "final" result). So:
 *   - finals are joined; an interim result keeps the turn open and is
 *     remembered as the turn's unfinished tail
 *   - the tail is never dropped: a restart promotes it (promoteTail) and a
 *     flush includes it, so nothing the user said goes missing
 *   - the turn is sent only after `gapMs` with no new words at all
 * Pass a timer pair so tests can drive it without real time.
 */
export function createTurnBuffer({ gapMs = TURN_GAP_MS, onTurn, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let parts = [];
  let tail = ''; // latest interim words, not yet final
  let timer = null;
  const text = () => [...parts, tail].join(' ').replace(/\s+/g, ' ').trim();
  const flush = () => {
    timer = null;
    const turn = text();
    parts = [];
    tail = '';
    if (turn) onTurn?.(turn);
  };
  const arm = () => {
    if (timer) clearTimer(timer);
    timer = setTimer(flush, gapMs);
  };
  return {
    /** A finished phrase from the recogniser. */
    add(phrase) {
      if (String(phrase ?? '').trim()) parts.push(String(phrase).trim());
      tail = '';
      arm();
    },
    /** The user is still talking (interim result): wait longer, keep the words. */
    stillTalking(interim) {
      if (typeof interim === 'string') tail = interim.trim();
      if (parts.length || timer || tail) arm();
    },
    /** The recogniser restarted without finalising: keep its last words as final. */
    promoteTail() {
      if (!tail) return;
      parts.push(tail);
      tail = '';
      arm();
    },
    /** Everything heard so far in this turn (finals + unfinished tail). */
    pending: () => text(),
    clear() {
      if (timer) clearTimer(timer);
      timer = null;
      parts = [];
      tail = '';
    },
    flushNow: flush,
  };
}

// Device voice choice lives in voiceChoice.js; re-exported for older imports.
export { pickDeviceVoice } from './voiceChoice.js';

/**
 * End of the user's turn from the mic level (server-STT calls). Feed it the
 * mic RMS every ~50 ms; it returns true once when the user spoke for at least
 * `minSpeechMs` and then stayed quiet for `silenceMs`. The client then sends
 * {type:'eot'} and the server transcribes the whole utterance at once, so
 * B0SS never answers half a sentence.
 */
/** Silence after a long utterance at which speculative transcription starts. */
export const SPECULATIVE_SILENCE_MS = 350;

export function createEndOfTurnDetector({ minLevel = 0.035, silenceMs = TURN_GAP_MS, minSpeechMs = 250 } = {}) {
  let speechStart = null;
  let lastLoud = null;
  let specFired = false;
  // Adaptive endpointing: a long utterance is almost certainly a finished
  // thought, so it ends sooner; a very short one ("haan…") may be the start
  // of a sentence, so it gets a little more room. Either way the wait is
  // well under the old flat 1.4 s.
  const requiredSilenceMs = () => {
    const spokeMs = speechStart === null || lastLoud === null ? 0 : lastLoud - speechStart;
    if (spokeMs >= 1800) return 500; // long utterance: a finished thought, answer fast
    if (spokeMs < 700) return 700; // short ("haan…"): may be a sentence starting
    return Math.min(silenceMs, 600);
  };
  return {
    update(level, now) {
      const loud = (Number(level) || 0) > minLevel;
      if (loud) {
        if (speechStart === null) speechStart = now;
        lastLoud = now;
        return false;
      }
      if (speechStart === null) return false;
      if (now - lastLoud < requiredSilenceMs()) return false;
      const spokeLongEnough = lastLoud - speechStart >= minSpeechMs;
      speechStart = null;
      lastLoud = null;
      specFired = false;
      return spokeLongEnough;
    },
    /**
     * Speculative endpointing: a long utterance (>=1.8 s) quiet for
     * SPECULATIVE_SILENCE_MS is probably finished — start transcribing the
     * snapshot now, while the real endpoint wait runs. Fires once per
     * utterance; if the user resumes, the caller cancels and the snapshot
     * is discarded server-side. Saves most of the Whisper wait on the
     * common case (he really had finished).
     */
    speculative(now) {
      if (specFired || speechStart === null || lastLoud === null) return false;
      if (lastLoud - speechStart < 1800) return false;
      if (now - lastLoud < SPECULATIVE_SILENCE_MS) return false;
      specFired = true;
      return true;
    },
    /** True while the user has been talking long enough to show a "listening" bubble. */
    isTalking(now) {
      return speechStart !== null && lastLoud !== null && lastLoud - speechStart >= minSpeechMs && now - lastLoud < requiredSilenceMs();
    },
    reset() {
      speechStart = null;
      lastLoud = null;
      specFired = false;
    },
    /** Barge-in: the user is already mid-utterance (pre-roll kept it). */
    prime(now) {
      if (speechStart === null) speechStart = now - 300;
      lastLoud = now;
      specFired = false;
    },
  };
}

/**
 * One SpeechRecognition result event, read as a whole: the phrases that just
 * became final, plus ALL still-unfinished phrases joined. (Chrome can hold
 * several unfinished results at once; reading them one by one kept only the
 * last, so the live caption lost the start of what the user was saying.)
 * @param {ArrayLike<{isFinal:boolean, 0?:{transcript:string}}>} results
 * @param {number} from  event.resultIndex
 * @returns {{ finals: string[], interim: string }}
 */
export function readRecognitionResults(results, from = 0) {
  const finals = [];
  const interim = [];
  for (let i = from; i < (results?.length ?? 0); i += 1) {
    const result = results[i];
    const text = String(result?.[0]?.transcript ?? '').trim();
    if (!text) continue;
    (result.isFinal ? finals : interim).push(text);
  }
  return { finals, interim: interim.join(' ').replace(/\s+/g, ' ').trim() };
}

/* ------------------------------------------------------------------------ */
/* Recogniser language                                                       */
/* ------------------------------------------------------------------------ */

/*
  BCP-47 locale the browser recogniser listens in, per B0SS language code.
  Hindi and Hinglish use hi-IN: Chrome's Hindi model understands mixed
  Hindi-English speech far better than en-IN (which mangled Hindi words into
  English), and writes Hindi words in Devanagari, the way they were spoken.
*/
export const RECOGNITION_LANG = Object.assign(Object.create(null), {
  en: 'en-IN', hi: 'hi-IN', hinglish: 'hi-IN', bn: 'bn-IN', ta: 'ta-IN', te: 'te-IN', mr: 'mr-IN', gu: 'gu-IN',
  kn: 'kn-IN', ml: 'ml-IN', pa: 'pa-IN', ur: 'ur-IN', or: 'or-IN', ne: 'ne-NP', es: 'es-ES', fr: 'fr-FR',
  de: 'de-DE', pt: 'pt-BR', it: 'it-IT', ru: 'ru-RU', ar: 'ar-SA', ja: 'ja-JP', ko: 'ko-KR', zh: 'zh-CN',
  id: 'id-ID', tr: 'tr-TR', vi: 'vi-VN', th: 'th-TH', nl: 'nl-NL', pl: 'pl-PL',
});

export function recognitionLang(code) {
  const c = String(code ?? 'en').toLowerCase();
  if (RECOGNITION_LANG[c]) return RECOGNITION_LANG[c];
  if (/^[a-z]{2,3}-[a-z]{2}$/i.test(c)) return c.slice(0, 2) + '-' + c.slice(-2).toUpperCase();
  return RECOGNITION_LANG[c.slice(0, 2)] ?? 'en-IN';
}

const SCRIPTS = [
  [/\p{Script=Devanagari}/u, 'hi'], [/\p{Script=Bengali}/u, 'bn'], [/\p{Script=Tamil}/u, 'ta'],
  [/\p{Script=Telugu}/u, 'te'], [/\p{Script=Gujarati}/u, 'gu'], [/\p{Script=Kannada}/u, 'kn'],
  [/\p{Script=Malayalam}/u, 'ml'], [/\p{Script=Gurmukhi}/u, 'pa'], [/\p{Script=Arabic}/u, 'ur'],
  [/\p{Script=Han}/u, 'zh'], [/\p{Script=Hiragana}|\p{Script=Katakana}/u, 'ja'], [/\p{Script=Hangul}/u, 'ko'],
  [/\p{Script=Cyrillic}/u, 'ru'], [/\p{Script=Thai}/u, 'th'],
];

/** The language a transcript's script points to, or null for Latin text. */
export function scriptLanguage(text) {
  const t = String(text ?? '');
  for (const [re, code] of SCRIPTS) {
    const count = (t.match(new RegExp(re.source, 'gu')) ?? []).length;
    if (count >= 3) return code;
  }
  return null;
}
