/*
  speechSync.js
  ---------------------------------------------------------------------------
  Keeps the call screen's typewriter in step with B0SS's voice: the reply is
  revealed word by word as each word is spoken. Pure, no browser APIs
  (unit-tested in test/speechSync.test.mjs); the caller passes timestamps.

  Sources of timing, best first:
    1. `boundary` events with name 'word' from speechSynthesis: each one says
       "this word starts now" (charIndex, charLength). The word is shown the
       moment it is spoken.
    2. 'sentence' boundaries (some voices only report sentences): the
       sentence start is exact, the words inside it follow estimated timing.
    3. Nothing at all (many voices, and server audio): words follow an
       estimate built from the speaking rate and each word's length, counted
       from when the audio really started (the utterance's `start` event).
  If word boundaries stop mid-reply, the estimate takes over from the last
  word heard, a little slower so it doesn't run ahead of the voice.
  `end` / error always shows the whole text. The reveal never goes backwards.
*/

// Rough speaking pace at rate 1 (~170 words a minute with pauses)
const WORD_BASE_MS = 70;
const CHAR_MS = 48;
const COMMA_PAUSE_MS = 180;
const SENTENCE_PAUSE_MS = 380;
// With word boundaries flowing, the estimate only covers gaps (slower than real)
const WORD_MODE_SLACK = 1.6;
// Accepted flow (Bhavesh, 2026-12-18): text NEVER shows before the voice.
// This is only the backstop for a device voice that never reports `start`
// while it is in fact speaking — long, so it cannot type ahead of a slow
// voice start. The normal path reveals from the real start/progress clock.
export const NO_START_FALLBACK_MS = 6000;

/** Every word of `text` as { start, end } character offsets. */
export function wordSpans(text) {
  const spans = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(String(text ?? '')))) spans.push({ start: m.index, end: m.index + m[0].length });
  return spans;
}

/**
 * When each word starts, in ms from the start of the line, for a speaking
 * rate (1 = normal; speechSynthesis allows 0.1–10).
 * @returns {number[]} startMs per word (first is 0)
 */
export function estimateWordStarts(text, { rate = 1 } = {}) {
  const pace = Math.min(10, Math.max(0.1, Number(rate) || 1));
  const str = String(text ?? '');
  let t = 0;
  return wordSpans(str).map(({ start, end }) => {
    const at = t;
    const word = str.slice(start, end);
    const letters = word.replace(/[^\p{L}\p{N}]/gu, '').length || 1;
    let ms = WORD_BASE_MS + CHAR_MS * letters;
    if (/[.!?।]["')\]]*$/.test(word)) ms += SENTENCE_PAUSE_MS;
    else if (/[,;:]["')\]]*$/.test(word)) ms += COMMA_PAUSE_MS;
    t += ms / pace;
    return at;
  });
}

/** Index of the word that contains (or comes right after) a character offset. */
function wordAt(spans, charIndex) {
  const i = spans.findIndex((s) => charIndex < s.end);
  return i === -1 ? spans.length - 1 : i;
}

/**
 * Typewriter state for one spoken line.
 *   const sync = createSpeechSync(text, { rate, now, progressMs })
 *   sync.onStart(now)                  the audio really started
 *   sync.onResume(now, charIndex)      a fallback voice takes over mid-line
 *   sync.onBoundary({ charIndex, charLength, name }, now)
 *   sync.onEnd()                       finished / failed / cut off
 *   sync.extendText(longerText)        the line grew (first sentence, then the rest)
 *   sync.setProgressMs(fn)             real audio playback position, in ms
 *   sync.shownAt(now) -> characters of `text` to show
 *
 * `progressMs`, when set, is the audio's real playback clock for this line
 * (ms played, from the player): words are revealed when the audio reaches
 * them, not when a wall-clock estimate says so — so a late second audio
 * part cannot reveal words before they are spoken. Without it (device
 * voices) the wall clock + boundary events drive the reveal, as before.
 */
export function createSpeechSync(text, { rate = 1, now = 0, progressMs = null, noStartMs = NO_START_FALLBACK_MS } = {}) {
  let str = String(text ?? '');
  let spans = wordSpans(str);
  let starts = estimateWordStarts(str, { rate });
  const pace = Math.min(10, Math.max(0.1, Number(rate) || 1));
  // Where the reveal is counted from: word index + time + how it was learnt
  let anchor = { word: 0, at: now, mode: 'pending', capChar: null };
  let pendingSince = now; // when the current wait-for-voice began (no-start fallback)
  let heardBoundary = false;
  let done = false;
  let frozen = false; // barge-in: reveal locked at the words actually spoken
  let shown = 0;
  let progressFn = typeof progressMs === 'function' ? progressMs : null;

  /** Characters revealed by the estimate running from the anchor. */
  function estimated(at) {
    if (!spans.length) return str.length;
    if (anchor.mode === 'pending') return 0; // waiting for the voice to start
    const slack = anchor.mode === 'word' ? WORD_MODE_SLACK : 1;
    // Real audio position when the player reports it, else the wall clock.
    // Position 0 = the first audio frame arrived but nothing is audible yet
    // (decode/MSE start): reveal NOTHING until the clock actually moves, so
    // the first word never precedes the first sound.
    if (progressFn && progressFn() <= 0) return shown;
    const elapsed = progressFn ? Math.max(0, progressFn() - starts[anchor.word]) : Math.max(0, at - anchor.at);
    let word = anchor.word;
    while (word + 1 < spans.length && (starts[word + 1] - starts[anchor.word]) * slack <= elapsed) word += 1;
    let chars = spans[word].end;
    if (anchor.capChar !== null) chars = Math.min(chars, Math.max(anchor.capChar, spans[anchor.word].end));
    return chars;
  }

  return {
    get text() {
      return str;
    },
    get done() {
      return done;
    },
    /** The utterance's `start` event: audio is playing from now. */
    onStart(at) {
      if (heardBoundary || done) return;
      // The reveal continues from the words already shown (a fallback pass
      // may have typed some): never back to the first word.
      const word = shown > 0 && spans.length ? wordAt(spans, shown - 1) : 0;
      anchor = { word, at, mode: 'start', capChar: null };
      pendingSince = null;
    },
    /**
     * The line ended (its voice finished) but more of it is coming (the
     * rest of the reply): un-finish it, keeping the words already shown,
     * so the continuation types on instead of re-typing.
     */
    revive(at) {
      if (!done) return;
      done = false;
      frozen = false;
      const word = spans.length ? wordAt(spans, Math.max(0, shown - 1)) : 0;
      if (progressFn) {
        // Server audio: the real playback clock drives the reveal, but
        // word-start estimates can run ahead of the real voice on a
        // revived line (rest caption arrived, rest audio not playing
        // yet). Cap the reveal at the current word until the next
        // part actually starts (onPartStart).
        anchor = { word, at, mode: 'start', capChar: spans[word]?.end ?? shown };
        pendingSince = null;
      } else {
        // Device voice: the rest's caption can arrive before its voice
        // starts (voice-list wait). Wait for onStart/boundary — typing on
        // a wall-clock guess here ran ahead of the voice — with the
        // no-start fallback as the backstop.
        anchor = { word, at, mode: 'pending', capChar: null };
        pendingSince = at;
      }
    },
    /**
     * A fallback voice takes over mid-line (server audio failed part-way):
     * the reveal continues from the word at charIndex — words already shown
     * stay shown, nothing is re-typed. `at` is the wall clock; with a
     * progress clock the anchor word is what matters.
     */
    onResume(at, charIndex = 0) {
      if (done || !spans.length) return;
      const index = Math.max(0, Math.min(str.length - 1, Number(charIndex) || 0));
      const word = wordAt(spans, index);
      shown = Math.max(shown, spans[word].start);
      anchor = { word, at, mode: 'start', capChar: null };
      pendingSince = null;
    },
    /** The reveal never goes backwards: mark chars as shown (e.g. a fallback pass already typed them). */
    revealUpTo(chars, at) {
      if (done || !spans.length) return;
      const n = Math.max(0, Math.min(str.length, Number(chars) || 0));
      shown = Math.max(shown, n);
      const word = n >= str.length ? spans.length - 1 : wordAt(spans, n);
      anchor = { word, at, mode: 'start', capChar: null };
      pendingSince = null;
    },
    /** A speechSynthesis `boundary` event. */
    onBoundary({ charIndex = 0, charLength = 0, name = 'word' } = {}, at) {
      if (done || !spans.length) return;
      heardBoundary = true;
      pendingSince = null;
      const index = Math.max(0, Math.min(str.length - 1, Number(charIndex) || 0));
      const word = wordAt(spans, index);
      if (name === 'sentence') {
        const length = Number(charLength) || 0;
        anchor = { word, at, mode: 'sentence', capChar: length > 0 ? index + length : null };
      } else {
        // Show the whole word being spoken now (charLength is often 0 or missing)
        const end = Math.max(spans[word].end, index + (Number(charLength) || 0));
        shown = Math.max(shown, Math.min(str.length, end));
        anchor = { word, at, mode: 'word', capChar: null };
      }
    },
    /** The next audio part of this line started playing: lift the revive cap. */
    onPartStart(at) {
      if (done) return;
      const word = spans.length ? wordAt(spans, Math.max(0, shown - 1)) : 0;
      anchor = { word, at, mode: 'start', capChar: null };
      pendingSince = null;
    },
    onEnd() {
      done = true;
      shown = str.length;
    },
    /**
     * Barge-in: the user cut this line off. Freeze the reveal at the words
     * already shown — the unspoken rest must NOT dump onto the screen
     * (it was never said). The saved copy still carries the full reply.
     */
    onInterrupt() {
      done = true;
      frozen = true; // shown stays where the voice had reached
    },
    /**
     * The line grew (the reply's first sentence, then the rest, same turn):
     * the new text must extend the old one, so every word span so far stays
     * valid and nothing already shown moves. Returns false otherwise.
     */
    extendText(newText) {
      const next = String(newText ?? '');
      if (!next.startsWith(str) || next === str || done) return false;
      str = next;
      spans = wordSpans(str);
      starts = estimateWordStarts(str, { rate: pace });
      return true;
    },
    /** Real audio clock for this line (ms played), or null to use the wall clock. */
    setProgressMs(fn) {
      progressFn = typeof fn === 'function' ? fn : null;
    },
    shownAt(at) {
      if (frozen) return shown;
      if (done) return str.length;
      if (anchor.mode === 'pending') {
        // Wait for the voice's start event — but not forever: past the
        // no-start window the estimate runs from the window's end, so a
        // voice that never reports start still reveals the line in step
        // with roughly when it must be speaking, never all at `end`.
        if (pendingSince === null || at - pendingSince < noStartMs) return shown;
        anchor = { word: anchor.word, at: pendingSince + noStartMs, mode: 'start', capChar: null };
        pendingSince = null;
      }
      shown = Math.max(shown, Math.min(str.length, estimated(at)));
      return shown;
    },
  };
}

/**
 * Characters to show in the caption-only fallback pass (voice failed, text
 * types on its own): WORD by word, never partial words / character by
 * character (Bhavesh, 2026-12-18). `elapsedMs` into a pass of `passMs`.
 */
export function fallbackShownChars(text, elapsedMs, passMs) {
  const str = String(text ?? '');
  const spans = wordSpans(str);
  if (!spans.length) return str.length;
  const frac = Math.min(1, Math.max(0, (Number(elapsedMs) || 0) / Math.max(1, Number(passMs) || 1)));
  const words = Math.min(spans.length, Math.floor(frac * spans.length));
  return words ? spans[words - 1].end : 0;
}

/**
 * Join two captions of one spoken line (first sentence, then the rest) into
 * the line's full text: a duplicate or an overlap is kept once, a
 * continuation is appended. The result always extends the previous text,
 * so a typewriter built on it never re-types.
 */
export function appendLineText(prev, next) {
  const a = String(prev ?? '');
  const b = String(next ?? '');
  if (!a) return b;
  if (!b || b === a) return a;
  if (b.startsWith(a)) return b;
  if (a.endsWith(b)) return a;
  return `${a}${a.endsWith(' ') ? '' : ' '}${b}`;
}

/**
 * Two texts are the same spoken line: one extends the other. The call's
 * live line types the reply's first sentence, then the saved copy is the
 * whole reply — same reply, so the saved copy must never animate again
 * (see useCallSession's wasLiveTyped). Either direction counts: a saved
 * copy can also be a prefix of the line still being typed.
 * Whitespace is collapsed first, so a stream-break re-completion
 * ("S1. Rest" vs saved "S1.\n\nRest") and a tool-call reply that rejoins
 * its parts still match instead of typing twice.
 */
const normLine = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();
export function isSameSpokenLine(a, b) {
  const x = normLine(a);
  const y = normLine(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

/**
 * The replies B0SS already typed live on this call (first sentence, then
 * the full reply): a saved copy of one must never animate again
 * (typewriter-once). Pure, no React, so the real-call sequence is
 * unit-testable (test/speechSync.test.mjs). The last few turns are kept
 * (with their lineIds), not just the latest: a saved copy can arrive after
 * the next turn already started typing, and a lineId match beats text
 * prefix matching (a stream-break re-completion or a rejoined tool-call
 * reply is the same line even when the text no longer prefixes it).
 * `now` is injectable for tests; it defaults to the wall clock.
 */
export function createLiveTypedTracker({ windowMs = 5 * 60 * 1000, now = () => Date.now(), maxLines = 5 } = {}) {
  let lines = []; // [{ text, lineId, at }] newest last
  return {
    /** Record a line B0SS typed live (first sentence, then the full reply). */
    note(text, lineId = null) {
      const t = String(text ?? '').trim();
      if (!t) return;
      // Same lineId: extend the recorded text, don't add a second entry.
      const same = lineId ? lines.find((l) => l.lineId === lineId) : null;
      if (same) {
        same.text = normLine(t).length >= normLine(same.text).length ? t : same.text;
        same.at = now();
        return;
      }
      lines.push({ text: t, lineId: lineId ?? null, at: now() });
      if (lines.length > maxLines) lines = lines.slice(-maxLines);
    },
    /** True when this saved text is a reply already typed live on this call. */
    wasTyped(text, lineId = null) {
      const t = String(text ?? '').trim();
      if (!t) return false;
      const at = now();
      lines = lines.filter((l) => at - l.at <= windowMs);
      if (lineId) {
        const byId = lines.find((l) => l.lineId === lineId);
        if (byId) return true;
      }
      return lines.some((l) => isSameSpokenLine(t, l.text));
    },
  };
}
