import { APP } from '../config/app';
import en from './en';

const dictionaries = { en };

let current = dictionaries[APP.uiLocale] ?? en;

function lookup(dictionary, key) {
  return key.split('.').reduce((node, part) => node?.[part], dictionary);
}

/*
  t('chat.placeholder', { name: 'B0SS' }) -> "Message B0SS"
  Falls back to English, then to the key itself so a missing string is obvious.
*/
export function t(key, vars) {
  const value = lookup(current, key) ?? lookup(en, key) ?? key;
  if (typeof value !== 'string' || !vars) return value;
  return value.replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
}

export function setLocale(locale) {
  current = dictionaries[locale] ?? en;
}
