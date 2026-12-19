/*
  Pure coercion for the signed-in user (AuthContext). Every auth answer
  — GET /me, login, signup, guest, Google, profile save — used to land
  raw, so an object name or email crashed AccountMenu and HomeScreen
  ("Objects are not valid as a React child", name.trim is not a
  function) on every screen, a truthy string isGuest/isAdmin/blocked
  fabricated guest/admin/blocked UI, and a junk id broke the
  same-account checks on profile/avatar saves. The user now coerces at
  the edge with the backend toUser caps (name 60 per the account model,
  email 254, language 16): no safe-segment id means no user at all,
  flags survive only as real booleans, and access/platformMode only as
  their enums. Valid backend, mock and standby shapes stay exact —
  including hasPassword staying absent for mock/standby, since an
  explicit false means a Google-managed account with a locked email.
*/

import { capText } from '../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,80}$/;
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}/;
const ACCESS = new Set(['admin', 'paid', 'free', 'blocked']);
const PLATFORM_MODES = new Set(['test', 'production']);
const FLAGS = ['isGuest', 'hasPassword', 'googleLinked', 'needsRecharge', 'blocked', 'isAdmin'];

const text = (v, max) => capText(typeof v === 'string' ? v : '', max);

export function authUser(value) {
  const raw = obj(value);
  if (!raw || typeof raw.id !== 'string' || !SAFE_SEGMENT.test(raw.id)) return null;
  const user = {
    id: raw.id,
    name: text(raw.name, 60),
    // Guest email is null, mock/standby email is ''; junk reads as null
    // so callers fall back instead of rendering an object.
    email: typeof raw.email === 'string' ? capText(raw.email, 254) : null,
    // Avatar gates the URL itself (safeAvatarUrl); here only the type
    // and a sane bound, so a valid photo URL stays byte-exact.
    avatarUrl: typeof raw.avatarUrl === 'string' && raw.avatarUrl
      ? capText(raw.avatarUrl, 2048)
      : null,
  };
  for (const flag of FLAGS) {
    if (typeof raw[flag] === 'boolean') user[flag] = raw[flag];
  }
  if ('freeMessagesLeft' in raw) {
    // null is the backend's unlimited/admin; junk fails closed at 0.
    user.freeMessagesLeft = raw.freeMessagesLeft === null
      ? null
      : Number.isFinite(raw.freeMessagesLeft)
        ? Math.min(1_000_000, Math.max(0, Math.floor(raw.freeMessagesLeft)))
        : 0;
  }
  if (ACCESS.has(raw.access)) user.access = raw.access;
  if (typeof raw.language === 'string') user.language = capText(raw.language, 16);
  else if (raw.language === null) user.language = null;
  if (PLATFORM_MODES.has(raw.platformMode)) user.platformMode = raw.platformMode;
  // Sent by toUser as a real ISO date or null; kept only as a real
  // date so the recharge card's balance fallback (fresh load, no 402
  // notice) can never fire on a junk truthy value.
  if (typeof raw.rechargedAt === 'string' && ISO_PREFIX.test(raw.rechargedAt)
    && !Number.isNaN(new Date(raw.rechargedAt).getTime())) {
    user.rechargedAt = capText(raw.rechargedAt, 40);
  }
  // Client-only 402 notice (markNeedsRecharge); noticeView coerces it
  // again at render, here it only has to be a plain object.
  if (obj(raw.rechargeNotice)) user.rechargeNotice = raw.rechargeNotice;
  return user;
}
