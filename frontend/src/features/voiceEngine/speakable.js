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

const PHRASES = {
  link: { en: "I've put the link in the chat", hinglish: 'link chat mein bhej diya', hi: 'लिंक चैट में भेज दिया' },
  code: { en: 'the code is in the chat', hinglish: 'code chat mein hai', hi: 'कोड चैट में है' },
};

const phrase = (kind, lang) => PHRASES[kind][lang] ?? PHRASES[kind][lang === 'hi' ? 'hi' : 'en'];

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
  return s;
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
    const pieces = p.split(/(?<=[,;:])\s+/).flatMap((x) => (x.length <= maxLen ? [x] : x.split(/\s+/)));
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
