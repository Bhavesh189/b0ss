/*
  App-wide constants: name, routes, navigation, limits and feature flags.
  Change things here instead of hunting for literals across components.
*/

export const APP = Object.freeze({
  name: 'B0SS',
  defaultAssistantName: 'B0SS',
  uiLocale: 'en',
});

export const ROUTES = Object.freeze({
  home: '/',
  chat: (chatId) => `/chat/${chatId}`,
  call: '/call',
  goals: '/goals',
  feed: '/feed',
  ideas: '/ideas',
  library: '/library',
  spaces: '/spaces',
  settings: '/settings',
  login: '/login',
});

// labelKey points into the i18n dictionary (src/i18n/en.js)
export const NAV_ITEMS = Object.freeze([
  { to: ROUTES.home, labelKey: 'nav.chat', icon: 'chat', end: true },
  { to: ROUTES.goals, labelKey: 'nav.goals', icon: 'goal' },
  { to: ROUTES.feed, labelKey: 'nav.feed', icon: 'feed' },
  { to: ROUTES.ideas, labelKey: 'nav.ideas', icon: 'idea' },
  { to: ROUTES.library, labelKey: 'nav.library', icon: 'library' },
  { to: ROUTES.spaces, labelKey: 'nav.spaces', icon: 'spaces' },
]);

// The mobile tab bar only has room for five
export const MOBILE_TABS = Object.freeze([
  NAV_ITEMS[0],
  NAV_ITEMS[1],
  NAV_ITEMS[2],
  NAV_ITEMS[4],
  { to: ROUTES.settings, labelKey: 'nav.settings', icon: 'settings' },
]);

export const LIMITS = Object.freeze({
  messageMaxLength: 8000,
  attachmentsPerMessage: 10,
  attachmentMaxBytes: 25 * 1024 * 1024,
  composerMaxHeight: 220,
  sidebarChats: 30,
  pageSize: 20,
  // Messages from the same sender closer than this are visually grouped
  messageGroupGapMs: 5 * 60 * 1000,
  // How close to the bottom (px) still counts as "at the bottom" of the chat
  autoScrollThreshold: 120,
  toastDurationMs: 4000,
});

export const REPLY_LANGUAGES = Object.freeze([
  { id: 'en', labelKey: 'languages.en' },
  { id: 'hi', labelKey: 'languages.hi' },
  { id: 'hinglish', labelKey: 'languages.hinglish' },
]);

export const THEMES = Object.freeze(['light', 'dark']);

// Browser UI colour (<meta name="theme-color">); keep in sync with --bg in variables.css
export const THEME_COLORS = Object.freeze({ light: '#f7f6f3', dark: '#0d0f14' });

// theme: null means "follow the system" until the user picks one
export const DEFAULT_SETTINGS = Object.freeze({
  theme: null,
  assistantName: APP.defaultAssistantName,
  voiceId: null,
  replyLanguage: 'hinglish',
  notifications: true,
  proactiveTips: true,
});

const hasWindow = typeof window !== 'undefined';

export const FEATURES = Object.freeze({
  voiceCall: true,
  commandPalette: true,
  dictation: hasWindow && Boolean(window.SpeechRecognition || window.webkitSpeechRecognition),
  readAloud: hasWindow && 'speechSynthesis' in window,
});

export const SHORTCUTS = Object.freeze({
  commandPalette: { key: 'k', mod: true },
  newChat: { key: 'o', mod: true, shift: true },
  focusComposer: { key: '/' },
});
