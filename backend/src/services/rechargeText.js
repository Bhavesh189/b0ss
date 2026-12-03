/**
 * Local language detection + the predefined recharge message.
 *
 * No AI is involved: Unicode script ranges pick the script, then the small
 * franc-min trigram model (offline, ~80 languages) picks the language inside
 * that script. Hinglish (Hindi in Latin letters) is caught by the word list in
 * language.js before franc runs, because franc would call it "English".
 */
import { franc } from 'franc-min';
import { RECHARGE_MESSAGES } from '../config/rechargeMessages.js';
import { detectLanguage } from './language.js';

// ISO 639-3 (franc) -> key in RECHARGE_MESSAGES.
const ISO3 = {
  eng: 'en', spa: 'es', por: 'pt', fra: 'fr', deu: 'de', ita: 'it', nld: 'nl', cat: 'ca', ron: 'ro',
  pol: 'pl', ces: 'cs', slk: 'sk', hun: 'hu', slv: 'sl', hrv: 'hr', bos: 'bs', srp: 'sr', mkd: 'mk', bul: 'bg',
  rus: 'ru', ukr: 'uk', bel: 'be', kaz: 'kk', uzn: 'uz', uzb: 'uz', azj: 'az', aze: 'az', tur: 'tr', tuk: 'tr',
  swe: 'sv', nob: 'no', nno: 'no', dan: 'da', fin: 'fi', est: 'et', lvs: 'lv', lav: 'lv', lit: 'lt',
  ell: 'el', als: 'sq', sqi: 'sq', hye: 'hy', kat: 'ka', heb: 'he', ydd: 'yi',
  arb: 'ar', ara: 'ar', ary: 'ar', arz: 'ar', urd: 'ur', pes: 'fa', fas: 'fa', prs: 'fa', pbu: 'ps', pus: 'ps', snd: 'sd', ckb: 'ckb', uig: 'ug', kmr: 'ku',
  hin: 'hi', mar: 'mr', npi: 'ne', nep: 'ne', san: 'sa', mai: 'mai', bho: 'bho', kok: 'kok', gom: 'kok', ben: 'bn', asm: 'as',
  pan: 'pa', guj: 'gu', ory: 'or', tam: 'ta', tel: 'te', kan: 'kn', mal: 'ml', sin: 'si',
  cmn: 'zh', zho: 'zh', jpn: 'ja', kor: 'ko', vie: 'vi', tha: 'th', lao: 'lo', khm: 'km', mya: 'my', khk: 'mn', mon: 'mn',
  ind: 'id', zlm: 'ms', zsm: 'ms', msa: 'ms', jav: 'jv', sun: 'su', tgl: 'tl', fil: 'tl', ceb: 'ceb',
  swh: 'sw', swa: 'sw', amh: 'am', tir: 'ti', gaz: 'om', orm: 'om', som: 'so', hau: 'ha', yor: 'yo', ibo: 'ig',
  zul: 'zu', xho: 'xh', afr: 'af', kin: 'rw', plt: 'mg', mlg: 'mg', hat: 'ht',
};

// Script ranges; `pick` narrows franc to the languages written in that script.
const SCRIPTS = [
  { re: /[\u1C50-\u1C7F]/g, code: 'sat' }, // Ol Chiki
  { re: /[\uABC0-\uABFF]/g, code: 'mni' }, // Meitei Mayek
  { re: /[\u0900-\u097F]/g, code: 'hi', pick: ['hin', 'mar', 'npi'] },
  { re: /[\u0980-\u09FF]/g, code: 'bn', pick: ['ben', 'asm'] },
  { re: /[\u0A00-\u0A7F]/g, code: 'pa' },
  { re: /[\u0A80-\u0AFF]/g, code: 'gu' },
  { re: /[\u0B00-\u0B7F]/g, code: 'or' },
  { re: /[\u0B80-\u0BFF]/g, code: 'ta' },
  { re: /[\u0C00-\u0C7F]/g, code: 'te' },
  { re: /[\u0C80-\u0CFF]/g, code: 'kn' },
  { re: /[\u0D00-\u0D7F]/g, code: 'ml' },
  { re: /[\u0D80-\u0DFF]/g, code: 'si' },
  { re: /[\u0E00-\u0E7F]/g, code: 'th' },
  { re: /[\u0E80-\u0EFF]/g, code: 'lo' },
  { re: /[\u1780-\u17FF]/g, code: 'km' },
  { re: /[\u1000-\u109F]/g, code: 'my' },
  { re: /[\u10A0-\u10FF]/g, code: 'ka' },
  { re: /[\u0530-\u058F]/g, code: 'hy' },
  { re: /[\u1200-\u137F]/g, code: 'am', pick: ['amh', 'tir'] },
  { re: /[\u0590-\u05FF]/g, code: 'he', pick: ['heb', 'ydd'] },
  { re: /[\u0600-\u06FF\u0750-\u077F]/g, code: 'ar', pick: ['arb', 'urd', 'pes', 'pbu', 'snd', 'ckb', 'uig'] },
  { re: /[\uAC00-\uD7AF\u1100-\u11FF]/g, code: 'ko' },
  { re: /[\u3040-\u30FF]/g, code: 'ja' },
  { re: /[\u4E00-\u9FFF]/g, code: 'zh' },
  { re: /[\u0370-\u03FF]/g, code: 'el' },
  { re: /[\u0400-\u04FF]/g, code: 'ru', pick: ['rus', 'ukr', 'bel', 'bul', 'srp', 'mkd', 'kaz', 'khk'] },
];

// Characters that only appear in Traditional Chinese (a few very common ones).
const TRADITIONAL = /[們這個來說時會為過還對開關麼請費錢儲值帳號訊]/;
// Urdu-only letters (ٹ ڈ ڑ ں ے ھ) vs. Persian-only (پ چ ژ گ are shared with Urdu, so check Urdu first).
const URDU = /[\u0679\u0688\u0691\u06BA\u06D2\u06BE]/;

/** Cyrillic languages told apart by letters only they use. */
function cyrillicHint(s) {
  if (/[ўЎ]/.test(s)) return 'be';
  if (/[іїєґІЇЄҐ]/.test(s)) return 'uk';
  if (/[әғқңұһӘҒҚҢҰҺ]/.test(s)) return 'kk';
  if (/[өүӨҮ]/.test(s)) return 'mn';
  if (/[ѓќѕЃЌЅ]/.test(s)) return 'mk';
  if (/[ђћџЂЋЏ]/.test(s)) return 'sr';
  if (/[ыэёЫЭЁ]/.test(s)) return 'ru';
  return null;
}

/** Best key in RECHARGE_MESSAGES for a piece of user text, or null when unsure. */
export function detectUserLanguage(text) {
  const s = String(text ?? '').trim().slice(0, 2000);
  if (!s) return null;
  const counts = SCRIPTS.map((sc) => ({ sc, n: s.match(sc.re)?.length ?? 0 })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
  const latin = s.match(/[A-Za-z\u00C0-\u024F]/g)?.length ?? 0;
  const top = counts[0];
  if (top && top.n >= Math.max(2, latin / 2)) {
    const { sc } = top;
    if (sc.code === 'zh') return counts.some((c) => c.sc.code === 'ja') ? 'ja' : TRADITIONAL.test(s) ? 'zh-Hant' : 'zh';
    if (sc.code === 'ar' && URDU.test(s)) return 'ur';
    if (sc.code === 'ru') {
      const letter = cyrillicHint(s);
      if (letter) return letter;
    }
    // Inside one script, franc needs a real sentence; short text keeps the main language.
    if (sc.pick && s.length >= 40) {
      const guess = ISO3[franc(s, { only: sc.pick, minLength: 10 })];
      if (guess && RECHARGE_MESSAGES[guess]) return guess;
    }
    return RECHARGE_MESSAGES[sc.code] ? sc.code : null;
  }
  // Latin script: Hinglish first (franc can't tell it from English).
  const local = detectLanguage(s);
  if (local?.code === 'hinglish') return 'hinglish';
  if (s.length < 12) return local?.code === 'en' ? 'en' : null;
  const guess = ISO3[franc(s, { minLength: 10 })];
  if (guess && RECHARGE_MESSAGES[guess]) return guess;
  return local?.code === 'en' ? 'en' : null;
}

/** The predefined message: { language, dir, text }. English when the language is unknown. */
export function rechargeMessage(language, variant = 'free') {
  const key = RECHARGE_MESSAGES[language] ? language : 'en';
  const row = RECHARGE_MESSAGES[key];
  if (variant === 'google') {
    // Only English, Hindi and Hinglish carry a Google variant; the rest fall
    // back to the English one (still a predefined, zero-token message).
    if (row.google) return { language: key, dir: row.dir, text: row.google };
    const en = RECHARGE_MESSAGES.en;
    return { language: 'en', dir: en.dir, text: en.google };
  }
  return { language: key, dir: row.dir, text: variant === 'balance' ? row.balance : row.free };
}

// ---- one language from the recent conversation (Bhavesh 2026-12-03 21:15) ----
// One short message is not enough: "Go into dark mod" read as Italian and the
// predefined recharge text came out in Italian for a Hinglish speaker. Now the
// language is a weighted vote over the user's last messages plus the saved one.

const EN_WORDS = new Set(
  ('the a an and or but if is are was were be been am i you he she it we they me my your our their this that these those ' +
    'to of in on at for with from by into onto up down out over about as so not no yes do does did done can could will would ' +
    'should shall may might must have has had go get got make made give take see look find check scan show tell please now ' +
    'what why how when where who which there here all any some more most other new good bad ok okay hi hello thanks thank ' +
    'just only also very really then than too again still mode dark light theme name call hunt bug report site target').split(' '),
);
const COMMON = new Set(['en', 'hinglish', 'hi']);
const latinWords = (s) => s.toLowerCase().match(/[a-z\u00C0-\u024F']+/g) ?? [];

/** The language of ONE message, or null when it's too short or unclear to count. */
export function voteFor(text) {
  const s = String(text ?? '').trim().slice(0, 2000);
  if (!s) return null;
  const nonLatin = s.match(/[^\u0000-\u024F\s\d\p{P}\p{S}]/gu)?.length ?? 0;
  const latin = s.match(/[A-Za-z\u00C0-\u024F]/g)?.length ?? 0;
  // Other scripts (Devanagari, Arabic, CJK…) are reliable even when short
  if (nonLatin >= 3 && nonLatin >= latin / 2) return detectUserLanguage(s);
  const words = latinWords(s);
  if (words.length < 4) return null; // "k", "ok bro", typos: never decide from these
  if (detectLanguage(s)?.code === 'hinglish') return 'hinglish';
  const english = words.filter((w) => EN_WORDS.has(w)).length;
  if (english / words.length >= 0.3) return 'en';
  // A real sentence in another Latin language (Italian, Spanish…)
  if (words.length >= 5 && s.length >= 25) {
    const guess = ISO3[franc(s, { minLength: 20 })];
    if (guess && RECHARGE_MESSAGES[guess]) return guess;
  }
  return null;
}

/**
 * The user's language: `recent` = their latest messages, NEWEST FIRST
 * (including the one just sent); `saved` = user.language. Hinglish stays
 * Hinglish (Latin), Devanagari is Hindi; an uncommon language only wins when
 * at least two recent messages are clearly written in it. Default English.
 */
export function chooseUserLanguage(recent = [], saved = null) {
  // A real sentence in another SCRIPT (Devanagari, Arabic, CJK…) is unambiguous:
  // the newest one wins at once, like a person switching language mid-chat.
  const newest = String(recent[0] ?? '');
  const scriptChars = newest.match(/[^\u0000-\u024F\s\d\p{P}\p{S}]/gu)?.length ?? 0;
  if (scriptChars >= 8) {
    const code = voteFor(newest);
    if (code) return code;
  }
  const scores = new Map();
  const counts = new Map();
  recent.slice(0, 10).forEach((text, i) => {
    const code = voteFor(text);
    if (!code) return;
    scores.set(code, (scores.get(code) ?? 0) + 0.85 ** i);
    counts.set(code, (counts.get(code) ?? 0) + 1);
  });
  const savedKey = saved && RECHARGE_MESSAGES[saved] ? saved : null;
  // The saved language helps, but an uncommon saved one (maybe a bad old guess) counts less
  if (savedKey) scores.set(savedKey, (scores.get(savedKey) ?? 0) + (COMMON.has(savedKey) || nonLatinLanguage(savedKey) ? 0.9 : 0.4));
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  for (const [code] of ranked) {
    if (COMMON.has(code) || nonLatinLanguage(code)) return code;
    if ((counts.get(code) ?? 0) >= 2) return code;
  }
  return 'en';
}

function nonLatinLanguage(code) {
  return !['en', 'hinglish', 'it', 'es', 'fr', 'de', 'pt', 'nl', 'sv', 'no', 'da', 'fi', 'pl', 'cs', 'sk', 'sl', 'hr', 'bs', 'ro', 'hu', 'tr', 'id', 'ms', 'tl', 'vi', 'sw', 'af', 'sq', 'et', 'lv', 'lt', 'is', 'ga', 'cy', 'eu', 'ca', 'gl', 'mt', 'uz', 'az', 'ha', 'yo', 'ig', 'zu', 'xh', 'so', 'jv', 'su', 'mg', 'eo', 'la'].includes(code);
}
