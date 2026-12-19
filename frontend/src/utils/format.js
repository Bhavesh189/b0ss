const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  let value = Math.floor(bytes);
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  // Rounding can push 1023.99… KB up to a displayed "1024 KB"; promote
  // to the next unit instead so the number on screen stays in range.
  let shown = value.toFixed(value < 10 && unit > 0 ? 1 : 0);
  while (Number(shown) >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
    shown = value.toFixed(value < 10 ? 1 : 0);
  }
  return `${shown} ${UNITS[unit]}`;
}

export function initials(name = '') {
  if (typeof name !== 'string') return '?';
  return (
    name
      // A junk payload can carry a lone surrogate; never render one.
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      // First grapheme, not first code point: [...part][0] dropped the
      // matra (किताब -> क, never कि) and split a flag into one regional
      // indicator.
      .map((part) => firstGrapheme(part).toUpperCase())
      .join('') || '?'
  );
}

export const clientId = (prefix = 'tmp') => `${prefix}_${Math.random().toString(36).slice(2, 10)}`;

// One segmenter for the page: constructing Intl.Segmenter per call is
// needless work on list renders. Older engines without it fall back to
// code points, which still never splits a surrogate pair.
const graphemes = typeof Intl !== 'undefined' && Intl.Segmenter
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

/**
 * Cut text to at most `max` UTF-16 units, ellipsis included, without
 * splitting what a reader sees as one character: a raw slice() left a
 * lone surrogate half of a flag emoji on screen (rendered as �),
 * stripped the matra off a Devanagari akshar (कि -> क), and could end
 * on a dangling ZWJ. A cluster that does not fit whole is dropped.
 */
function firstGrapheme(part) {
  if (!part) return '';
  if (graphemes) return graphemes.segment(part)[Symbol.iterator]().next().value?.segment ?? '';
  return [...part][0] ?? '';
}

function graphemePrefix(line, budget) {
  let shown = '';
  // Iterate lazily and stop at the budget: a huge payload must not be
  // segmented whole just to show its first line. String iteration (the
  // fallback) yields code points, so it is lazy in the same way.
  const parts = graphemes
    ? (function* () { for (const part of graphemes.segment(line)) yield part.segment; })()
    : line;
  for (const segment of parts) {
    if (shown.length + segment.length > budget) break;
    shown += segment;
  }
  return shown;
}

/**
 * Largest grapheme boundary at or before `index` (a UTF-16 offset): a
 * reveal cut inside a long unbroken token (URL, emoji run) landed
 * mid-cluster and flashed a lone surrogate / dangling ZWJ on screen.
 * `containing()` finds the cluster natively without segmenting the
 * whole reply on every animation frame.
 */
export function graphemeCut(text, index) {
  const line = typeof text === 'string' ? text : String(text ?? '');
  const at = Math.floor(index);
  if (!Number.isFinite(at) || at <= 0) return 0;
  if (at >= line.length) return line.length;
  if (graphemes) {
    const segments = graphemes.segment(line);
    if (typeof segments.containing === 'function') {
      const part = segments.containing(at - 1);
      const end = part.index + part.segment.length;
      return end <= at ? end : part.index;
    }
    return graphemePrefix(line, at).length;
  }
  // No Segmenter: at least never split a surrogate pair.
  const code = line.charCodeAt(at - 1);
  return code >= 0xd800 && code <= 0xdbff ? at - 1 : at;
}

export function truncateText(text, max) {
  const line = typeof text === 'string' ? text : String(text ?? '');
  if (max === Infinity) return line;
  const limit = Math.floor(max);
  if (!Number.isFinite(limit) || limit <= 0) return '';
  if (line.length <= limit) return line;
  return `${graphemePrefix(line, limit - 1).trimEnd()}…`; // room for the ellipsis
}

/**
 * Cap data (not display) text to at most `max` UTF-16 units with no
 * ellipsis and no split grapheme: a raw slice(0, 120) on an avatar
 * label, a War Room asset or a reported voice name could store/send a
 * lone surrogate half of a flag emoji or strip a Devanagari matra.
 * A cluster that does not fit whole is dropped.
 */
export function capText(text, max) {
  const line = typeof text === 'string' ? text : String(text ?? '');
  if (max === Infinity) return line;
  const limit = Math.floor(max);
  if (!Number.isFinite(limit) || limit <= 0) return '';
  if (line.length <= limit) return line;
  return graphemePrefix(line, limit);
}

/**
 * Download file-name slug for a label in any language: the old
 * [^a-z0-9] slug stripped every Hindi letter (किताब में XSS मिला
 * downloaded as xss.md, pure Hindi as the fallback) and threw on a
 * missing label. Letters/marks/numbers of every script stay — marks
 * are the matra/virama of the word — everything else becomes one
 * hyphen; stray leading marks drop; the cap is grapheme-safe.
 */
export function fileSlug(text, fallback = 'file') {
  const slug = (typeof text === 'string' ? text : '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    .replace(/^[\p{M}-]+/u, '')
    .replace(/-+$/, '');
  return capText(slug, 80).replace(/-+$/, '') || fallback;
}
