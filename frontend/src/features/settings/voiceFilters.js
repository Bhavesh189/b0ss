/*
  Pure helpers for the voice picker, kept apart from the UI so they're easy
  to test. A voice looks like GET /voices items (see docs/API_CONTRACT.md);
  device voices are shaped the same way by hooks/useVoices.js.

  Rows and fields are API-shaped data (an older build, a partial reply, a
  device voice with an unusual locale): junk must filter out or render as
  nothing, never throw and take the Settings / call voice picker down.
*/

export const LANGUAGE_FILTERS = ['all', 'hindi', 'english', 'hinglish', 'other'];
export const GENDER_FILTERS = ['all', 'female', 'male'];
export const SOURCE_FILTERS = ['all', 'open-source', 'device'];

const isVoice = (voice) => Boolean(voice) && typeof voice === 'object' && !Array.isArray(voice);
const voiceList = (voices) => (Array.isArray(voices) ? voices.filter(isVoice) : []);

/**
 * The region subtag of a locale, upper-case ('IN', 'TW', '419'), or null.
 * The second subtag is not always the region: zh-Hant-TW / sr-Latn-RS carry
 * a 4-letter script first, and taking it made a bogus "HANT" region chip
 * while the real Taiwan filter matched nothing. Variants/extensions and
 * private-use tails come after the region, so stop at the first subtag
 * that is neither a script nor a region.
 */
const regionOf = (locale) => {
  if (typeof locale !== 'string') return null;
  for (const part of locale.trim().split(/[-_]/).slice(1)) {
    if (/^[a-z]{2}$/i.test(part) || /^\d{3}$/.test(part)) return part.toUpperCase();
    if (!/^[a-z]{4}$/i.test(part)) return null;
  }
  return null;
};

const languageOf = (voice) => (typeof voice?.language === 'string' ? voice.language.trim().toLowerCase().split(/[-_]/)[0] : '');

export function languageGroup(voice) {
  const language = languageOf(voice);
  if (language === 'hi') return 'hindi';
  if (language === 'en') return 'english';
  return 'other';
}

function matchesLanguage(voice, filter) {
  if (filter === 'all') return true;
  // Hinglish isn't a locale: it's any voice that can speak mixed Hindi-English
  if (filter === 'hinglish') return Boolean(voice.hinglishCapable);
  return languageGroup(voice) === filter;
}

// Regions present in the current list, e.g. ['IN', 'US', 'GB'], with India first
export function regionsOf(voices) {
  const regions = new Set(voiceList(voices).map((voice) => regionOf(voice.locale)).filter(Boolean));
  return [...regions].sort((a, b) => (a === 'IN' ? -1 : b === 'IN' ? 1 : a.localeCompare(b)));
}

export function filterVoices(voices, filters) {
  const { language = 'all', gender = 'all', source = 'all', region = 'all', query = '' } = isVoice(filters) ? filters : {};
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
  return voiceList(voices).filter((voice) => {
    const multi = languageOf(voice) === 'multi'; // B0SS's multilingual voice speaks them all
    // A string tags field is one tag, not a list of characters to search.
    const tags = Array.isArray(voice.tags) ? voice.tags : typeof voice.tags === 'string' ? [voice.tags] : [];
    return (
      (multi || matchesLanguage(voice, language)) &&
      (gender === 'all' || voice.gender === gender) &&
      (source === 'all' || voice.source === source) &&
      (region === 'all' || multi || regionOf(voice.locale) === region) &&
      (!needle ||
        [voice.name, voice.locale, voice.accent, voice.provider, ...tags].some(
          (field) => typeof field === 'string' && field.toLowerCase().includes(needle),
        ))
    );
  });
}

// "Hindi · India" style description from the locale, using the browser's own names
export function describeLocale(locale) {
  if (typeof locale !== 'string' || !locale.trim()) return '';
  const tag = locale.trim();
  try {
    const language = tag.split(/[-_]/)[0];
    const languageName = new Intl.DisplayNames(['en'], { type: 'language' }).of(language);
    const region = regionOf(tag);
    const regionLabel = region ? new Intl.DisplayNames(['en'], { type: 'region' }).of(region) : null;
    return [languageName, regionLabel].filter(Boolean).join(' · ');
  } catch {
    return tag;
  }
}

export const regionName = (region) => {
  // Only a real region subtag gets a label; junk renders as nothing rather
  // than an object/number child or a script posing as a region.
  if (typeof region !== 'string' || !/^([a-z]{2}|\d{3})$/i.test(region.trim())) return '';
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(region.trim().toUpperCase());
  } catch {
    return region.trim().toUpperCase();
  }
};
