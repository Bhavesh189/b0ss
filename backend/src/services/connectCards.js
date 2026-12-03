/**
 * Asking the user for connections and secrets from inside a hunt or a call,
 * the way a good assistant does: put the right secure card on screen instead
 * of failing or asking for a paste in chat.
 *
 *   request_platform_connect -> "Connect Bugcrowd" card. Opens the Armory token
 *     dialog in place. When the token is saved AND verified (and the first sync
 *     is done) the waiting hunt resumes on its own.
 *   Guests can't link platforms; they get the "Continue with Google" card first
 *     (the same card then turns into the connect card once they're upgraded).
 *
 * Both are approval-shaped records so chat history, the call screen and the
 * approvals list show one consistent card. They can only be resolved by the
 * real action (a verified connect / a filled vault), never by a bare "Approve".
 */
import { errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { User } from '../db/models/account.js';
import { ArmoryCredential } from '../db/models/secrets.js';
import { PLATFORMS } from './armory.js';
import { userData } from '../storage/userData.js';

export const CONNECT_ACTION = 'armory.connect';

export function availablePlatformIds() {
  return PLATFORMS.filter((p) => p.availability !== 'coming_soon').map((p) => p.id);
}

export async function isPlatformConnected(userId, platform) {
  return Boolean(await ArmoryCredential.exists({ userId, platform, status: 'connected' }));
}

/** The result autopilot tools return when a platform is missing, so the agent knows what to do. */
export function notConnectedResult(platform) {
  const def = PLATFORMS.find((p) => p.id === platform);
  return {
    ok: false,
    code: 'platform_not_connected',
    platform,
    note: `${def?.name ?? platform} is not linked in Armory. Call request_platform_connect({ platform: "${platform}", reason }) to put a secure Connect card on screen. Never ask the user to paste a token in chat.`,
  };
}

/**
 * Creates the connect card. With a jobId the hunt pauses until the platform is
 * linked; without one (voice call) it's just a card.
 */
export async function requestPlatformConnect(userId, { platform, reason = '', chatId = null, jobId = null, callId = null }) {
  const def = PLATFORMS.find((p) => p.id === platform);
  if (!def) throw errors.validation(`Unknown platform "${platform}". Supported: ${availablePlatformIds().join(', ')}`, { field: 'platform' });
  if (def.availability === 'coming_soon') return { ok: false, code: 'not_available', note: `${def.name} support is coming soon; it can't be linked yet.` };
  if (await isPlatformConnected(userId, platform)) return { ok: true, alreadyConnected: true, note: `${def.name} is already linked. Go ahead.` };

  const user = await User.findById(userId, { isGuest: 1 }).lean();
  const needsGoogle = Boolean(user?.isGuest);

  // ONE open card per platform per hunt. Asked again (the user said "hi"
  // twice, or the agent forgot), the card already in the chat is reused: no
  // second card, and the hunt now waits on that one.
  const existing = await dedupeConnectCards(userId, chatId, platform);
  if (existing) {
    if (jobId) await waitOn(userId, existing, jobId);
    return {
      ok: true,
      waiting: Boolean(jobId),
      reused: true,
      approvalId: existing.id,
      card: toCard(existing, needsGoogle),
      note: `The "Connect ${def.name}" card is ALREADY in this chat (sent earlier). Do not send another one. Tell the user in one short line, in their language, that the card is already above: they can Connect (with their ${def.name} API token) or Ignore it.${jobId ? ' The hunt continues by itself once they pick.' : ''}`,
    };
  }

  const { createApproval } = await import('./agentCore.js');
  const approval = await createApproval(userId, {
    chatId,
    jobId,
    title: `Connect ${def.name}`,
    description: reason ? String(reason).slice(0, 400) : `B0SS needs your ${def.name} API token to read your programs and reports.`,
    action: CONNECT_ACTION,
    extra: { platform, platformName: def.name, needsGoogle, callId },
  });
  return {
    ok: true,
    waiting: Boolean(jobId),
    approvalId: approval.id,
    card: toCard(approval, needsGoogle),
    note: needsGoogle
      ? 'The user is a guest. A card asks them to continue with Google first, then link the platform. Tell them briefly.'
      : `A secure "Connect ${def.name}" card is now in the chat. Tell the user in one short line, in their language, that you sent it: open it and connect with their ${def.name} API token (or Ignore it), and you continue by yourself once it is linked.${jobId ? ' The hunt resumes by itself once the token is verified.' : ''}`,
  };
}

/** Points an existing card at the turn that asked again, and pauses that turn on it. */
async function waitOn(userId, approval, jobId) {
  const { Job } = await import('../db/models/ops.js');
  await userData(userId).approvals.patch(approval.id, { jobId: String(jobId), stopped: false });
  await Job.updateOne({ _id: jobId }, { $set: { status: 'waiting', waitingFor: { approvalId: approval.id } } });
}

/**
 * The open connect card for this platform in this hunt (newest), after
 * removing any duplicates that slipped in: extras are closed as `superseded`
 * and every open tab is told, so they disappear from the thread.
 */
export async function dedupeConnectCards(userId, chatId, platform) {
  const open = (await userData(userId).approvals.find((a) => a.action === CONNECT_ACTION && a.platform === platform && a.status === 'pending' && (a.chatId ?? null) === (chatId ?? null)))
    // Keep the FIRST card (it is the one already up in the conversation).
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  if (open.length <= 1) return open[0] ?? null;
  const [keep, ...extras] = open;
  const { toApproval } = await import('./agentCore.js');
  const { appendEvent } = await import('../storage/eventLog.js');
  const { publishUserEvent } = await import('./userEvents.js');
  for (const extra of extras) {
    const closed = await userData(userId).approvals.patch(extra.id, { status: 'superseded', decidedAt: new Date().toISOString(), reason: 'duplicate' });
    if (chatId) await appendEvent(userId, chatId, 'approval', { approval: toApproval(closed) });
    await publishUserEvent(userId, 'approval_updated', { chatId, approval: toApproval(closed) });
    // A turn waiting on the duplicate now waits on the card that stays.
    if (extra.jobId && !keep.jobId) {
      await waitOn(userId, keep, extra.jobId);
      keep.jobId = extra.jobId;
    }
  }
  return keep;
}

/** Every platform with more than one open card in a hunt gets cleaned up (run when a hunt is opened). */
export async function dedupeChatCards(userId, chatId) {
  const open = await userData(userId).approvals.find((a) => a.action === CONNECT_ACTION && a.status === 'pending' && a.chatId === chatId);
  const platforms = [...new Set(open.map((a) => a.platform))].filter((p) => open.filter((a) => a.platform === p).length > 1);
  for (const platform of platforms) await dedupeConnectCards(userId, chatId, platform);
}

/** The user stopped the hunt: its cards stay in the chat but no longer resume anything. */
export async function detachCardsFromStoppedHunt(userId, chatId) {
  const open = await userData(userId).approvals.find((a) => a.action === CONNECT_ACTION && a.status === 'pending' && a.chatId === chatId && a.jobId);
  for (const card of open) await userData(userId).approvals.patch(card.id, { jobId: null, stopped: true });
}

function toCard(approval, needsGoogle) {
  return { kind: 'connect', approvalId: approval.id, platform: approval.platform, platformName: approval.platformName, title: approval.title, description: approval.description, needsGoogle };
}

/** Called after a platform was linked and verified: resolves every open connect card for it. */
export async function resolveConnectCards(userId, platform) {
  const pending = await userData(userId).approvals.find((a) => a.action === CONNECT_ACTION && a.platform === platform && a.status === 'pending');
  if (!pending.length) return 0;
  const { decideApproval } = await import('./agentCore.js');
  for (const approval of pending) {
    await decideApproval(userId, approval.id, 'approved', `${approval.platformName ?? platform} linked and verified`, { internal: true }).catch((err) =>
      logger.warn({ err: err.message }, 'could not resolve connect card'),
    );
  }
  return pending.length;
}
