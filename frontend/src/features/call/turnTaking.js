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
  - createTurnBuffer(): the recogniser reports a sentence at a time; people
    pause mid-thought. Sentences are joined and sent only after a short quiet
    gap, so B0SS lets the user finish.
  - typedLength(): how much of a reply to show for the typewriter effect.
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

/**
 * Mic-level barge-in. Feed it the mic RMS (0..1) every ~50 ms.
 *   detector.update(level, now, { assistantSpeaking }) -> true once per barge-in
 * While B0SS is quiet it just learns the room's noise floor. While B0SS
 * talks it also learns how loud B0SS's own echo is, and fires only when the
 * level stays above both by a clear margin for `holdMs`.
 */
export function createBargeInDetector({ minLevel = 0.06, ratio = 2.2, holdMs = 320, warmupMs = 350 } = {}) {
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
        echo = Math.max(echo * 0.97, Math.min(value, 0.35) * (now - speakingSince < warmupMs ? 1 : 0.6));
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

/**
 * Joins the user's sentences until a quiet gap, then flushes them as one turn.
 * Pass a timer pair so tests can drive it without real time.
 */
export function createTurnBuffer({ gapMs = 900, onTurn, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let parts = [];
  let timer = null;
  const flush = () => {
    timer = null;
    const text = parts.join(' ').replace(/\s+/g, ' ').trim();
    parts = [];
    if (text) onTurn?.(text);
  };
  const arm = () => {
    if (timer) clearTimer(timer);
    timer = setTimer(flush, gapMs);
  };
  return {
    /** A finished sentence from the recogniser. */
    add(text) {
      if (String(text ?? '').trim()) parts.push(String(text).trim());
      arm();
    },
    /** The user is still talking (interim result): wait longer. */
    stillTalking() {
      if (parts.length || timer) arm();
    },
    pending: () => parts.join(' '),
    clear() {
      if (timer) clearTimer(timer);
      timer = null;
      parts = [];
    },
    flushNow: flush,
  };
}

/**
 * Characters of `text` to show for the typewriter effect.
 * `spokenChars` (from speech boundary events) wins when known; otherwise the
 * reveal follows the estimated speaking time.
 */
export function typedLength(text, elapsedMs, { spokenChars = null, durationMs = estimateSpeechMs(text) } = {}) {
  const length = String(text ?? '').length;
  if (spokenChars !== null && spokenChars !== undefined) {
    // a word ahead of the voice reads naturally
    const nextSpace = String(text).indexOf(' ', spokenChars + 1);
    return Math.min(length, nextSpace === -1 ? length : nextSpace);
  }
  if (durationMs <= 0) return length;
  return Math.min(length, Math.max(0, Math.round((elapsedMs / durationMs) * length)));
}

/**
 * The device voice for a reply: the user's chosen one when it can speak the
 * language, otherwise the best-sounding voice for it.
 */
// Better-sounding voices first ("Natural"/"Neural"/Google online voices)
const QUALITY = [/natural/i, /neural/i, /google/i, /premium|enhanced/i, /microsoft/i];
const LOCALE_FOR = { en: ['en-IN', 'en-GB', 'en-US', 'en'], hi: ['hi-IN', 'hi'], hinglish: ['en-IN', 'hi-IN', 'en'] };

export function pickDeviceVoice(voices, language, preferredUri = null) {
  if (!voices?.length) return null;
  if (preferredUri) {
    const chosen = voices.find((v) => v.voiceURI === preferredUri);
    // The chosen voice is used unless the reply is in Hindi and it can't speak it
    if (chosen && !(language === 'hi' && !String(chosen.lang).toLowerCase().startsWith('hi'))) return chosen;
  }
  const locales = LOCALE_FOR[language] ?? [language, 'en'];
  for (const locale of locales) {
    const matches = voices.filter((v) => String(v.lang).toLowerCase().startsWith(locale.toLowerCase()));
    if (!matches.length) continue;
    const score = (v) => {
      const q = QUALITY.findIndex((re) => re.test(v.name));
      return q === -1 ? QUALITY.length : q;
    };
    return [...matches].sort((a, b) => score(a) - score(b))[0];
  }
  return voices.find((v) => v.default) ?? voices[0];
}


/**
 * End of the user's turn from the mic level (server-STT calls). Feed it the
 * mic RMS every ~50 ms; it returns true once when the user spoke for at least
 * `minSpeechMs` and then stayed quiet for `silenceMs`. The client then sends
 * {type:'eot'} and the server transcribes the whole utterance at once, so
 * B0SS never answers half a sentence.
 */
export function createEndOfTurnDetector({ minLevel = 0.035, silenceMs = 900, minSpeechMs = 250 } = {}) {
  let speechStart = null;
  let lastLoud = null;
  return {
    update(level, now) {
      const loud = (Number(level) || 0) > minLevel;
      if (loud) {
        if (speechStart === null) speechStart = now;
        lastLoud = now;
        return false;
      }
      if (speechStart === null) return false;
      if (now - lastLoud < silenceMs) return false;
      const spokeLongEnough = lastLoud - speechStart >= minSpeechMs;
      speechStart = null;
      lastLoud = null;
      return spokeLongEnough;
    },
    reset() {
      speechStart = null;
      lastLoud = null;
    },
  };
}
