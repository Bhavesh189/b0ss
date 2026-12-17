/*
  App-wide constants: name, routes, navigation, limits and feature flags.
  Change things here instead of hunting for literals across components.
*/

export const APP = Object.freeze({
  name: 'B0SS',
  defaultAssistantName: 'B0SS',
  uiLocale: 'en',
  // Injected by vite.config.js from package.json
  version: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev',
});

// Logo mark: 'hood' (the final logo) | older concepts 'zeroCursor' | 'crownPrompt' | 'shieldZero'. See src/components/brand/marks.jsx
export const BRAND = Object.freeze({
  mark: 'hood',
});

export const ROUTES = Object.freeze({
  home: '/',
  chat: (chatId) => `/chat/${chatId}`,
  call: '/call',
  goals: '/goals',
  feed: '/feed',
  armory: '/armory',
  library: '/library',
  warRoom: '/war-room',
  settings: '/settings',
  settingsSection: (section) => `/settings/${section}`,
  signup: '/signup',
  legal: (page) => `/legal/${page}`,
  login: '/login',
  admin: '/admin',
  usage: '/usage',
});

// labelKey points into the i18n dictionary (src/i18n/en.js)
export const NAV_ITEMS = Object.freeze([
  { to: ROUTES.home, labelKey: 'nav.chat', icon: 'home', end: true },
  { to: ROUTES.goals, labelKey: 'nav.goals', icon: 'goal' },
  { to: ROUTES.feed, labelKey: 'nav.feed', icon: 'feed' },
  { to: ROUTES.armory, labelKey: 'nav.armory', icon: 'armory' },
  { to: ROUTES.library, labelKey: 'nav.library', icon: 'library' },
  { to: ROUTES.warRoom, labelKey: 'nav.warRoom', icon: 'warRoom' },
]);

// The mobile tab bar only has room for five
export const MOBILE_TABS = Object.freeze([
  NAV_ITEMS[0],
  NAV_ITEMS[1],
  NAV_ITEMS[2],
  NAV_ITEMS[3],
  { to: ROUTES.settings, labelKey: 'nav.settings', icon: 'settings' },
]);

// Quick links on the home screen, under the starter prompts
// Home starters. Picking one drops `promptKey` into the composer to finish, not send.
// Wording stays on authorised, in-scope testing.
export const HOME_STARTERS = Object.freeze([
  { id: 'hunt', icon: 'radar', titleKey: 'starters.hunt.title', promptKey: 'starters.hunt.prompt' },
  { id: 'recon', icon: 'globe', titleKey: 'starters.recon.title', promptKey: 'starters.recon.prompt' },
  { id: 'programs', icon: 'armory', titleKey: 'starters.programs.title', promptKey: 'starters.programs.prompt' },
  { id: 'scope', icon: 'scope', titleKey: 'starters.scope.title', promptKey: 'starters.scope.prompt' },
  { id: 'report', icon: 'file', titleKey: 'starters.report.title', promptKey: 'starters.report.prompt' },
  { id: 'submissions', icon: 'bug', titleKey: 'starters.submissions.title', promptKey: 'starters.submissions.prompt' },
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

// Appearance mode. 'system' follows the OS setting.
export const THEME_MODES = Object.freeze(['light', 'dark', 'system']);

// Colour themes (tokens in src/styles/themes.css). `swatch` is only used for the picker preview.
export const COLOR_THEMES = Object.freeze([
  { id: 'default', labelKey: 'themes.default', swatch: ['#c6ff3d', '#09090b'] },
  { id: 'blue', labelKey: 'themes.blue', swatch: ['#60a5fa', '#1d4ed8'] },
  { id: 'purple', labelKey: 'themes.purple', swatch: ['#a78bfa', '#6d28d9'] },
  { id: 'green', labelKey: 'themes.green', swatch: ['#4ade80', '#15803d'] },
  { id: 'orange', labelKey: 'themes.orange', swatch: ['#fb923c', '#c2410c'] },
  { id: 'pink', labelKey: 'themes.pink', swatch: ['#f472b6', '#be185d'] },
  { id: 'mono', labelKey: 'themes.mono', swatch: ['#fafafa', '#18181b'] },
  { id: 'hacker', labelKey: 'themes.hacker', swatch: ['#39ff6a', '#030805'] },
  { id: 'midnight', labelKey: 'themes.midnight', swatch: ['#818cf8', '#070a14'] },
]);

export const FONT_SIZES = Object.freeze(['small', 'default', 'large']);

// Browser UI colour (<meta name="theme-color">); keep in sync with --bg in variables.css
export const THEME_COLORS = Object.freeze({ light: '#ffffff', dark: '#09090b' });

// Mirrors the settings object in docs/API_CONTRACT.md#settings
export const DEFAULT_SETTINGS = Object.freeze({
  theme: 'system',
  colorTheme: 'default',
  fontSize: 'default',
  assistantName: APP.defaultAssistantName,
  replyLanguage: 'en',
  voiceId: null,
  speakingStyle: 'balanced',
  assistantAvatar: 'hacker',
  notifications: true,
  proactiveTips: true,
  improveModels: false,
  sidebarWidth: 256,
  sidebarCollapsed: false,
  callAutoHangup: true, // locked on (shown as "Always on"); the server ignores any other value
});

// Message reactions (same set the server accepts)
export const REACTIONS = Object.freeze(['👍', '❤️', '😂', '😮', '🙏', '🔥', '👀', '✅']);

export const SIDEBAR = Object.freeze({ minWidth: 220, maxWidth: 380, defaultWidth: 256 });

// What B0SS may do on its own (GET/PATCH /permissions). Safe defaults: ask first, passive only.
export const PERMISSION_TOGGLES = Object.freeze([
  { id: 'requireApproval', defaultValue: true },
  { id: 'autoRunHunts', defaultValue: false },
  { id: 'activeScanning', defaultValue: false },
  { id: 'useConnectors', defaultValue: true },
  { id: 'sendEmails', defaultValue: false },
]);

export const DEFAULT_PERMISSIONS = Object.freeze(Object.fromEntries(PERMISSION_TOGGLES.map((item) => [item.id, item.defaultValue])));

// Settings sections, in nav order. Deep links: /settings/:id
export const SETTINGS_SECTIONS = Object.freeze([
  { id: 'general', icon: 'settings' },
  { id: 'connectors', icon: 'connectors' },
  { id: 'wallet', icon: 'wallet' },
  { id: 'armory', icon: 'armory' },
  { id: 'permissions', icon: 'permissions' },
  { id: 'data', icon: 'data' },
  { id: 'voice', icon: 'voice' },
  { id: 'help', icon: 'help' },
  { id: 'legal', icon: 'legal' },
]);

export const LEGAL_PAGES = Object.freeze(['privacy', 'terms', 'supplemental', 'acceptable-use']);

// Typed confirmation for Settings → Data controls → Reset (must match the server)
export const RESET_PHRASE = 'RESET B0SS';

export const SPEAKING_STYLES = Object.freeze(['concise', 'balanced', 'detailed']);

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
  toggleSidebar: { key: 'b', mod: true },
  togglePanel: { key: 'b', mod: true, shift: true },
  showShortcuts: { key: '?', shift: true },
  focusComposer: { key: '/' },
});
