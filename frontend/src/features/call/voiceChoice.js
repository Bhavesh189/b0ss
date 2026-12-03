/*
  voiceChoice.js
  ---------------------------------------------------------------------------
  Which device (Web Speech API) voice B0SS speaks with on calls and in the
  Settings sample. Pure functions, no browser APIs (unit-tested in
  test/voiceChoice.test.mjs); pass in `speechSynthesis.getVoices()`.

  Order (first match wins):
    0. The voice the user picked in Settings. Always used, with one safety
       exception: a Hindi (Devanagari) reply needs a voice that can read
       Hindi, so a non-Hindi pick falls through for that reply only.
    1. B0SS's default male voice:
         en / hinglish -> "Microsoft Mark - English (United States)"
                          (any Microsoft voice named Mark, en-US)
         hi            -> "Microsoft Madhur" (hi-IN)
    2. Other Microsoft male natural voices:
         en       -> Guy, Andrew (en-US)
         hinglish -> Madhur (hi-IN), Prabhat (en-IN), Guy, Andrew
         hi       -> Prabhat is en-IN and can't read Devanagari, so it comes
                     only after every Hindi voice (step 4)
    3. Any voice whose name suggests a man (David, Ravi, Hemant, "Male"...),
       in the reply's language.
    4. The best-sounding voice in the reply's language (Natural / Neural /
       Google / Microsoft first), then the device default, then anything.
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
const LOCALE_FOR = { en: ['en-IN', 'en-GB', 'en-US', 'en'], hi: ['hi-IN', 'hi'], hinglish: ['en-IN', 'hi-IN', 'en'] };

const langOf = (voice) => String(voice?.lang ?? '').toLowerCase().replace('_', '-');
const isMicrosoft = (voice) => /microsoft/i.test(voice?.name ?? '');
const named = (voice, name) => new RegExp(`\\b${name}\\b`, 'i').test(voice?.name ?? '');
const inLocale = (voice, locale) => langOf(voice).startsWith(locale.toLowerCase());

/** A Microsoft voice with this first name, in this locale. */
const microsoft = (name, locale) => (voice) => isMicrosoft(voice) && named(voice, name) && inLocale(voice, locale);

/** True when the voice's name suggests a male voice ("Female" doesn't count). */
export const soundsMale = (voice) => MALE_RE.test(voice?.name ?? '');

// Steps 1 + 2 per language: each entry is one tier, tried in order
const PREFERRED = {
  en: [microsoft('Mark', 'en-US'), microsoft('Guy', 'en-US'), microsoft('Andrew', 'en-US')],
  hinglish: [
    microsoft('Mark', 'en-US'),
    microsoft('Madhur', 'hi-IN'),
    microsoft('Prabhat', 'en-IN'),
    microsoft('Guy', 'en-US'),
    microsoft('Andrew', 'en-US'),
  ],
  hi: [microsoft('Madhur', 'hi-IN')],
};

// Used only after every Hindi-capable voice for Hindi replies
const LAST_RESORT = { hi: [microsoft('Prabhat', 'en-IN'), microsoft('Mark', 'en-US')] };

const qualityScore = (voice) => {
  const index = QUALITY.findIndex((re) => re.test(voice.name ?? ''));
  return index === -1 ? QUALITY.length : index;
};

/**
 * Among voices that pass one tier, prefer the plain local voice whose name
 * is exactly what Bhavesh picked ("Microsoft Mark - English (United States)"),
 * then Natural/Online ones, then the rest. Stable for equal scores.
 */
function bestOf(matches) {
  const exactPick = (voice) => (/^microsoft mark\s*[-–]\s*english \(united states\)$/i.test(String(voice.name).trim()) ? 0 : 1);
  return [...matches].sort((a, b) => exactPick(a) - exactPick(b) || qualityScore(a) - qualityScore(b))[0];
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

  // 0. The user's own pick
  if (preferredUri) {
    const chosen = voices.find((v) => v.voiceURI === preferredUri);
    if (chosen && !(lang === 'hi' && !inLocale(chosen, 'hi'))) return chosen;
  }

  // 1 + 2. B0SS's default male voices
  for (const tier of PREFERRED[lang] ?? PREFERRED.en) {
    const matches = voices.filter(tier);
    if (matches.length) return bestOf(matches);
  }

  // 3. A male-sounding voice that can say this language (closest locale first)
  const locales = LOCALE_FOR[lang] ?? [lang, 'en'];
  for (const locale of locales) {
    const male = voices.filter((v) => inLocale(v, locale) && soundsMale(v));
    if (male.length) return bestOf(male);
  }

  // 4. Best-sounding voice in the language...
  for (const locale of locales) {
    const matches = voices.filter((v) => inLocale(v, locale));
    if (matches.length) return bestOf(matches);
  }
  // ...a Hindi reply with no Hindi voice at all: an Indian-English / Mark voice
  for (const tier of LAST_RESORT[lang] ?? []) {
    const matches = voices.filter(tier);
    if (matches.length) return bestOf(matches);
  }
  // ...then whatever the device says is its default
  return voices.find((v) => v.default) ?? voices[0];
}
