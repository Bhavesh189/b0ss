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
 *   const sync = createSpeechSync(text, { rate, now })
 *   sync.onStart(now)                  the audio really started
 *   sync.onBoundary({ charIndex, charLength, name }, now)
 *   sync.onEnd()                       finished / failed / cut off
 *   sync.shownAt(now) -> characters of `text` to show
 */
export function createSpeechSync(text, { rate = 1, now = 0 } = {}) {
  const str = String(text ?? '');
  const spans = wordSpans(str);
  const starts = estimateWordStarts(str, { rate });
  // Where the reveal is counted from: word index + time + how it was learnt
  let anchor = { word: 0, at: now, mode: 'pending', capChar: null };
  let heardBoundary = false;
  let done = false;
  let shown = 0;

  /** Characters revealed by the estimate running from the anchor. */
  function estimated(at) {
    if (!spans.length) return str.length;
    if (anchor.mode === 'pending') return 0; // waiting for the voice to start
    const slack = anchor.mode === 'word' ? WORD_MODE_SLACK : 1;
    const elapsed = Math.max(0, at - anchor.at);
    let word = anchor.word;
    while (word + 1 < spans.length && (starts[word + 1] - starts[anchor.word]) * slack <= elapsed) word += 1;
    let chars = spans[word].end;
    if (anchor.capChar !== null) chars = Math.min(chars, Math.max(anchor.capChar, spans[anchor.word].end));
    return chars;
  }

  return {
    text: str,
    get done() {
      return done;
    },
    /** The utterance's `start` event: audio is playing from now. */
    onStart(at) {
      if (heardBoundary || done) return;
      anchor = { word: 0, at, mode: 'start', capChar: null };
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
    shownAt(at) {
      if (done) return str.length;
      // A voice that never fires `start` (rare): begin from creation time
      // (anchor.at), not from now — the old code anchored at the current
      // time, so the typewriter ran ~1.5 s behind the voice for the rest
      // of the line.
      if (anchor.mode === 'pending' && at - anchor.at > 1500) anchor = { word: 0, at: anchor.at, mode: 'start', capChar: null };
      shown = Math.max(shown, Math.min(str.length, estimated(at)));
      return shown;
    },
  };
}
