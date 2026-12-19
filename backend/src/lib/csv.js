/**
 * CSV cell encoding shared by the admin exports (users, AI usage).
 *
 * User-controlled text (display names, emails) lands in these files and
 * Bhavesh opens them in a spreadsheet, so every cell is guarded against
 * formula injection: a cell whose first meaningful character is one a
 * spreadsheet treats as a formula/DDE start (= + - @ | %) is prefixed
 * with an apostrophe, which forces text. Leading whitespace does not
 * save a payload — Sheets/LibreOffice trim it on import and then
 * evaluate " =cmd|..." — so the check skips spaces, tabs, line breaks,
 * NBSP and other Unicode spaces, zero-width characters and a BOM, and
 * also covers the full-width lookalikes some importers normalise.
 *
 * A plain signed number ("-250", "+1", "-1.5e3") is not a formula and
 * is left alone, so numeric columns (a negative token balance) stay
 * numeric and spreadsheet sums keep working.
 */

// Whitespace / invisible characters a spreadsheet import may trim or
// ignore before deciding a cell is a formula.
const LEADING_IGNORABLE = '[ \\t\\r\\n\\v\\f\\u00a0\\u1680\\u2000-\\u200d\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]';
const FORMULA_LEAD = new RegExp(`^${LEADING_IGNORABLE}*[=+\\-@|%\\uff1d\\uff0b\\uff0d\\uff20]`);
const PLAIN_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** Prefix spreadsheet-formula payloads with an apostrophe (forces text). */
export function neutraliseCsvFormula(text) {
  if (!FORMULA_LEAD.test(text)) return text;
  if (PLAIN_NUMBER.test(text.trim())) return text;
  return `'${text}`;
}

/** CSV cell: always quoted, formula-guarded. */
export function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return `"${neutraliseCsvFormula(text).replace(/"/g, '""')}"`;
}
