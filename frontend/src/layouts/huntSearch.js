/*
  Sidebar hunt search matching. The old inline check was a raw
  title.toLowerCase().includes(query), which hid hunts that were right
  there: a Hindi title stored with क़ as one code point never matched
  the same word typed decomposed (क + nukta), "cafe" never found
  "Café", words typed in a different order never matched, and a junk
  non-string title from the API threw and took the sidebar down.

  fold() puts both sides in one comparable form: NFKD (composed and
  decomposed spellings meet, ﬁ/fullwidth unfold), Latin accents dropped
  (é -> e, İ -> i) — but only marks on a Latin base: Devanagari matras
  are vowels, not accents, so किताब must never fold to कतब. Then
  lowercase. A multi-word query matches when every word appears,
  in any order, the way people actually search.
*/

const MARK = /\p{M}/u;
const LATIN = /\p{Script=Latin}/u;

function fold(text) {
  let out = '';
  let lastBaseLatin = false;
  for (const ch of text.normalize('NFKD')) {
    if (MARK.test(ch)) {
      if (!lastBaseLatin) out += ch;
      continue;
    }
    out += ch;
    lastBaseLatin = LATIN.test(ch);
  }
  return out.toLowerCase();
}

/** Does this hunt title match the sidebar search query? Junk never throws. */
export function matchesHuntSearch(title, query) {
  const words = (typeof query === 'string' ? fold(query) : '').split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  if (typeof title !== 'string' || !title) return false;
  const folded = fold(title);
  return words.every((word) => folded.includes(word));
}
