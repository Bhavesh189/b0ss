/**
 * Text that is good to SAY out loud. The caption and the saved transcript keep
 * the full reply (links, code, formatting); only the voice gets this version.
 *
 *  - links / emails  -> "I've put the link in the chat" (in the reply's language)
 *  - code blocks     -> "the code is in the chat"
 *  - markdown marks, bullets, emojis and stray symbols are dropped
 *  - inline `code` keeps its words, without the backticks
 *
 * Copy of backend/src/services/speakable.js (keep both in sync): the browser
 * voice and the on-device voice use this one, the server voice that one.
 */

// Null-prototype inner maps: lang can be a stored/API value, so
// "constructor" must miss and fall back, never resolve to a native
// function that then gets spoken aloud.
const PHRASES = {
  link: Object.assign(Object.create(null), { en: "I've put the link in the chat", hinglish: 'link chat mein bhej diya', hi: 'लिंक चैट में भेज दिया' }),
  code: Object.assign(Object.create(null), { en: 'the code is in the chat', hinglish: 'code chat mein hai', hi: 'कोड चैट में है' }),
};

const phrase = (kind, lang) => PHRASES[kind][lang] ?? PHRASES[kind][lang === 'hi' ? 'hi' : 'en'];

/**
 * Pronunciation rules for EVERY spoken line (any language, any voice).
 * Captions and chat text never change; only what the voice says.
 *   1. The name: B0SS / B-0-S-S / B 0 S S / BOSS -> "Boss" (never spelled out).
 *   2. The digit 0 (and Devanagari ०) is always "zero", never "shunya"/"शून्य",
 *      also inside numbers and IDs: "2026" -> "2 zero 26". In a Hindi
 *      (Devanagari) line it is written "ज़ीरो" so the voice says zero.
 * Rule 1 runs first, so the zero in "B0SS" never becomes "B zero SS".
 */
const NAME_RE = /(?<![\p{L}\p{N}])B[\s.-]?[0O\u0966][\s.-]?S[\s.-]?S(?![\p{L}\p{N}])/giu;
const DEVANAGARI_RE = /[\u0900-\u097F]/;

export function pronounce(text, lang = 'en') {
  let s = String(text ?? '');
  if (!s) return s;
  s = s.replace(NAME_RE, 'Boss');
  const zero = lang === 'hi' || DEVANAGARI_RE.test(s) ? 'ज़ीरो' : 'zero';
  // A space only where the zero touches another digit or letter: "10.0.0.1" -> "1 zero.zero.zero.1"
  const word = /[\p{L}\p{N}]/u;
  s = s.replace(/[0\u0966]/g, (_, at, all) => `${at > 0 && word.test(all[at - 1]) ? ' ' : ''}${zero}${at + 1 < all.length && word.test(all[at + 1]) ? ' ' : ''}`);
  return s.replace(/[ \t]{2,}/g, ' ').trim();
}

export function speakable(text, lang = 'en') {
  let s = String(text ?? '');
  if (!s.trim()) return '';
  let saidLink = false;
  let saidCode = false;
  // fenced code blocks
  s = s.replace(/```[\s\S]*?(```|$)/g, () => {
    if (saidCode) return ' ';
    saidCode = true;
    return ` ${phrase('code', lang)}. `;
  });
  // markdown images ![alt](url) -> alt text only (never the URL)
  s = s.replace(/!\[([^\]]{0,80})\]\((?:https?:\/\/|www\.)[^)\s]+\)/g, '$1');
  // markdown links [label](url) -> label
  s = s.replace(/\[([^\]]{1,80})\]\((?:https?:\/\/|www\.)[^)\s]+\)/g, '$1');
  // bare URLs, www. hosts and emails
  s = s.replace(/\b(?:https?:\/\/|www\.)[^\s<>()]+|\b[\w.+-]+@[\w-]+\.[\w.]+\b/gi, () => {
    if (saidLink) return ' ';
    saidLink = true;
    return ` ${phrase('link', lang)} `;
  });
  s = s
    .replace(/`([^`]{1,60})`/g, '$1') // inline code: keep the words
    .replace(/`[^`]*`/g, ' ')
    .replace(/^\s*\|?[\s:|-]+\|\s*$/gm, '') // table separator rows |---|---|
    .replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, '') // horizontal rules
    .replace(/^\s{0,3}#{1,6}\s+/gm, '') // headings
    .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/gm, '') // list markers
    .replace(/^\s*>\s?/gm, '') // quotes
    .replace(/(\*\*|__|~~)(.*?)\1/g, '$2') // bold / strike
    .replace(/(^|\s)[*_]([^*_\n]+)[*_](?=\s|[.,!?]|$)/g, '$1$2') // italics
    .replace(/\|/g, ', ') // table pipes
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '') // emoji
    .replace(/[<>{}[\]\\^~=#*_`|]/g, ' ') // leftover symbols
    .replace(/\s*\n+\s*/g, '. ')
    .replace(/([:;,])\s*\.\s/g, '$1 ') // "word:. next" -> "word: next"
    .replace(/(\s*[.!?।]\s*){2,}/g, (m) => `${m.trim()[0]} `)
    .replace(/\s+([,.!?।])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return pronounce(s, lang);
}

/**
 * Splits a reply into sentences to speak one by one (short natural pauses in
 * between). Long sentences are cut at commas so no chunk runs on.
 */
export function speechChunks(text, maxLen = 220) {
  const parts = String(text ?? '')
    .split(/(?<=[.!?।])\s+/u)
    .map((p) => p.trim())
    .filter(Boolean);
  const out = [];
  for (const p of parts) {
    if (p.length <= maxLen) {
      out.push(p);
      continue;
    }
    let cur = '';
    // commas first; a piece still too long is cut between words
    // A single unbroken token (long id, hash, compound word) longer than
    // maxLen must still be cut — TTS providers reject over-long chunks,
    // and one bad chunk must not silence the whole reply. Cut on code
    // points so a surrogate pair is never split in half.
    const hardSplit = (x) => {
      if (x.length <= maxLen) return [x];
      const chars = Array.from(x);
      const out = [];
      for (let i = 0; i < chars.length; i += maxLen) out.push(chars.slice(i, i + maxLen).join(''));
      return out;
    };
    const pieces = p.split(/(?<=[,;:])\s+/).flatMap((x) => (x.length <= maxLen ? [x] : x.split(/\s+/).flatMap(hardSplit)));
    for (const piece of pieces) {
      if (cur && (cur + ' ' + piece).length > maxLen) {
        out.push(cur);
        cur = piece;
      } else cur = cur ? `${cur} ${piece}` : piece;
    }
    if (cur) out.push(cur);
  }
  return out;
}
