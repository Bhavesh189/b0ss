/*
  Pure helpers for the voice picker, kept apart from the UI so they're easy
  to test. A voice looks like GET /voices items (see docs/API_CONTRACT.md);
  device voices are shaped the same way by hooks/useVoices.js.
*/

export const LANGUAGE_FILTERS = ['all', 'hindi', 'english', 'hinglish', 'other'];
export const GENDER_FILTERS = ['all', 'female', 'male'];
export const SOURCE_FILTERS = ['all', 'open-source', 'device'];

const regionOf = (locale) => locale?.split(/[-_]/)[1]?.toUpperCase() ?? null;

export function languageGroup(voice) {
  if (voice.language === 'hi') return 'hindi';
  if (voice.language === 'en') return 'english';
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
  const regions = new Set(voices.map((voice) => regionOf(voice.locale)).filter(Boolean));
  return [...regions].sort((a, b) => (a === 'IN' ? -1 : b === 'IN' ? 1 : a.localeCompare(b)));
}

export function filterVoices(voices, { language = 'all', gender = 'all', source = 'all', region = 'all', query = '' }) {
  const needle = query.trim().toLowerCase();
  return voices.filter(
    (voice) =>
      (voice.language === 'multi' || matchesLanguage(voice, language)) && // B0SS's multilingual voice speaks them all
      (gender === 'all' || voice.gender === gender) &&
      (source === 'all' || voice.source === source) &&
      (region === 'all' || voice.language === 'multi' || regionOf(voice.locale) === region) &&
      (!needle || [voice.name, voice.locale, voice.accent, voice.provider, ...(voice.tags ?? [])].some((field) => field?.toLowerCase().includes(needle))),
  );
}

// "Hindi · India" style description from the locale, using the browser's own names
export function describeLocale(locale) {
  if (!locale) return '';
  try {
    const [language, region] = locale.split(/[-_]/);
    const languageName = new Intl.DisplayNames(['en'], { type: 'language' }).of(language);
    const regionName = region ? new Intl.DisplayNames(['en'], { type: 'region' }).of(region.toUpperCase()) : null;
    return [languageName, regionName].filter(Boolean).join(' · ');
  } catch {
    return locale;
  }
}

export const regionName = (region) => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(region);
  } catch {
    return region;
  }
};
