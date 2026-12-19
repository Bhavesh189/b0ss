import { t } from '../i18n/index.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const LOCALE = 'en-IN';

function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

// Only a real timestamp counts: junk, null and '' must not become
// "Invalid Date" on screen or silently land on the epoch (new Date(null)).
function parseDate(isoString) {
  if (typeof isoString !== 'string' || !isoString) return null;
  const date = new Date(isoString);
  return Number.isNaN(date.getTime()) ? null : date;
}

function daysBetween(isoString, now = new Date()) {
  const date = parseDate(isoString);
  if (!date || Number.isNaN(now?.getTime?.())) return NaN;
  return Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
}

// "Today", "Yesterday", "Tomorrow", or a short date like "28 Nov".
// Future dates (a schedule's next run) must never read as "Today".
export function formatRelativeDate(isoString, now = new Date()) {
  const days = daysBetween(isoString, now);
  if (Number.isNaN(days)) return '';
  if (days === 0) return t('chat.today');
  if (days === 1) return t('chat.yesterday');
  if (days === -1) return t('chat.tomorrow');
  return formatShortDate(isoString, now);
}

export function formatShortDate(isoString, now = new Date()) {
  const date = parseDate(isoString);
  if (!date) return '';
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(LOCALE, { day: 'numeric', month: 'short', ...(!sameYear && { year: 'numeric' }) });
}

export function formatTime(isoString) {
  const date = parseDate(isoString);
  if (!date) return '';
  return date.toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' });
}

export function formatDuration(totalSeconds) {
  // Call timer: junk/negative/fractional seconds must never render as
  // "NaN:NaN" / "-1:-5" / "00:59.9" on the call screen.
  const n = typeof totalSeconds === 'number' || typeof totalSeconds === 'string' ? Number(totalSeconds) : NaN;
  const whole = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  const minutes = String(Math.floor(whole / 60)).padStart(2, '0');
  const seconds = String(whole % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
}

export function isSameDay(a, b) {
  return daysBetween(a, new Date(b)) === 0;
}

// Local-time greeting: morning 5–12, afternoon 12–17, evening 17–21, night 21–5
export function getGreeting(date = new Date()) {
  const hour = date.getHours();
  if (hour >= 5 && hour < 12) return t('greeting.morning');
  if (hour >= 12 && hour < 17) return t('greeting.afternoon');
  if (hour >= 17 && hour < 21) return t('greeting.evening');
  return t('greeting.night');
}

// For <input type="date"> values
export function toDateInputValue(isoString) {
  return isoString ? isoString.slice(0, 10) : '';
}
