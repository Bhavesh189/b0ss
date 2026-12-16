/**
 * Settings (per-user preferences) and permissions.
 */
import { z } from 'zod';
import { SETTINGS_DEFAULTS, PERMISSION_DEFAULTS } from '../config/limits.js';
import { Settings, Permission, PermissionGrant } from '../db/models/account.js';
import { errors } from '../lib/errors.js';

export const settingsPatchSchema = z
  .object({
    theme: z.enum(['light', 'dark', 'system']),
    colorTheme: z.enum(['default', 'blue', 'purple', 'green', 'orange', 'pink', 'mono', 'hacker', 'midnight']),
    fontSize: z.enum(['small', 'default', 'large']),
    assistantName: z.string().trim().min(1).max(40),
    replyLanguage: z.enum(['en', 'hi', 'hinglish']),
    voiceId: z
      .string()
      .regex(/^(kokoro|piper|device|[a-z]+):.{1,300}$/, 'must be a prefixed voice id')
      .nullable(),
    speakingStyle: z.enum(['concise', 'balanced', 'detailed']),
    assistantAvatar: z.string().trim().min(1).max(40),
    notifications: z.boolean(),
    proactiveTips: z.boolean(),
    improveModels: z.boolean(),
    sidebarWidth: z.number().int().min(220).max(380),
    sidebarCollapsed: z.boolean(),
    // Accepted so older clients don't get a 400, but ignored: auto hang-up is
    // always on for everyone (see LOCKED_SETTINGS below).
    callAutoHangup: z.boolean(),
  })
  .partial()
  .strict();

/**
 * Settings a user can't change: always applied on read and dropped from
 * patches, whatever the client sends.
 *  - callAutoHangup: a silent call checks in once, then ends (server cost).
 *  - assistantName (Cycle 22, Bhavesh's rule): the name is B0SS for
 *    every user on every surface. Only the avatar is changeable (see
 *    avatarChange.js); a patch asking for another name is ignored and
 *    the response still reads B0SS, so no client can rename him.
 */
export const LOCKED_SETTINGS = Object.freeze({ callAutoHangup: true, assistantName: 'B0SS' });

/** Removes locked keys from a client patch. */
export function withoutLocked(changes = {}) {
  const out = { ...changes };
  for (const key of Object.keys(LOCKED_SETTINGS)) delete out[key];
  return out;
}

/*
  Default voice (Bhavesh, 2026-12-03 18:52 IST): every user hears B0SS's own
  server voice (Andrew Multilingual) unless they pick another one. The old
  default, the browser voice "Microsoft Mark", was saved into many accounts
  as if picked; it is cleared once so those users get the new default. A
  voice picked from now on is marked (voicePicked) and always kept.
*/
const OLD_DEFAULT_VOICE = /^device:Microsoft Mark\b/i;
export function migrateVoice(values = {}) {
  if (!values.voicePicked && OLD_DEFAULT_VOICE.test(String(values.voiceId ?? ''))) return { ...values, voiceId: null };
  return values;
}

export async function getSettings(userId) {
  const doc = await Settings.findOne({ userId }).lean();
  return { ...SETTINGS_DEFAULTS, ...migrateVoice(doc?.values ?? {}), ...LOCKED_SETTINGS };
}

export async function patchSettings(userId, changes) {
  const current = await getSettings(userId);
  const next = { ...current, ...withoutLocked(changes), ...LOCKED_SETTINGS };
  if (Object.prototype.hasOwnProperty.call(changes ?? {}, 'voiceId')) next.voicePicked = changes.voiceId != null;
  await Settings.updateOne({ userId }, { $set: { values: next } }, { upsert: true });
  return next;
}

/** The agent's learned profile of the user (shown in Data controls, used in prompts). */
export async function getProfile(userId) {
  const doc = await Settings.findOne({ userId }, { profile: 1 }).lean();
  return doc?.profile ?? {};
}

export async function patchProfile(userId, changes) {
  const current = await getProfile(userId);
  const next = { ...current, ...changes };
  await Settings.updateOne({ userId }, { $set: { profile: next } }, { upsert: true });
  return next;
}

// ---- permissions ---------------------------------------------------------

export const permissionsPatchSchema = z
  .object({
    autoRunHunts: z.boolean(),
    useConnectors: z.boolean(),
    sendEmails: z.boolean(),
    requireApproval: z.boolean(),
    activeScanning: z.boolean(),
  })
  .partial()
  .strict();

export async function getToggles(userId) {
  const doc = await Permission.findOne({ userId }).lean();
  return { ...PERMISSION_DEFAULTS, ...(doc?.toggles ?? {}) };
}

export async function getPermissions(userId) {
  const [toggles, grants] = await Promise.all([getToggles(userId), PermissionGrant.find({ userId }).sort({ grantedAt: -1 })]);
  return {
    toggles,
    grants: grants.map((g) => ({ id: String(g._id), label: g.label, connectorId: g.connectorId, grantedAt: g.grantedAt.toISOString() })),
  };
}

export async function patchPermissions(userId, changes) {
  const toggles = { ...(await getToggles(userId)), ...changes };
  await Permission.updateOne({ userId }, { $set: { toggles } }, { upsert: true });
  return getPermissions(userId);
}

export async function revokeGrant(userId, grantId) {
  const res = await PermissionGrant.deleteOne({ _id: grantId, userId });
  if (!res.deletedCount) throw errors.notFound('Permission');
}
