/*
  voiceChoice.js
  ---------------------------------------------------------------------------
  Which device (Web Speech API) voice B0SS speaks with on calls and in the
  Settings sample. Pure functions, no browser APIs (unit-tested in
  test/voiceChoice.test.mjs); pass in `speechSynthesis.getVoices()`.

  Human-sounding first (Bhavesh, 2026-12-03: the local voices sound robotic).
  Order (first match wins):
    0. The voice the user picked in Settings. Always used, with one safety
       exception: a Hindi (Devanagari) reply needs a voice that can read
       Hindi, so a non-Hindi pick falls through for that reply only.
    1. Neural "Online (Natural)" voices (Edge on Windows/macOS/Android):
         en       -> Andrew, Brian, Guy (en-US), then any male Natural voice
         hinglish -> Madhur (hi-IN), Prabhat (en-IN), Swara, then as en
         hi       -> Madhur, Swara (hi-IN), then any Natural Hindi voice
    2. Google network voices in the reply's language ("Google हिन्दी",
       "Google UK English Male", "Google US English").
    3. Local voices: Microsoft Mark (en), Madhur/Hemant (hi), any male name,
       then the best voice in the language, then the device default.
*/

/** Names that are (almost always) male voices across Windows, Edge, macOS, Android, Google. */
export const MALE_NAMES = [
  'Mark', 'David', 'Guy', 'Andrew', 'Brian', 'Christopher', 'Eric', 'Roger', 'Steffan', 'Davis', 'Tony', 'Jason',
  'Ravi', 'Hemant', 'Madhur', 'Prabhat', 'Rishi', 'Daniel', 'Alex', 'Aaron', 'Fred', 'Tom', 'Arthur', 'Oliver',
  'Ryan', 'Thomas', 'George', 'James', 'Male',
];
const MALE_RE = new RegExp(`\\b(${MALE_NAMES.join('|')})\\b`, 'i');

// Better-sounding voices first ("Natural"/"Neural"/Google online voices)
const QUALITY = [/natural/i, /neural/i, /google/i, /premium|enhanced/i, /microsoft/i];

// Locales that can say a reply in each language, best first
const LOCALE_FOR = Object.assign(Object.create(null), { en: ['en-US', 'en-GB', 'en-IN', 'en'], hi: ['hi-IN', 'hi'], hinglish: ['hi-IN', 'en-IN', 'en'] });

const langOf = (voice) => String(voice?.lang ?? '').toLowerCase().replace('_', '-');
const isMicrosoft = (voice) => /microsoft/i.test(voice?.name ?? '');
const named = (voice, name) => new RegExp(`\\b${name}\\b`, 'i').test(voice?.name ?? '');
const inLocale = (voice, locale) => langOf(voice).startsWith(locale.toLowerCase());

/** A Microsoft voice with this first name, in this locale. */
const microsoft = (name, locale) => (voice) => isMicrosoft(voice) && named(voice, name) && inLocale(voice, locale);

/** True when the voice's name suggests a male voice ("Female" doesn't count). */
export const soundsMale = (voice) => MALE_RE.test(voice?.name ?? '');

const isNatural = (voice) => /\b(online|natural|neural)\b/i.test(voice?.name ?? '');
const isGoogle = (voice) => /^google\b/i.test(voice?.name ?? '') || /google/i.test(voice?.voiceURI ?? '');
const natural = (name, locale) => (voice) => isNatural(voice) && named(voice, name) && inLocale(voice, locale);

// Step 1: named Natural voices, best first
const NATURAL = Object.assign(Object.create(null), {
  en: [natural('Andrew', 'en-US'), natural('Brian', 'en-US'), natural('Guy', 'en-US'), natural('Mark', 'en-US')],
  hinglish: [natural('Madhur', 'hi-IN'), natural('Prabhat', 'en-IN'), natural('Swara', 'hi-IN'), natural('Andrew', 'en-US'), natural('Brian', 'en-US'), natural('Guy', 'en-US')],
  hi: [natural('Madhur', 'hi-IN'), natural('Swara', 'hi-IN')],
});

// Step 3: B0SS's local default voices
const LOCAL = Object.assign(Object.create(null), {
  en: [microsoft('Mark', 'en-US'), microsoft('Guy', 'en-US'), microsoft('Andrew', 'en-US')],
  hinglish: [microsoft('Madhur', 'hi-IN'), microsoft('Mark', 'en-US'), microsoft('Prabhat', 'en-IN'), microsoft('Guy', 'en-US')],
  hi: [microsoft('Madhur', 'hi-IN')],
});

// Used only after every Hindi-capable voice for Hindi replies
const LAST_RESORT = Object.assign(Object.create(null), { hi: [microsoft('Prabhat', 'en-IN'), microsoft('Mark', 'en-US')] });

const qualityScore = (voice) => {
  const index = QUALITY.findIndex((re) => re.test(voice.name ?? ''));
  return index === -1 ? QUALITY.length : index;
};

/** Male-sounding first, then better quality. Stable for equal scores. */
function bestOf(matches) {
  return [...matches].sort((a, b) => (soundsMale(b) ? 1 : 0) - (soundsMale(a) ? 1 : 0) || qualityScore(a) - qualityScore(b))[0];
}

const firstTier = (voices, tiers) => {
  for (const tier of tiers) {
    const m = voices.filter(tier);
    if (m.length) return bestOf(m);
  }
  return null;
};

/** For Settings: a short quality label for a voice ("Natural", "Online" or null). */
export function voiceQuality(voice) {
  if (isNatural(voice)) return 'natural';
  if (isGoogle(voice) && voice?.localService === false) return 'online';
  return null;
}

/**
 * The device voice for a reply.
 * @param {SpeechSynthesisVoice[]} voices  speechSynthesis.getVoices()
 * @param {'en'|'hi'|'hinglish'|string} language  the reply's language
 * @param {string|null} preferredUri  voiceURI the user picked in Settings
 * @returns {SpeechSynthesisVoice|null}
 */
export function pickDeviceVoice(voices, language = 'en', preferredUri = null) {
  if (!voices?.length) return null;
  const lang = language || 'en';
  const locales = LOCALE_FOR[lang] ?? [lang, 'en'];

  // 0. The user's own pick
  if (preferredUri) {
    const chosen = voices.find((v) => v.voiceURI === preferredUri);
    if (chosen && !(lang === 'hi' && !inLocale(chosen, 'hi'))) return chosen;
  }

  // 1. Neural (Natural) voices: named ones, then any Natural voice in the language
  const named1 = firstTier(voices, NATURAL[lang] ?? []);
  if (named1) return named1;
  for (const locale of locales) {
    const m = voices.filter((v) => isNatural(v) && inLocale(v, locale));
    if (m.length) return bestOf(m);
  }

  // 2. Google network voices
  for (const locale of locales) {
    const m = voices.filter((v) => isGoogle(v) && inLocale(v, locale));
    if (m.length) return bestOf(m);
  }

  // 3. Local voices: B0SS's defaults, a male voice, then the best in the language
  const local = firstTier(voices, LOCAL[lang] ?? LOCAL.en);
  if (local) return local;
  for (const locale of locales) {
    const male = voices.filter((v) => inLocale(v, locale) && soundsMale(v));
    if (male.length) return bestOf(male);
  }
  for (const locale of locales) {
    const m = voices.filter((v) => inLocale(v, locale));
    if (m.length) return bestOf(m);
  }
  const last = firstTier(voices, LAST_RESORT[lang] ?? []);
  if (last) return last;
  return voices.find((v) => v.default) ?? voices[0];
}
