/*
  reportLanguage.js (Cycle 21) — pure helpers for the report viewer's
  "Change language" option. The backend owns language state/translation;
  the viewer only drops Bhavesh's sentence into the chat composer and
  renders RTL reports right-to-left.
*/

/** Exactly what clicking "Change language" puts in the chat input. */
export const CHANGE_LANGUAGE_DRAFT = 'Change the language into ';

/** Draft for a picked language (user still reviews + sends it). */
export function changeLanguageDraftFor(name) {
  return name ? `${CHANGE_LANGUAGE_DRAFT}${name}` : CHANGE_LANGUAGE_DRAFT;
}

/** A workspace report markdown file (canonical or translated sibling). */
export function isReportFile(path) {
  const p = String(path ?? '').replace(/\\/g, '/');
  return /^reports\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.md$/i.test(p) && !p.includes('..');
}

const RTL_CODES = new Set(['ar', 'ur', 'fa', 'he', 'ps', 'sd', 'ku']);

/**
 * Language of the file being viewed, from its sibling suffix
 * (reports/x.ur.md -> { code: 'ur', dir: 'rtl' }); canonical -> English.
 */
export function reportFileLanguage(path) {
  const m = String(path ?? '').match(/\.([a-z]{2,10})\.md$/i);
  const code = m ? m[1].toLowerCase() : 'en';
  return { code, dir: RTL_CODES.has(code) ? 'rtl' : 'ltr' };
}
