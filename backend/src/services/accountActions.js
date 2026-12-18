/**
 * Account actions — B0SS operating the user's OWN account (Bhavesh,
 * 2026-12-18: "poora access... account chhed-chhaad kar sake").
 *
 * One executor shared by the chat agent tool and the voice-call tool,
 * so "reset avtar kar de" (misspelled, spoken) and the same words typed
 * do the same thing. Per-user isolation by construction: every call is
 * scoped to the session userId; there is no parameter that can name
 * another user. Every action is audit-logged (metadata only). Only
 * destructive/irreversible actions need confirm:true — the model asks
 * first for those; everything else just happens and reports done.
 * Hunt scope + report-submission approval brakes are untouched.
 */
import { User } from '../db/models/account.js';
import { errors } from '../lib/errors.js';
import { recordActivity } from './activity.js';
import { checkCapability } from './capabilities.js';

export const ACCOUNT_ACTIONS = Object.freeze([
  'capability_check', 'avatar_status', 'avatar_reset', 'avatar_change', 'avatar_pick',
  'settings_update', 'permissions_update', 'profile_name', 'balance',
  'schedule_set', 'schedule_list', 'schedule_cancel',
  'goal_delete', 'hunt_status', 'hunt_pause', 'hunt_resume', 'hunt_stop',
  'connect_offer',
]);

const DESTRUCTIVE = new Set(['goal_delete', 'hunt_stop', 'schedule_cancel']);

/*
  Server-side confirm proof for destructive actions. The old gate was
  model-supplied only: `confirm:true` in the tool arguments, which the
  model could set in the very same turn without the user ever
  confirming. Now the first destructive call only REGISTERS a pending
  confirm (user + action + target + the user-turn it was asked in);
  execution requires a later call with confirm:true from a DIFFERENT
  user turn (turnKey differs) — proof a new user message arrived
  between asking and doing. Same-turn confirm, expired confirm
  (10 min), or a confirm for a different target never executes.
  Callers pass turnKey: voice = callId:turnSeq, chat = the user
  message/job id. Without a turnKey (direct internal calls/tests) the
  legacy confirm:true gate applies, since there is no model in between.
*/
const pendingConfirms = new Map(); // key -> { turnKey, expiresAt }
const CONFIRM_TTL_MS = 10 * 60_000;
const confirmKey = (userId, action, args, chatId) =>
  [userId, action, args.scheduleId ?? args.goalId ?? args.chatId ?? chatId ?? ''].join('|');
/** Tests: forget pending confirms. */
export function resetPendingConfirms() { pendingConfirms.clear(); }
/**
 * The user's actual words must affirm. A later turn alone is not
 * consent: "nahi, rehne do" followed by a model confirm:true must
 * never execute. Only checked when the caller supplies the user text
 * (voice does); chat relies on the turnKey proof.
 */
export function userAffirmed(text) {
  const norm = ` ${String(text ?? '').toLowerCase().replace(/[^a-z\u0900-\u097f]+/g, ' ')} `;
  if (/\b(nahi|nahin|mat|dont|do not|never|nope|no|ruk|stop|cancel)\b/.test(norm) || /(नहीं|मत|रुक)/.test(norm)) return false;
  return /\b(haan|han|ha|yes|yeah|yep|ok|okay|confirm|confirmed|kar do|kardo|kar de|karde|delete kar|hata do|hatado|theek hai|thik hai|sure|go ahead|do it)\b/.test(norm)
    || /(हाँ|हा|ठीक है|कर दो|कर दे|हटा दो)/.test(norm);
}
export function checkDestructiveConfirm(userId, action, args, { chatId, turnKey, userText = null }) {
  if (!turnKey) {
    return args.confirm === true
      ? { ok: true }
      : { ok: false, needsConfirm: true, error: 'Destructive action: ask the user to confirm first, then call again with confirm:true.' };
  }
  const key = confirmKey(userId, action, args, chatId);
  const pending = pendingConfirms.get(key);
  if (args.confirm === true && pending && pending.expiresAt > Date.now() && pending.turnKey !== turnKey
    && (userText == null || userAffirmed(userText))) {
    pendingConfirms.delete(key); // single-use
    return { ok: true };
  }
  // Register (or refresh) the pending confirm for a later user turn.
  pendingConfirms.set(key, { turnKey, expiresAt: Date.now() + CONFIRM_TTL_MS });
  if (pendingConfirms.size > 1000) {
    for (const [k, v] of pendingConfirms) if (v.expiresAt <= Date.now()) pendingConfirms.delete(k);
  }
  return {
    ok: false,
    needsConfirm: true,
    error: 'Destructive action: ask the user to confirm, and only call again with confirm:true after they reply. Confirming in the same turn does not count.',
  };
}

async function audit(userId, action, source, ok) {
  await recordActivity(userId, 'account_action', { meta: { action, via: source, outcome: ok ? 'ok' : 'error' } }).catch(() => {});
}

/**
 * Execute one account action for `userId`.
 * args: { action, description?, optionIndex?, optionId?, settings?,
 *         permissions?, name?, title?, prompt?, cron?, timezone?, at?,
 *         inMinutes?, note?, scheduleId?, goalId?, chatId?, platform?,
 *         feature?, confirm? }
 * Returns a plain result object the model speaks/reports from.
 */
export async function executeAccountAction(userId, args = {}, { chatId = null, source = 'chat', turnKey = null, userText = null } = {}) {
  const action = String(args.action ?? '').trim();
  if (!ACCOUNT_ACTIONS.includes(action)) {
    return { ok: false, error: `Unknown account action "${action}". Available: ${ACCOUNT_ACTIONS.join(', ')}` };
  }
  if (DESTRUCTIVE.has(action)) {
    const gate = checkDestructiveConfirm(userId, action, args, { chatId, turnKey, userText });
    if (!gate.ok) return gate;
  }
  try {
    const out = await run(userId, action, args, { chatId, source });
    await audit(userId, action, source, out?.ok !== false);
    return out;
  } catch (err) {
    await audit(userId, action, source, false);
    return { ok: false, error: String(err?.message ?? err).slice(0, 300), ...(err?.code && { code: err.code }) };
  }
}

async function run(userId, action, args, { chatId, source }) {
  switch (action) {
    case 'capability_check': {
      const out = checkCapability(args.feature ?? args.description ?? '');
      return {
        ok: true, available: out.available,
        capability: out.capability ? { id: out.capability.id, label: out.capability.label, via: out.capability.via } : null,
        closest: out.closest.map((c) => ({ id: c.id, label: c.label })),
        note: out.note,
        instruction: out.available
          ? 'You CAN do this. Do it now with the named tool; do not ask for exact wording.'
          : 'Honestly say this is not available in B0SS yet and offer the closest option.',
      };
    }
    case 'avatar_status': {
      const { getAvatarState } = await import('./avatarChange.js');
      const s = await getAvatarState(userId);
      return { ok: true, custom: Boolean(s.active), source: s.active?.source ?? 'default', description: s.active?.description ?? null, pendingOptions: s.options?.length ?? 0, generationConfigured: s.generation?.configured ?? false, name: 'B0SS' };
    }
    case 'avatar_reset': {
      const { resetAvatar } = await import('./avatarChange.js');
      await resetAvatar(userId); // publishes avatar_changed: open app updates live
      return { ok: true, done: 'Avatar reset to the default hooded bot. The open app already shows it.' };
    }
    case 'avatar_change': {
      const description = String(args.description ?? '').trim();
      if (description.length < 2) return { ok: false, error: 'Ask what the new avatar should look like, or for an image upload.' };
      const { createAvatarOptionsFromDescription } = await import('./avatarChange.js');
      try {
        const out = await createAvatarOptionsFromDescription(userId, description, { chatId });
        return { ok: true, options: out.options?.length ?? 0, done: 'Avatar options are on screen; ask the user to pick one (or say the number).' };
      } catch (err) {
        // Generation provider not configured: honest, offer upload.
        return { ok: false, code: err.code ?? 'avatar_generation_unavailable', error: 'Avatar generation from a description is not available right now. The user can upload an image instead (chat attachment or Settings -> Voice & Avatar), and you can reset/pick existing options.' };
      }
    }
    case 'avatar_pick': {
      const { pendingAvatarOptions, pickAvatarOption } = await import('./avatarChange.js');
      let optionId = args.optionId ?? null;
      if (!optionId && args.optionIndex != null) {
        const pending = await pendingAvatarOptions(userId);
        optionId = pending[Number(args.optionIndex) - 1]?.id ?? null;
        if (!optionId) return { ok: false, error: `No pending avatar option ${args.optionIndex}.` };
      }
      if (!optionId) return { ok: false, error: 'Give optionIndex (1-based) or optionId.' };
      await pickAvatarOption(userId, optionId);
      return { ok: true, done: 'Avatar updated. The open app already shows it.' };
    }
    case 'settings_update': {
      const { settingsPatchSchema, patchSettings } = await import('./settings.js');
      const changes = settingsPatchSchema.parse(args.settings ?? {});
      if (!Object.keys(changes).length) return { ok: false, error: 'No settings given.' };
      const updated = await patchSettings(userId, changes);
      const { publishUserEvent } = await import('./userEvents.js');
      await publishUserEvent(userId, 'settings_changed', { settings: updated }).catch(() => {});
      return { ok: true, done: `Settings updated: ${Object.keys(changes).join(', ')}.`, settings: updated };
    }
    case 'permissions_update': {
      const { permissionsPatchSchema, patchPermissions } = await import('./settings.js');
      const changes = permissionsPatchSchema.parse(args.permissions ?? {});
      if (!Object.keys(changes).length) return { ok: false, error: 'No permission toggles given.' };
      const out = await patchPermissions(userId, changes);
      return { ok: true, done: `Permissions updated: ${Object.keys(changes).join(', ')}.`, toggles: out.toggles };
    }
    case 'profile_name': {
      const name = String(args.name ?? '').trim().slice(0, 80);
      if (!name) return { ok: false, error: 'Give the new display name.' };
      const user = await User.findById(userId);
      if (!user) throw errors.notFound('Account');
      const { updateProfile } = await import('./accounts.js');
      const updated = await updateProfile(user, { name });
      return { ok: true, done: `Display name is now ${updated.name}.`, name: updated.name };
    }
    case 'balance': {
      const user = await User.findById(userId, { credits: 1, freeMessagesUsed: 1, isGuest: 1, googleSub: 1, blockedAt: 1 }).lean();
      if (!user) throw errors.notFound('Account');
      const { accessMode, freeMessagesLeft } = await import('./messageGate.js');
      return { ok: true, credits: user.credits ?? 0, freeMessagesLeft: freeMessagesLeft(user), access: accessMode(user) };
    }
    case 'schedule_set': {
      const scheduler = await import('./scheduler.js');
      if (args.cron) {
        const schedule = await scheduler.createCronSchedule(userId, {
          title: String(args.title ?? args.note ?? 'Scheduled hunt').slice(0, 200),
          prompt: String(args.prompt ?? args.note ?? args.title ?? '').slice(0, 4000),
          cron: String(args.cron), timezone: args.timezone || 'Asia/Kolkata', chatId,
        });
        return { ok: true, done: `Schedule set: ${schedule.title}, next run ${schedule.nextRunAt}.`, schedule };
      }
      const note = String(args.note ?? args.title ?? args.prompt ?? '').trim();
      if (!note) return { ok: false, error: 'Ask what to schedule/remind and when.' };
      if (chatId) {
        const reminder = await scheduler.createReminder(userId, { note, at: args.at, inMinutes: args.inMinutes, chatId });
        return { ok: true, done: `Reminder set for ${reminder.nextRunAt}: ${note}`, schedule: reminder };
      }
      // No hunt context (e.g. a home call): a goal that auto-starts then.
      const goals = await import('./goals.js');
      const goal = await goals.createGoal(userId, { title: note.slice(0, 200), runAt: args.at, inMinutes: args.inMinutes }, { createdBy: { kind: 'agent', label: 'B0SS' } });
      return { ok: true, done: `Scheduled as a goal${goal.runAt ? ` for ${goal.runAt}` : ''}: ${note}`, goal: { id: goal.id, title: goal.title, runAt: goal.runAt } };
    }
    case 'schedule_list': {
      const { listSchedules } = await import('./scheduler.js');
      return { ok: true, schedules: await listSchedules(userId, {}) };
    }
    case 'schedule_cancel': {
      const { cancelSchedule } = await import('./scheduler.js');
      const ok = await cancelSchedule(userId, String(args.scheduleId ?? ''));
      return ok ? { ok: true, done: 'Schedule cancelled.' } : { ok: false, error: 'No active schedule/reminder with that id (list them first).' };
    }
    case 'goal_delete': {
      const { deleteGoal } = await import('./goals.js');
      await deleteGoal(userId, String(args.goalId ?? ''));
      return { ok: true, done: 'Goal deleted.' };
    }
    case 'hunt_status': {
      const { listJobs } = await import('./jobs.js');
      const jobs = await listJobs(userId, { chatId: args.chatId ?? chatId ?? undefined });
      const active = jobs.filter((j) => ['queued', 'running'].includes(j.status));
      return { ok: true, running: active.length > 0, activeJobs: active.slice(0, 5).map((j) => ({ id: j.id, kind: j.kind, status: j.status, progress: j.progress })) };
    }
    case 'hunt_pause': case 'hunt_resume': case 'hunt_stop': {
      const target = args.chatId ?? chatId;
      if (!target) return { ok: false, error: 'Which hunt? Give its chatId (list_hunts shows them).' };
      const control = await import('./huntControl.js');
      const fn = { hunt_pause: control.pauseHunt, hunt_resume: control.resumeHunt, hunt_stop: control.stopHunt }[action];
      const out = await fn(userId, target); // owner-checked inside (404 for others)
      return { ok: true, done: `Hunt ${action.replace('hunt_', '')} done.`, status: out.status ?? null };
    }
    case 'connect_offer': {
      const { requestPlatformConnect } = await import('./connectCards.js');
      const out = await requestPlatformConnect(userId, {
        platform: String(args.platform ?? '').toLowerCase(),
        reason: args.description ?? '', chatId,
        ...(source === 'voice' && args.callId ? { callId: args.callId } : {}),
      });
      return { ok: true, ...out, done: out.alreadyConnected ? 'Already connected.' : 'Connect card is on screen.' };
    }
    default:
      return { ok: false, error: `Unknown account action "${action}".` };
  }
}
