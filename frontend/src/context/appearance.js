import {
  APP, COLOR_THEMES, FONT_SIZES, REPLY_LANGUAGES, SIDEBAR, SPEAKING_STYLES, THEME_MODES,
} from '../config/app.js';

// Settings arrive from places that can hold anything: the appearance
// cache and the standby adapter's copy are plain localStorage (another
// script, an older build, or a hand edit can leave junk there, and a
// guest never gets a server copy to overwrite it), and live events are
// network data. Unvalidated values used to spread straight into
// settings and be written back forever — no colour theme or text size
// selected in the picker, dataset.color set to junk, a "false" string
// collapsing the sidebar or reading as notifications-on, an object
// assistantName crashing React rendering. Only known-good values pass,
// held to the same bar the server settings schema sets; anything else
// is dropped so the default (or current) value stands, and unknown keys
// never spread into settings state at all.
export const APPEARANCE_KEYS = ['theme', 'colorTheme', 'fontSize', 'sidebarWidth', 'sidebarCollapsed'];

const COLOR_THEME_IDS = new Set(COLOR_THEMES.map((theme) => theme.id));
const REPLY_LANGUAGE_IDS = new Set(REPLY_LANGUAGES.map((language) => language.id));
// Same shape the server accepts: a prefixed voice id, or null for the
// server default voice.
const VOICE_ID = /^(kokoro|piper|device|[a-z]+):.{1,300}$/;

// Returns the cleaned value, or undefined when the value is unusable.
export function cleanAppearanceValue(key, value) {
  switch (key) {
    case 'theme':
      return THEME_MODES.includes(value) ? value : undefined;
    case 'colorTheme':
      return COLOR_THEME_IDS.has(value) ? value : undefined;
    case 'fontSize':
      return FONT_SIZES.includes(value) ? value : undefined;
    case 'sidebarWidth':
      // Keep the user's intent, bounded to what the server accepts.
      return typeof value === 'number' && Number.isFinite(value)
        ? Math.min(SIDEBAR.maxWidth, Math.max(SIDEBAR.minWidth, Math.round(value)))
        : undefined;
    case 'sidebarCollapsed':
      return typeof value === 'boolean' ? value : undefined;
    default:
      return undefined;
  }
}

// Any settings key, cleaned the same way. Locked keys hold their locked
// value: the name is B0SS on every surface and call auto-hangup is
// always on, whatever a stored copy or live event claims.
export function cleanSettingValue(key, value) {
  if (APPEARANCE_KEYS.includes(key)) return cleanAppearanceValue(key, value);
  switch (key) {
    case 'assistantName':
      return value === APP.defaultAssistantName ? value : undefined;
    case 'callAutoHangup':
      return value === true ? true : undefined;
    case 'replyLanguage':
      return REPLY_LANGUAGE_IDS.has(value) ? value : undefined;
    case 'speakingStyle':
      return SPEAKING_STYLES.includes(value) ? value : undefined;
    case 'voiceId':
      return value === null || (typeof value === 'string' && VOICE_ID.test(value)) ? value : undefined;
    case 'assistantAvatar': {
      if (typeof value !== 'string') return undefined;
      const trimmed = value.trim();
      return trimmed.length >= 1 && trimmed.length <= 40 ? trimmed : undefined;
    }
    case 'notifications':
    case 'proactiveTips':
    case 'improveModels':
      return typeof value === 'boolean' ? value : undefined;
    default:
      return undefined;
  }
}

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

// Only the valid appearance keys of `input`, cleaned. Non-objects
// (a cached string/number/array) yield nothing instead of index keys.
export function sanitizeAppearance(input) {
  if (!isRecord(input)) return {};
  const out = {};
  for (const key of APPEARANCE_KEYS) {
    const cleaned = cleanAppearanceValue(key, input[key]);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  return out;
}

// A whole settings object (server, live event, standby local copy):
// only known keys, each cleaned. Prototype-polluting and unknown keys
// are dropped by construction — they are never copied across.
export function sanitizeSettings(input) {
  if (!isRecord(input)) return {};
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    const cleaned = cleanSettingValue(key, value);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  return out;
}
