import { APP } from '../config/app.js';
import en from './en.js';

const dictionaries = Object.assign(Object.create(null), { en });

let current = dictionaries[APP.uiLocale] ?? en;

function lookup(dictionary, key) {
  // Own properties only: t('constructor') must miss, never return a native function.
  return key.split('.').reduce((node, part) => (node && Object.hasOwn(node, part) ? node[part] : undefined), dictionary);
}

/*
  t('chat.placeholder', { name: 'B0SS' }) -> "Message B0SS"
  Falls back to English, then to the key itself so a missing string is obvious.

  Plurals: a value may carry both full forms separated by "|", e.g.
  '{count} file|{count} files'. The first numeric variable decides:
  exactly 1 takes the left side ("1 file"), anything else the right
  ("3 files"). That keeps "1 programs" from ever showing up in the UI.
*/
export function t(key, vars) {
  const value = lookup(current, key) ?? lookup(en, key) ?? key;
  if (typeof value !== 'string' || !vars) return value;
  const text = value.replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
  const bar = text.indexOf('|');
  if (bar === -1) return text;
  const n = Object.values(vars).find((v) => typeof v === 'number');
  if (n === undefined) return text;
  return (n === 1 ? text.slice(0, bar) : text.slice(bar + 1)).trim();
}

export function setLocale(locale) {
  current = dictionaries[locale] ?? en;
}
