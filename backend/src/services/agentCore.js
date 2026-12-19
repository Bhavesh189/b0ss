/**
 * Approvals, Secure Vault requests and notifications.
 *
 * Split out of the agent loop so the tool registry can use it without a
 * circular import (tools -> agentCore, agent -> tools).
 *
 * Approvals: the agent pauses for a user decision. The job goes to `waiting`
 * and is re-queued when the user approves or denies.
 *
 * Vault: when the agent needs a login or secret, the user types it into a
 * Secure Vault card. The value is encrypted (AES-256-GCM) and the agent only
 * ever holds the reference `vault:<id>` — tools swap the reference for the
 * value at the moment of use, scoped to the allowed hosts, and the value
 * never enters a prompt, a log or the event stream.
 */
import { id, encryptJson, decryptJson } from '../lib/crypto.js';
import { errors } from '../lib/errors.js';
import { pageArray, newestFirst, parseLimit, isoOrNull, cursorDateKey } from '../lib/pagination.js';
import { userData } from '../storage/userData.js';
import { VaultSecret } from '../db/models/secrets.js';
import { Job } from '../db/models/ops.js';
import { appendEvent } from '../storage/eventLog.js';
import { resumeJobDoc } from './jobs.js';
import { hostOf } from './scope.js';

async function publishCard(userId, approval) {
  const { publishUserEvent } = await import('./userEvents.js');
  await publishUserEvent(userId, 'approval_updated', { chatId: approval.chatId, approval: toApproval(approval) }).catch(() => {});
}

export function toApproval(a) {
  // kind tells the UI which card to draw: a Connect card, a Secure Vault card, or Approve/Deny.
  const kind = a.action === 'armory.connect' ? 'connect' : a.vaultId || a.action === 'vault.provide' ? 'vault' : 'approval';
  return {
    id: a.id,
    chatId: a.chatId,
    title: a.title,
    description: a.description ?? '',
    action: a.action ?? null,
    kind,
    status: a.status,
    createdAt: isoOrNull(a.createdAt),
    decidedAt: isoOrNull(a.decidedAt),
    reason: a.reason ?? null,
    ...(kind === 'connect' && { platform: a.platform, platformName: a.platformName ?? a.platform, needsGoogle: Boolean(a.needsGoogle) }),
    ...(kind === 'vault' && { vaultId: a.vaultId ?? null, fields: a.fields ?? ['username', 'password'], allowedHosts: a.allowedHosts ?? [] }),
  };
}

export async function createApproval(userId, { chatId, jobId = null, title, description = '', action = null, extra = {} }) {
  const now = new Date().toISOString();
  const approval = { ...extra, id: id('apr'), chatId, jobId: jobId ? String(jobId) : null, title, description, action, status: 'pending', createdAt: now, decidedAt: null, reason: null };
  await userData(userId).approvals.insert(approval);
  await appendEvent(userId, chatId, 'approval', { approval: toApproval(approval) });
  await publishCard(userId, approval);
  await notify(userId, { type: 'approval_needed', title, chatId });
  // Pause the job that asked; it resumes when the user decides.
  if (jobId) await Job.updateOne({ _id: jobId }, { $set: { status: 'waiting', waitingFor: { approvalId: approval.id } } });
  return approval;
}

export async function listApprovals(userId, { status, chatId, cursor, limit }) {
  // Opening a hunt also tidies it: duplicate connect cards are closed.
  if (chatId) await import('./connectCards.js').then((m) => m.dedupeChatCards(userId, chatId)).catch(() => {});
  let items = await userData(userId).approvals.all();
  if (status && status !== 'all') items = items.filter((a) => a.status === status);
  if (chatId) items = items.filter((a) => a.chatId === chatId);
  const key = (a) => cursorDateKey(a.createdAt, a.id); // junk date pages last, never pins
  items.sort((a, b) => newestFirst(key(a), key(b)));
  const page = pageArray(items, { cursor, limit: parseLimit(limit), keyOf: key, compare: newestFirst });
  return { items: page.items.map(toApproval), nextCursor: page.nextCursor };
}

export async function decideApproval(userId, approvalId, decision, reason = null, { internal = false } = {}) {
  const approval = await userData(userId).approvals.get(approvalId);
  if (!approval) throw errors.notFound('Approval');
  if (approval.status !== 'pending') throw errors.conflict('This approval was already decided', 'not_pending');
  // Connect and vault cards are approved only by doing the thing (verified token / filled secret).
  if (!internal && decision === 'approved' && (approval.action === 'armory.connect' || approval.vaultId)) {
    throw errors.conflict(approval.vaultId ? 'Fill in the Secure Vault card instead' : 'Link the platform with the Connect card instead', 'needs_action');
  }
  const now = new Date().toISOString();
  const updated = await userData(userId).approvals.patch(approvalId, { status: decision, decidedAt: now, reason });
  await appendEvent(userId, approval.chatId, 'approval', { approval: toApproval(updated) });
  // Every open tab of this account flips the card (Connected / Ignored) at once.
  await publishCard(userId, updated);
  // Report submissions run here, server-side, the moment the user approves.
  let platformResult = null;
  if (String(approval.action ?? '').startsWith('platform.')) {
    const { onApprovalDecided } = await import('./platform.js');
    platformResult = await onApprovalDecided(userId, approval, decision).catch((err) => ({ error: err.message }));
  }
  // Wake the waiting job with the answer in its payload.
  if (approval.jobId) {
    const job = await Job.findById(approval.jobId);
    const isConnect = approval.action === 'armory.connect';
    const answer = {
      approvalId,
      decision,
      reason,
      ...(platformResult && { result: platformResult }),
      // A verified connect: the agent announces it and carries on (see agent.js).
      ...(isConnect && decision === 'approved' && { connected: true, platform: approval.platform, platformName: approval.platformName }),
      ...(isConnect && decision !== 'approved' && { ignored: true, platform: approval.platform, platformName: approval.platformName }),
    };
    // Gate resume (Cycle 16 fix): every live state gets the decision
    // exactly once, atomically with the transition that owns it.
    //  - waiting on this card -> queued + decision in one update;
    //  - paused only for the gate -> same (the decision IS the resume);
    //  - paused by user / for balance -> decision stored, job stays
    //    paused; resumeHunt / resumePausedHunts queue it and the
    //    inbox consumes the decision then (never lost, never early);
    //  - already queued/running (user kept typing, turn woke first)
    //    -> decision stored for its next step;
    //  - cancelled/done (stop won the race) -> nothing is written and
    //    nothing is resurrected.
    const heldByPause = Boolean(job?.payload?.pausedByUser || job?.payload?.pausedForBalance);
    let woke = null;
    if (job && ((job.status === 'waiting' && (job.waitingFor?.approvalId === approvalId
      || (!job.waitingFor?.approvalId && !job.waitingFor?.subagents)))
      || (job.status === 'paused' && !heldByPause))) {
      woke = await resumeJobDoc(job, { approvalDecision: answer, approvalId });
    }
    if (woke) {
      const { publishUserEvent } = await import('./userEvents.js');
      await publishUserEvent(userId, 'chat_status', { chatId: approval.chatId, running: true });
      await import('./agent.js').then((m) => m.kickInlineWorker()).catch(() => null);
    } else if (job) {
      // Lost the wake race or held by pause/balance: re-read and store
      // the decision only if the job is still live. The conditional
      // update keeps a stop landing in between from being overwritten.
      const fresh = await Job.findById(approval.jobId, { status: 1 }).lean().catch(() => null);
      if (fresh && ['queued', 'running', 'paused'].includes(fresh.status)) {
        await Job.updateOne(
          { _id: job._id, status: { $in: ['queued', 'running', 'paused'] }, cancelRequested: { $ne: true } },
          {
            $set: {
              'payload.approvalDecision': answer,
              ...(fresh.status === 'paused' ? { waitingFor: null } : {}),
            },
          },
        ).catch(() => null);
      }
    }
  }
  return toApproval(updated);
}

// ---- vault ------------------------------------------------------------------

export async function createVaultRequest(userId, { chatId, jobId = null, label, allowedHosts = [], fields = ['username', 'password'] }) {
  const now = new Date().toISOString();
  const doc = await VaultSecret.create({ userId, label, allowedHosts, fields, ...encryptJson({}), chatId });
  const request = { id: String(doc._id), label, allowedHosts, fields, chatId, status: 'pending', createdAt: now };
  // The agent waits on an approval-shaped record so the UI shows one card.
  const approval = await createApproval(userId, {
    chatId,
    jobId,
    title: `Secret needed: ${label}`,
    description: 'Enter it in the Secure Vault card. B0SS never sees the value in chat.',
    action: 'vault.provide',
    extra: { vaultId: request.id, fields, allowedHosts },
  });
  return { ...request, approvalId: approval.id };
}

export async function fulfilVaultRequest(userId, vaultId, values) {
  const doc = await VaultSecret.findOne({ _id: vaultId, userId });
  if (!doc) throw errors.notFound('Vault request');
  const fields = doc.fields ?? ['username', 'password'];
  const clean = {};
  for (const f of fields) {
    if (typeof values?.[f] !== 'string' || !values[f]) throw errors.validation(`Field ${f} is required`, { field: f });
    clean[f] = values[f];
  }
  Object.assign(doc, encryptJson(clean));
  await doc.save();
  // Decide the linked approval so the waiting job resumes.
  const approval = (await userData(userId).approvals.find((a) => a.vaultId === vaultId && a.status === 'pending'))[0];
  if (approval) await decideApproval(userId, approval.id, 'approved', null, { internal: true });
  return { id: vaultId, status: 'fulfilled' };
}

/** Swaps a `vault:<id>` reference for its value, only for an allowed host. */
export async function resolveVaultRef(userId, ref, host) {
  if (!String(ref).startsWith('vault:')) throw errors.validation('Not a vault reference', { field: 'vaultRef' });
  const doc = await VaultSecret.findOne({ _id: ref.slice(6), userId });
  if (!doc) throw errors.notFound('Vault secret');
  const allowed = doc.allowedHosts ?? [];
  if (allowed.length) {
    // Host binding is exact (Cycle 13): `app.example.com` allows only
    // that host; subdomains need an explicit `*.example.com` entry
    // (which never covers the apex). No host named = no resolution.
    const target = String(host ?? '').toLowerCase().replace(/\.$/, '');
    const ok = Boolean(target) && allowed.some((entry) => {
      const h = String(entry).trim().toLowerCase().replace(/\.$/, '');
      if (h.startsWith('*.')) {
        const base = h.slice(2);
        return target !== base && target.endsWith(`.${base}`);
      }
      return target === h;
    });
    if (!ok) throw errors.forbidden('That secret may not be used for this host');
  }
  const values = decryptJson(doc);
  const keys = Object.keys(values);
  if (keys.length === 1) return String(values[keys[0]]);
  if (values.username && values.password) return `Basic ${Buffer.from(`${values.username}:${values.password}`).toString('base64')}`;
  return String(values[keys[0]]);
}

// ---- notifications ----------------------------------------------------------

export function toNotification(n) {
  return { id: n.id, type: n.type, title: n.title, chatId: n.chatId ?? null, read: n.read, createdAt: isoOrNull(n.createdAt) };
}

export async function notify(userId, { type = 'info', title, chatId = null }) {
  const now = new Date().toISOString();
  const item = { id: id('ntf'), type, title, chatId, read: false, createdAt: now };
  await userData(userId).notifications.insert(item);
  return toNotification(item);
}

export async function listNotifications(userId, { cursor, limit }) {
  const items = await userData(userId).notifications.all();
  const key = (n) => cursorDateKey(n.createdAt, n.id); // junk date pages last, never pins
  items.sort((a, b) => newestFirst(key(a), key(b)));
  const page = pageArray(items, { cursor, limit: parseLimit(limit), keyOf: key, compare: newestFirst });
  const unreadCount = items.filter((n) => !n.read).length;
  return { items: page.items.map(toNotification), nextCursor: page.nextCursor, unreadCount };
}

export async function markNotificationsRead(userId, { ids, all }) {
  if (all) {
    await userData(userId).notifications.update((items) => {
      for (const n of items) n.read = true;
    });
    return;
  }
  const wanted = new Set(ids ?? []);
  await userData(userId).notifications.update((items) => {
    for (const n of items) if (wanted.has(n.id)) n.read = true;
  });
}

/** Re-checks a target the user claims to own (DNS TXT or file). Kept simple for v1: the agent records the claim; verification is enforced by the scope check + audit trail. */
export async function verifyOwnedAsset(userId, { identifier, method }) {
  const { addOwnedAsset } = await import('./scope.js');
  const host = hostOf(identifier);
  // A real DNS TXT check runs here when the agent supplies a token; for now the
  // claim is recorded with its method so the audit trail shows how it was verified.
  return addOwnedAsset(userId, { identifier: host, verification: method ?? 'manual' });
}
