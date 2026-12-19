/**
 * Reply-language detection.
 *
 * B0SS answers in the language and script the user is using right now,
 * switching whenever they switch: Hindi (Devanagari) → Hindi, Hinglish (Hindi
 * in Roman script) → Hinglish, English → English, other scripts → that
 * language. The saved "reply language" setting is only the fallback for
 * messages too short or ambiguous to tell ("ok", "👍").
 */

const SCRIPTS = [
  { code: 'hi', name: 'Hindi (Devanagari script)', re: /[\u0900-\u097F]/g },
  { code: 'bn', name: 'Bengali', re: /[\u0980-\u09FF]/g },
  { code: 'pa', name: 'Punjabi (Gurmukhi)', re: /[\u0A00-\u0A7F]/g },
  { code: 'gu', name: 'Gujarati', re: /[\u0A80-\u0AFF]/g },
  { code: 'ta', name: 'Tamil', re: /[\u0B80-\u0BFF]/g },
  { code: 'te', name: 'Telugu', re: /[\u0C00-\u0C7F]/g },
  { code: 'kn', name: 'Kannada', re: /[\u0C80-\u0CFF]/g },
  { code: 'ml', name: 'Malayalam', re: /[\u0D00-\u0D7F]/g },
  { code: 'ur', name: 'Urdu / Arabic script', re: /[\u0600-\u06FF]/g },
  { code: 'ru', name: 'Russian (Cyrillic)', re: /[\u0400-\u04FF]/g },
  // Kana before Han: kanji are shared with Chinese, so a normal Japanese
  // sentence (kanji + kana) hit the Chinese rule first and was answered in
  // Chinese. Hiragana/katakana (incl. halfwidth) occur only in Japanese,
  // so their presence decides; pure-Han text still reads as Chinese.
  { code: 'ja', name: 'Japanese', re: /[\u3040-\u30FF\uFF66-\uFF9D]/g },
  { code: 'zh', name: 'Chinese', re: /[\u4E00-\u9FFF]/g },
  { code: 'ko', name: 'Korean', re: /[\uAC00-\uD7AF]/g },
];

// Common Hindi words written in Roman script. Two or more hits (or one in a
// very short message) marks the message as Hinglish.
// Hindi words that are NOT also common English words ("to", "me", "do", "main"
// and "band" are left out on purpose, or "do it to me" would read as Hinglish).
const HINGLISH_WORDS = new Set(
  ('hai hain tha thi kya kyu kyun kaise kaisa kaisi kab kahan kaha kitna kitne kuch koi nahi nahin haan ' +
    'mera meri mere tera teri tere tum aap hum mai mujhe tujhe humko apna apni ' +
    'karo kar karna karke kardo karde dena diya liya lena raha rahi rahe hoga hogi ' +
    'bhai yaar accha acha theek thik sahi abhi phir fir aur bhi toh sab kaam baat bata batao bolo dekh dekho ' +
    'chahiye chalo wala wali wale matlab samjha samajh pata aaj jaldi zara thoda bahut bohot ek baar ' +
    'kaat khatam rakh rakho gaya gayi hua hui ke ki ka ko se mein ' +
    // Common spellings people actually type ("mene bola ... bolio muje")
    'mene maine muje mujhko muze hu hoon hun bola boli bolio boliyo bolna bol diyo dijiye kijiye krna kro kr ' +
    'naam kyunki lekin isko usko iska uska inka unka yeh woh wahi kal parso bhej bhejo chahta chahti pehle baad ' +
    'jaise waise kab tak mat dikha dikhao sun suno samjhao kaha kaho').split(' '),
);
// One of these alone is enough in a short message ("theek hai", "nahi").
const STRONG_HINDI = new Set('hai hain nahi nahin haan kya kyu kyun kaise accha acha theek thik bhai yaar bolo batao chahiye kaat karo kardo mujhe muje mene maine bolio'.split(' '));

// Dictionary lookups keyed by stored/Whisper values must not resolve
// through Object.prototype ("constructor" made the code a function).
const own = (obj, key) => (Object.hasOwn(obj, key) ? obj[key] : undefined);

const NAMES = { en: 'English', hi: 'Hindi (Devanagari script)', hinglish: 'Hinglish (Hindi in Roman script, casual)' };

/** Returns { code, name } for the message, or null when it can't tell. */
export function detectLanguage(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  const words = s.toLowerCase().match(/[a-z']+/g) ?? [];
  // A script must be a real share of the message, not just present: two
  // Devanagari characters used to flip a whole English sentence that
  // merely quoted a Hindi word ("Explain what नमस्ते means…") into a
  // Hindi reply. Kana still decides Japanese over shared kanji, so a
  // qualifying kana count wins before the dominant-script pick.
  const counted = SCRIPTS.map((script) => ({ ...script, hits: s.match(script.re)?.length ?? 0 }));
  const qualifies = (hits) => hits >= 2 || (hits >= 1 && s.length <= 4);
  // Japanese counts kana + kanji together, so it beats the Chinese rule
  // on shared kanji but not a dominant other script quoting a Japanese
  // word. A script with no qualifying kana is not Japanese at all.
  const hanHits = counted.find((script) => script.code === 'zh').hits;
  const candidate = counted
    .map((script) => ({ ...script, weight: script.code === 'ja' ? script.hits + hanHits : script.hits }))
    .filter((script) => qualifies(script.hits))
    .sort((a, b) => b.weight - a.weight)[0];
  if (candidate) {
    // Words carrying the script (Japanese words may be kanji + kana in
    // one token) against Latin words: at least ~a third of the message
    // being in the script means the user is writing in it, English tech
    // terms and URLs mixed in included. Below that it is a quotation
    // inside a Roman-script message, which the rules below judge.
    const tokenRe = candidate.code === 'ja' ? /[\u3040-\u30FF\u4E00-\u9FFF\uFF66-\uFF9D]/ : new RegExp(candidate.re.source);
    const scriptWords = s.split(/\s+/).filter((token) => tokenRe.test(token)).length;
    if (scriptWords * 10 >= (scriptWords + words.length) * 3) return { code: candidate.code, name: candidate.name };
  }
  if (!words.length) return null;
  const hindiHits = words.filter((w) => HINGLISH_WORDS.has(w)).length;
  const strong = words.some((w) => STRONG_HINDI.has(w));
  if (hindiHits >= 2 || (strong && words.length <= 4)) {
    return { code: 'hinglish', name: NAMES.hinglish };
  }
  // Too short to judge ("ok", "yes"): let the caller fall back.
  if (words.length < 2) return null;
  return { code: 'en', name: NAMES.en };
}

/** Language for a reply: detected from the user's text, else the saved setting. */
export function replyLanguageFor(text, fallbackSetting = 'en') {
  return detectLanguage(text) ?? { code: fallbackSetting, name: own(NAMES, fallbackSetting) ?? NAMES.en };
}

/** Whisper's reported language name -> ISO code (the names it actually returns). */
const STT_CODE_OF_NAME = {
  english: 'en', hindi: 'hi', urdu: 'ur', spanish: 'es', french: 'fr', german: 'de', italian: 'it',
  portuguese: 'pt', russian: 'ru', arabic: 'ar', persian: 'fa', turkish: 'tr', bengali: 'bn',
  punjabi: 'pa', marathi: 'mr', gujarati: 'gu', tamil: 'ta', telugu: 'te', kannada: 'kn',
  malayalam: 'ml', nepali: 'ne', chinese: 'zh', japanese: 'ja', korean: 'ko',
};
/** A Whisper language name (or ISO code) -> ISO code, or null when unknown. */
export function sttLanguageCode(name) {
  const s = String(name ?? '').trim().toLowerCase();
  if (!s) return null;
  const named = own(STT_CODE_OF_NAME, s);
  if (named) return named;
  if (/^[a-z]{2,3}$/.test(s)) return s;
  return null;
}

/**
 * The language of ONE spoken turn (Bhavesh, 2026-12-07 17:56 IST): the
 * transcript of that turn rules first (script + words), then the language
 * Whisper itself detected for that turn's audio. Never the weighted vote
 * over earlier turns and never the saved language: a Hindi turn followed
 * by an English turn is answered in English, on that very turn.
 * Returns { code, name } or null when the turn says nothing usable (the
 * caller keeps the call's language so far for a genuinely ambiguous turn
 * like "ok"). Whisper reports Hinglish speech as 'hindi' with Latin text:
 * Latin script + 'hindi' is Hinglish, Devanagari + 'hindi' is Hindi.
 */
export function turnLanguageFor({ text, sttLanguage = null } = {}) {
  const fromText = detectLanguage(text);
  if (fromText) return fromText;
  const code = sttLanguageCode(sttLanguage);
  if (!code) return null;
  if (code === 'hi') {
    return /[\u0900-\u097F]/.test(String(text ?? ''))
      ? { code: 'hi', name: NAMES.hi }
      : { code: 'hinglish', name: NAMES.hinglish };
  }
  return { code, name: own(NAMES, code) ?? code };
}

/** Short call lines, in the caller's current language. */
const CALL_LINES = {
  checkIn: {
    en: 'Anything else? Otherwise I will hang up.',
    hinglish: 'Kuch aur batana hai? Nahi to main call kaat dunga.',
    hi: 'कुछ और बताना है? नहीं तो मैं कॉल काट दूँगा।',
  },
  idleBye: {
    en: 'Okay, ending the call now. Bye!',
    hinglish: 'Theek hai, call kaat raha hoon. Bye!',
    hi: 'ठीक है, कॉल काट रहा हूँ। बाय!',
  },
  bye: { en: 'Okay, bye!', hinglish: 'Theek hai, bye!', hi: 'ठीक है, बाय!' },
  mute: { en: 'Okay, muting your mic.', hinglish: 'Theek hai, aapka mic mute kar raha hoon.', hi: 'ठीक है, आपका माइक म्यूट कर रहा हूँ।' },
  unmute: { en: 'Your mic is back on.', hinglish: 'Aapka mic wapas on ho gaya.', hi: 'आपका माइक वापस ऑन हो गया।' },
  hold: { en: 'Okay, I am on hold. Say "resume" when you are ready.', hinglish: 'Theek hai, main hold pe hoon. Jab ready ho to "resume" bol dena.', hi: 'ठीक है, मैं होल्ड पर हूँ। जब तैयार हों तो "resume" बोल दीजिए।' },
  resume: { en: 'I am back. What were we saying?', hinglish: 'Wapas aa gaya. Kya baat ho rahi thi?', hi: 'मैं वापस आ गया। क्या बात हो रही थी?' },
  callbackFail: { en: 'Sorry, I could not set that call time. Please say it once more.', hinglish: 'Sorry, wo time set nahi ho paaya. Ek baar phir bol dijiye.', hi: 'माफ़ कीजिए, वो समय सेट नहीं हो पाया। एक बार फिर बोलिए।' },
};

export function callLine(kind, code) {
  const lines = own(CALL_LINES, kind);
  if (!lines) return '';
  return own(lines, code) ?? lines.en;
}
