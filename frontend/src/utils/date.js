import { t } from '../i18n';

const DAY_MS = 24 * 60 * 60 * 1000;
const LOCALE = 'en-IN';

function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function daysBetween(isoString, now = new Date()) {
  return Math.round((startOfDay(now) - startOfDay(new Date(isoString))) / DAY_MS);
}

// "Today", "Yesterday", or a short date like "28 Nov"
export function formatRelativeDate(isoString, now = new Date()) {
  const days = daysBetween(isoString, now);
  if (days <= 0) return t('chat.today');
  if (days === 1) return t('chat.yesterday');
  return formatShortDate(isoString);
}

export function formatShortDate(isoString) {
  const date = new Date(isoString);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString(LOCALE, { day: 'numeric', month: 'short', ...(!sameYear && { year: 'numeric' }) });
}

export function formatTime(isoString) {
  return new Date(isoString).toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' });
}

export function formatDuration(totalSeconds) {
  const minutes = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
  const seconds = String(totalSeconds % 60).padStart(2, '0');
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
