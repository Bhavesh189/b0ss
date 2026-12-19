/*
  Pure view builder for the predefined gate notice (recharge / testing /
  google-required / blocked): the server's `error.details`, persisted on
  the chat message and replayed on reload, so an older or partial payload
  can carry junk. Rendering it straight to React meant an object text
  crashed the screen ("Objects are not valid as a React child"), an
  object language/dir rendered as lang="[object Object]", a junk or
  missing dir left Arabic/Urdu text laid out LTR, uppercase "EN" was
  shown as a localized line, whitespace-only or unbounded text replaced
  the real body copy, and a junk variant blocked the test-mode/balance
  fallbacks. Only a whitelisted variant, a real BCP-47 language and
  capped non-blank text survive; anything else falls back to the UI's
  own copy, which is always correct.
*/

import { capText } from '../../utils/format.js';

const VARIANTS = new Set(['testing', 'google_required', 'balance', 'free']);
// Same RTL set the server uses (backend rechargeMessages.js), plus Divehi.
const RTL_LANGUAGES = new Set(['ar', 'ur', 'fa', 'he', 'ps', 'sd', 'ks', 'ckb', 'ug', 'yi', 'dv']);
const LANGUAGE = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i;
const MAX_TEXT = 1000;

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

/** Canonical BCP-47 tag ('hinglish' -> 'hi-Latn', 'zh-hant' -> 'zh-Hant'), else undefined. */
function languageTag(value) {
  if (typeof value !== 'string') return undefined;
  const raw = value.trim();
  if (raw.toLowerCase() === 'hinglish') return 'hi-Latn';
  if (raw.length > 35 || !LANGUAGE.test(raw)) return undefined;
  return raw.split('-').map((part, index) => {
    if (index === 0) return part.toLowerCase();
    if (part.length === 4) return part[0].toUpperCase() + part.slice(1).toLowerCase();
    if (part.length === 2) return part.toUpperCase();
    return part.toLowerCase();
  }).join('-');
}

/**
 * Render-safe notice: { variant, localized, dir, lang }.
 * variant is '' when missing/junk so callers' own fallbacks (test mode,
 * recharged balance) apply. localized is the server's text in the user's
 * language, or null when it is English/junk and the UI copy should show.
 * dir/lang also describe the notice as a whole (blocked-message paragraph).
 */
export function noticeView(notice) {
  const raw = obj(notice) ?? {};
  const variant = VARIANTS.has(raw.variant) ? raw.variant : '';
  const lang = languageTag(raw.language);
  const primary = lang?.split('-')[0];
  const dir = raw.dir === 'rtl' || raw.dir === 'ltr'
    ? raw.dir
    : primary ? (RTL_LANGUAGES.has(primary) ? 'rtl' : 'ltr') : 'auto';
  const text = typeof raw.text === 'string' ? capText(raw.text.trim(), MAX_TEXT) : '';
  const localized = text && lang && primary !== 'en' ? { text, dir, lang } : null;
  return { variant, localized, dir, lang };
}
