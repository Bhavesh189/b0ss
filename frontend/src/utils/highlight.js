/*
  highlight.js
  ---------------------------------------------------------------------------
  A deliberately tiny syntax highlighter for the file viewer: one regex pass
  that splits code into tokens { type, text } with type one of
  'comment' | 'string' | 'number' | 'keyword' | 'tag' | 'plain'.
  The viewer renders each token as a <span class="tok-…">, coloured from the
  theme variables (no library, no HTML strings, so nothing can be injected).

  Good enough to make reports, exploits and logs readable; not a parser.
  Joining every token's text always gives back the input exactly.
*/

const KEYWORDS = Object.assign(Object.create(null), {
  js: 'async await break case catch class const continue default delete do else export extends false finally for from function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while yield',
  py: 'and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield self',
  sh: 'if then else elif fi for while do done case esac in function return export local echo exit true false',
  c: 'break case catch class const continue default do else enum extends false final finally for func function go if implements import interface let match mut new nil null package private protected public return self static struct super switch this throw true try type var void while fn impl pub use',
  sql: 'select from where and or not insert into values update set delete create table drop alter join left right inner outer on group by order having limit as null is in like union distinct',
  json: 'true false null',
  css: 'important',
  markup: '',
});

/*
  Worst case: an unterminated block comment or escaped-quote string makes
  every opener rescan to end of file (quadratic) — at the viewer's 200k
  cap that froze the tab for seconds on a crafted evidence file. Small
  files keep the exact unbounded pass (worst case there is milliseconds);
  larger files bound how far one comment/string token may scan, so total
  work stays near-linear. A comment/string longer than the bound in a big
  file just loses its colour partway; tokens still round-trip exactly.
  Line comments need no bound: the first one consumes to end of line.
*/
const EXACT_MAX_CHARS = 8192;
const BOUNDED_TOKEN_CHARS = 500;

function commentPattern(lang, bounded) {
  const span = bounded ? String.raw`[\s\S]{0,${BOUNDED_TOKEN_CHARS}}?` : String.raw`[\s\S]*?`;
  switch (lang) {
    case 'js':
    case 'c': return String.raw`\/\/[^\n]*|\/\*${span}\*\/`;
    case 'css': return String.raw`\/\*${span}\*\/`;
    case 'py':
    case 'sh': return String.raw`#[^\n]*`;
    case 'sql': return String.raw`--[^\n]*|\/\*${span}\*\/`;
    case 'markup': return String.raw`<!--${span}-->`;
    default: return null; // json: no comments
  }
}

function stringPattern(bounded) {
  const rep = bounded ? `{0,${BOUNDED_TOKEN_CHARS}}` : '*';
  return String.raw`"(?:[^"\\\n]|\\.)${rep}"|'(?:[^'\\\n]|\\.)${rep}'|\x60(?:[^\x60\\]|\\.)${rep}\x60`;
}

const NUMBER = String.raw`\b(?:0x[\da-fA-F]+|\d+(?:\.\d+)?)\b`;
const WORD = String.raw`[A-Za-z_$][\w$]*`;
const TAG = String.raw`<\/?[A-Za-z][\w:-]*|\/?>`;

const cache = new Map();
function patternFor(lang, bounded) {
  const key = bounded ? `${lang}:bounded` : lang;
  if (!cache.has(key)) {
    const comment = commentPattern(lang, bounded);
    const parts = [];
    if (comment) parts.push(`(${comment})`);
    else parts.push('((?!))'); // never matches; keeps the group numbers stable
    parts.push(`(${stringPattern(bounded)})`, `(${NUMBER})`, lang === 'markup' ? `(${TAG})` : '((?!))', `(${WORD})`);
    const words = new Set((KEYWORDS[lang] ?? '').split(' ').filter(Boolean));
    cache.set(key, { re: new RegExp(parts.join('|'), 'g'), words, caseless: lang === 'sql' });
  }
  return cache.get(key);
}

/**
 * @param {string} code
 * @param {string} lang  key from fileKinds.languageOf (js, py, sh, c, sql, json, css, markup)
 * @returns {{ type: string, text: string }[]}
 */
export function highlight(code, lang) {
  const text = String(code ?? '');
  if (!lang || !(lang in KEYWORDS)) return text ? [{ type: 'plain', text }] : [];
  const { re, words, caseless } = patternFor(lang, text.length > EXACT_MAX_CHARS);
  const out = [];
  const push = (type, value) => {
    if (!value) return;
    const last = out[out.length - 1];
    if (last && last.type === type) last.text += value;
    else out.push({ type, text: value });
  };
  re.lastIndex = 0;
  let at = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[0] === '') {
      re.lastIndex += 1; // never loop on an empty match
      continue;
    }
    push('plain', text.slice(at, m.index));
    if (m[1]) push('comment', m[0]);
    else if (m[2]) push(lang === 'json' && /^\s*:/.test(text.slice(m.index + m[0].length)) ? 'keyword' : 'string', m[0]);
    else if (m[3]) push('number', m[0]);
    else if (m[4]) push('tag', m[0]);
    else push(words.has(caseless ? m[0].toLowerCase() : m[0]) ? 'keyword' : 'plain', m[0]);
    at = m.index + m[0].length;
  }
  push('plain', text.slice(at));
  return out;
}
