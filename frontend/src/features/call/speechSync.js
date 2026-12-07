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
export function createSpeechSync(text, { rate = 1, now = 0, progressMs = null } = {}) {
  let str = String(text ?? '');
  let spans = wordSpans(str);
  let starts = estimateWordStarts(str, { rate });
  const pace = Math.min(10, Math.max(0.1, Number(rate) || 1));
  // Where the reveal is counted from: word index + time + how it was learnt
  let anchor = { word: 0, at: now, mode: 'pending', capChar: null };
  let heardBoundary = false;
  let done = false;
  let shown = 0;
  let progressFn = typeof progressMs === 'function' ? progressMs : null;

  /** Characters revealed by the estimate running from the anchor. */
  function estimated(at) {
    if (!spans.length) return str.length;
    if (anchor.mode === 'pending') return 0; // waiting for the voice to start
    const slack = anchor.mode === 'word' ? WORD_MODE_SLACK : 1;
    // Real audio position when the player reports it, else the wall clock.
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
    },
    /**
     * The line ended (its voice finished) but more of it is coming (the
     * rest of the reply): un-finish it, keeping the words already shown,
     * so the continuation types on instead of re-typing.
     */
    revive(at) {
      if (!done) return;
      done = false;
      const word = spans.length ? wordAt(spans, Math.max(0, shown - 1)) : 0;
      anchor = { word, at, mode: 'start', capChar: null };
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
    },
    /** The reveal never goes backwards: mark chars as shown (e.g. a fallback pass already typed them). */
    revealUpTo(chars, at) {
      if (done || !spans.length) return;
      const n = Math.max(0, Math.min(str.length, Number(chars) || 0));
      shown = Math.max(shown, n);
      const word = n >= str.length ? spans.length - 1 : wordAt(spans, n);
      anchor = { word, at, mode: 'start', capChar: null };
    },
    /** A speechSynthesis `boundary` event. */
    onBoundary({ charIndex = 0, charLength = 0, name = 'word' } = {}, at) {
      if (done || !spans.length) return;
      heardBoundary = true;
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
    onEnd() {
      done = true;
      shown = str.length;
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
      if (done) return str.length;
      // A voice that never fires `start` (rare): begin from creation time
      if (anchor.mode === 'pending' && at - anchor.at > 1500) anchor = { word: 0, at, mode: 'start', capChar: null };
      shown = Math.max(shown, Math.min(str.length, estimated(at)));
      return shown;
    },
  };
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
 */
export function isSameSpokenLine(a, b) {
  const x = String(a ?? '').trim();
  const y = String(b ?? '').trim();
  if (!x || !y) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

/**
 * The replies B0SS already typed live on this call (first sentence, then
 * the full reply): a saved copy of one must never animate again
 * (typewriter-once). Pure, no React, so the real-call sequence is
 * unit-testable (test/speechSync.test.mjs). Only the latest line is kept —
 * a new turn records its own line before its save arrives, so an earlier
 * turn's words can never silence a later reply. `now` is injectable for
 * tests; it defaults to the wall clock.
 */
export function createLiveTypedTracker({ windowMs = 5 * 60 * 1000, now = () => Date.now() } = {}) {
  let latest = null; // { text, at }
  return {
    /** Record a line B0SS typed live (first sentence, then the full reply). */
    note(text) {
      const t = String(text ?? '').trim();
      if (t) latest = { text: t, at: now() };
    },
    /** True when this saved text is the reply already typed live on this call. */
    wasTyped(text) {
      if (!latest || now() - latest.at > windowMs) return false;
      return isSameSpokenLine(text, latest.text);
    },
  };
}
