/**
 * Deterministic voice-call commands (no LLM needed, so they work even when
 * the model call fails or is slow).
 *
 * Bhavesh, 2026-12-07: a call must work like a real phone call — "call kaat
 * de" hangs up, "5 baje call karna" / "10 minute baad call kar" makes B0SS
 * call back at that time. The LLM tools (end_call / mute_user in voice.js)
 * stay as a backup for phrasings this parser misses; this parser runs first
 * in respond(), so the common phrasings never wait on the model.
 *
 * Pure functions (no I/O): `parseVoiceCommand(text, { now })` returns null
 * or `{ kind, ... }`; `parseCallbackTime` / `formatCallbackTime` are
 * exported for tests and the confirmation line.
 */
import { callLine } from './language.js';

const DEVANAGARI_DIGITS = { '०': '0', '१': '1', '२': '2', '३': '3', '४': '4', '५': '5', '६': '6', '७': '7', '८': '8', '९': '9' };

/** Hindi number words people actually say for a time ("paanch baje", "das minute baad"). */
const HINDI_NUMBERS = Object.assign(Object.create(null), {
  ek: 1, do: 2, teen: 3, chaar: 4, char: 4, paanch: 5, panch: 5, chhe: 6, chah: 6,
  saat: 7, saath: 7, aath: 8, nau: 9, nauu: 9, das: 10, gyarah: 11, baarah: 12,
  pandrah: 15, bees: 20, pachchis: 25, tees: 30, paintees: 35, chalis: 40, paintalis: 45, pachaas: 50,
});

/** Lowercase, Devanagari digits -> ASCII, punctuation -> spaces, one space between words. */
export function normalizeCommand(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[०-९]/g, (d) => DEVANAGARI_DIGITS[d])
    // \p{M} (combining marks) must stay: without it Devanagari vowel signs
    // and the virama are stripped ("कॉल" -> "कल", "बाय" -> "बय") and no
    // Devanagari phrase can ever match.
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "paanch" / "5" at the start of the words -> { value, rest } or null. */
function readNumber(words) {
  if (!words.length) return null;
  if (/^\d+$/.test(words[0])) return { value: Number(words[0]), rest: words.slice(1) };
  const v = HINDI_NUMBERS[words[0]];
  if (v !== undefined) return { value: v, rest: words.slice(1) };
  return null;
}

/** The number just before position `at` ("in 10 minutes", "kal subah 9 baje"). */
function numberBefore(words, at) {
  for (let i = at - 1; i >= 0; i -= 1) {
    const n = readNumber([words[i]]);
    if (n) return n;
  }
  return null;
}

const DAYPART_HOUR = Object.assign(Object.create(null), { subah: [5, 11], dopahar: [12, 16], shaam: [17, 20], sham: [17, 20], raat: [21, 23] });
const IST = 'Asia/Kolkata';
/** IST is UTC+5:30, fixed: the user's clock time, whatever zone the server runs in. */
const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;

/** Wall-clock parts of a moment as the user (IST) sees them. */
function istParts(date) {
  const shifted = new Date(date.getTime() + IST_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(), // 0-based, like Date.UTC
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
  };
}

/** A moment from IST wall-clock parts (an overflowing day rolls into the next month: Date.UTC normalises). */
function fromISTParts({ year, month, day, hour, minute = 0 }) {
  return new Date(Date.UTC(year, month, day, hour, minute) - IST_OFFSET_MS);
}

/**
 * The time the user means by a callback phrase, or null when the text has
 * no time in it. `now` is the moment they said it.
 *
 * - "10 minute baad call kar" / "in 10 minutes call me" -> now + 10 min
 * - "aadhe ghante baad" -> now + 30 min; "2 ghante baad" -> now + 2 h
 * - "5 baje call karna" -> the next 5:00 (17:00 today when it is 12:48)
 * - "kal subah 9 baje" -> tomorrow 09:00; "shaam 5 baje" -> today 17:00
 * A bare hour with no daypart takes the next occurrence: today's AM if it
 * has not passed, else today's PM, else tomorrow's AM. The confirmation
 * line always states the exact time, so the user can correct a wrong guess.
 * Clock times are IST wall-clock times: the server runs in UTC, so the
 * local-time Date methods would have put "9 baje" at 09:00 UTC (14:30 IST)
 * — five and a half hours late (live, 2026-12-07).
 */
export function parseCallbackTime(text, now = new Date()) {
  const norm = normalizeCommand(text);
  if (!/\b(call|phone|ring|bulao|bulaana|bulana)\b/.test(norm)) return null;
  const words = norm.split(' ').filter(Boolean);
  const base = new Date(now.getTime());

  // Relative: "10 minute baad", "in 10 minutes", "aadhe ghante baad", "2 ghante baad".
  const hasBaad = /\b(baad|bad|mein|main|after|in)\b/.test(norm);
  const minAt = words.findIndex((w) => /^(minute|minutes|min|mint)$/.test(w));
  if (minAt > 0 && hasBaad) {
    const n = numberBefore(words, minAt);
    if (n && n.value >= 1 && n.value <= 60 * 24) return new Date(base.getTime() + n.value * 60_000);
  }
  const ghantaAt = words.findIndex((w) => /^(ghante|ghanta|hour|hours)$/.test(w));
  if (ghantaAt >= 0 && hasBaad) {
    if (/aadhe?\s+ghante?/.test(norm)) return new Date(base.getTime() + 30 * 60_000);
    const n = numberBefore(words, ghantaAt);
    if (n && n.value >= 1 && n.value <= 24) return new Date(base.getTime() + n.value * 3_600_000);
  }

  // Clock time: "5 baje", "9 baje subah", "kal 5 baje", "5 o'clock".
  const bajeAt = words.findIndex((w) => /^(baje|bajey|o'clock|oclock)$/.test(w));
  const ampmAt = words.findIndex((w) => w === 'am' || w === 'pm');
  const hourAt = bajeAt > 0 ? bajeAt - 1 : ampmAt > 0 ? ampmAt - 1 : -1;
  if (hourAt < 0) return null;
  const n = numberBefore(words, hourAt + 1);
  if (!n || n.value < 1 || n.value > 12) return null;
  let hour = n.value % 12;
  const daypart = Object.keys(DAYPART_HOUR).find((d) => words.includes(d));
  const tomorrow = /\b(kal|tomorrow|parso)\b/.test(norm);
  const isParso = /\bparso\b/.test(norm);
  if (words[ampmAt] === 'pm') hour += 12;
  else if (words[ampmAt] === 'am') hour = hour === 12 ? 0 : hour;
  else if (daypart === 'subah') hour = hour === 12 ? 0 : hour;
  else if (daypart === 'dopahar') hour += 12;
  else if (daypart === 'shaam' || daypart === 'sham') hour += 12;
  else if (daypart === 'raat') hour = hour === 12 ? 0 : hour + 12;
  // Bare hour: the next occurrence (today AM, else today PM, else tomorrow AM).
  const dayOffset = tomorrow ? (isParso ? 2 : 1) : 0;
  const p = istParts(base);
  if (daypart || words[ampmAt] || tomorrow) {
    let target = fromISTParts({ ...p, day: p.day + dayOffset, hour, minute: 0 });
    if (!tomorrow && target.getTime() <= base.getTime() + 30_000) {
      target = fromISTParts({ ...p, day: p.day + 1, hour, minute: 0 });
    }
    return target;
  }
  for (const candidate of [hour, hour + 12]) {
    const t = fromISTParts({ ...p, hour: candidate, minute: 0 });
    if (t.getTime() > base.getTime() + 30_000) return t;
  }
  return fromISTParts({ ...p, day: p.day + 1, hour, minute: 0 });
}

/** "aaj shaam 5:00 PM" / "tomorrow 11:00 AM" / "आज शाम 5:00 बजे" — always exact, so the user can correct it. */
export function formatCallbackTime(date, langCode = 'en', now = new Date()) {
  const d = new Date(date);
  const day = new Intl.DateTimeFormat('en-IN', { timeZone: IST, weekday: 'long' }).format(d);
  const time = new Intl.DateTimeFormat('en-IN', { timeZone: IST, hour: 'numeric', minute: '2-digit', hour12: true }).format(d).toUpperCase(); // "5:00 PM", not "5:00 pm"
  const sameDay = new Intl.DateTimeFormat('en-IN', { timeZone: IST, year: 'numeric', month: 'numeric', day: 'numeric' }).format(d) ===
    new Intl.DateTimeFormat('en-IN', { timeZone: IST, year: 'numeric', month: 'numeric', day: 'numeric' }).format(now);
  const tomorrow = new Date(now.getTime());
  tomorrow.setDate(tomorrow.getDate() + 1);
  const isTomorrow = new Intl.DateTimeFormat('en-IN', { timeZone: IST, year: 'numeric', month: 'numeric', day: 'numeric' }).format(d) ===
    new Intl.DateTimeFormat('en-IN', { timeZone: IST, year: 'numeric', month: 'numeric', day: 'numeric' }).format(tomorrow);
  if (langCode === 'hi') {
    const hindiTime = new Intl.DateTimeFormat('hi-IN', { timeZone: IST, hour: 'numeric', minute: '2-digit', hour12: true }).format(d);
    if (sameDay) return `आज ${hindiTime}`;
    if (isTomorrow) return `कल ${hindiTime}`;
    return `${day} ${hindiTime}`;
  }
  if (langCode === 'hinglish') {
    if (sameDay) return `aaj ${time}`;
    if (isTomorrow) return `kal ${time}`;
    return `${day} ${time}`;
  }
  if (sameDay) return `today at ${time}`;
  if (isTomorrow) return `tomorrow at ${time}`;
  return `${day} at ${time}`;
}

/** Confirmation line for a scheduled callback, in the user's language. */
export function callbackConfirmLine(date, langCode = 'en', now = new Date()) {
  const when = formatCallbackTime(date, langCode, now);
  if (langCode === 'hi') return `ठीक है, ${when} मैं आपको कॉल करूँगा।`;
  if (langCode === 'hinglish') return `Theek hai, ${when} main aapko call karunga.`;
  return `Okay, I'll call you ${when}.`;
}

const HAS = (norm, ...words) => words.some((w) => norm.includes(w));

/**
 * One spoken turn -> a command, or null (ordinary talk, let the LLM answer).
 * Checked in this order; a turn only matches when it reads as a command,
 * not when it merely mentions the words ("bye ke baad kya hota hai" is talk).
 */
export function parseVoiceCommand(text, { now = new Date() } = {}) {
  const norm = normalizeCommand(text);
  if (!norm) return null;
  const words = norm.split(' ').filter(Boolean);
  const short = words.length <= 12;
  // Negation guard: "call mat kaatna", "bye nahi bol raha", "mute mat
  // karo", "hold nahi karna" SAY the command words to refuse them.
  // A deterministic parser must never execute a negated command; the
  // LLM answers instead. ("unmute" is exempt: it contains no negation
  // word, it IS the opposite command.)
  const negated = /\b(nahi|nahin|mat|dont|don t|do not|never|nope)\b/.test(norm)
    || /(नहीं|मत)/.test(norm);
  if (negated && !/\bunmute\b/.test(norm)) return null;

  // Hang up: "call kaat de", "rakh de", "bye", "hang up" — the whole turn,
  // or a short turn built around one of those phrases. A turn that merely
  // mentions the words ("bye ke baad kya hota hai") is talk, not a hang-up.
  // Devanagari variants included (कॉल काट दो, रख दो, बाय, अलविदा).
  //
  // Object guard: "hunt band karo" / "scan khatam karo" stop the HUNT, not
  // the call — a stop-verb with a non-call object is never a hang-up (the
  // LLM handles it). Question guard: "bye ka matlab kya hai" asks ABOUT
  // bye; it does not say it. Both guards only spare the loose patterns —
  // an explicit "call kaat de" still hangs up.
  const callObject = /\b(call|phone)\b/.test(norm) || /(कॉल|फोन)/.test(norm);
  const otherObject =
    /\b(hunt|scan|scanning|recon|report|task|job|kaam|work|music|gaana|video|recording|timer|alarm|mic|speaker|camera|screen|app|program|target|test|testing|search|download|upload)\b/.test(norm) ||
    /(हंट|स्कैन|रिपोर्ट|काम|माइक|वीडियो|रिकॉर्डिंग)/.test(norm);
  const aboutWords =
    /\b(matlab|meaning|means|mean|kyun|kyu|kaise|kya hota|what|why|how|baad|ke baare|bare mein)\b/.test(norm) ||
    /(मतलब|क्यों|कैसे|क्या होता|बारे)/.test(norm);
  const looseStop = !otherObject || callObject;
  if (
    short &&
    (/\b(call|phone)\s+(kaat|cut|end|band|khatam)\b/.test(norm) ||
      (looseStop && /\b(kaat de|kaat do|cut kar do|cut karo|end kar do|end karo|khatam kar do|band kar do|disconnect kar do|disconnect karo)\b/.test(norm)) ||
      // "band karo" / "khatam karo" hang up — unless it is the mic ("mera mic
      // band karo" is mute, not a hang-up) or another object ("hunt band karo").
      (looseStop && /\b(khatam|band)\s+karo\b/.test(norm) && !/\bmic\b/.test(norm)) ||
      // "rakh do" hangs up — unless it is a hold ("hold pe rakh do").
      (/\b(phone\s+)?rakh\s+(de|do)\b/.test(norm) && !/\bhold\b/.test(norm) && !/होल्ड/.test(norm) && looseStop) ||
      (looseStop && /\bhang\s*up\b/.test(norm)) ||
      /\bend\s+(the\s+)?call\b/.test(norm) ||
      // Unanchored "bye" in a short turn ("bye yaar", "chalo bye") — but a
      // turn talking about bye ("bye ka matlab", "bye ke baad kya hota
      // hai") is talk, however short.
      (words.length <= 4 && !aboutWords && /\bbye+\b/.test(norm)) ||
      /^(ok|okay|theek hai|accha|chalo|alright)?\s*(bye+|goodbye|बाय|अलविदा)(\s+(thanks|thank you|shukriya|yaar|bhai))?[.! ]*$/.test(norm) ||
      /(कॉल|फोन)\s*(काट|काटो|बंद|खत्म|खतम|डिस्कनेक्ट)/.test(norm) ||
      (looseStop && /रख\s*(दो|दे)/.test(norm) && !/होल्ड/.test(norm)) ||
      // Devanagari stop-verbs with no call object: "बंद करो" hangs up,
      // "हंट बंद करो" does not (object guard above).
      (looseStop && /(बंद|खत्म|खतम)\s*(करो|कर दो|कर दे)/.test(norm)) ||
      (!aboutWords && /^(बाय|अलविदा)(\s|$)/.test(norm)))
  ) {
    return { kind: 'hangup' };
  }
  // Mute / unmute.
  if (short && (/\bmute\b/.test(norm) || /\bmic\s+(band|off|mute)\b/.test(norm) || /माइक\s*(बंद|ऑफ)/.test(norm))) return { kind: 'mute' };
  if (short && (/\bunmute\b/.test(norm) || /\bmic\s+(on|chalu|start|wapas)\b/.test(norm))) return { kind: 'unmute' };
  // Hold / resume.
  if (short && (/\bhold\b/.test(norm) || /होल्ड/.test(norm) || /\bruk\s+(jao|ja)\b/.test(norm) || /\bek\s+minute\s+ruk\b/.test(norm))) return { kind: 'hold' };
  if (short && (/\bresume\b/.test(norm) || /\bwapas\s+(aao|aa jao|aao)\b/.test(norm) || /\bcontinue\b/.test(norm) || /\bhold\s+hata/.test(norm))) {
    return { kind: 'resume' };
  }
  // Callback: a time + "call". ("5 baje call karna", "10 minute baad call kar")
  const at = parseCallbackTime(text, now);
  if (at) return { kind: 'callback', at };
  // Live hunt status: "kya chal raha hai", "hunt ka status", "what's happening".
  if (
    short &&
    (HAS(norm, 'kya chal raha', 'kya ho raha', 'kya progress', 'hunt ka status', 'hunt kahan', 'status kya', 'hunt ki progress') ||
      /what'?s (happening|going on)/.test(norm) ||
      /\bstatus\b/.test(norm) && HAS(norm, 'hunt', 'report', 'kaam'))
  ) {
    return { kind: 'status' };
  }
  return null;
}

/** Short localized lines for the deterministic commands (via language.js callLine). */
export { callLine };
