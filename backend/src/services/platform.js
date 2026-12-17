/**
 * Platform autopilot: find programs, draft reports, submit them, and follow
 * triage on HackerOne and Bugcrowd, using the API tokens the user linked in Armory.
 *
 * What the official hacker APIs actually allow (checked Dec 2026):
 *   HackerOne  POST /hackers/reports            -> files a real report
 *              GET  /hackers/reports/{id}       -> state + activities (comments)
 *              no endpoint for a hacker to post a comment/reply
 *   Bugcrowd   POST /v1/submissions?draft=true  -> creates a DRAFT only (the user
 *              presses Submit on bugcrowd.com); needs the write:draft_submissions
 *              token scope, which Bugcrowd Researcher Success must enable
 *              GET  /v1/submissions/{id}?include=activities
 *              no endpoint to post a comment/reply
 * So replies to triage are always drafted here for the user to send themselves.
 *
 * Safety: nothing leaves B0SS in the user's name without an approval card.
 * The approval is bound to the exact report text (hash): if the draft changes
 * after approval, it is not sent. The submission itself runs server-side when
 * the user taps Approve, not from model output.
 */
import crypto from 'node:crypto';
import { config } from '../config/env.js';
import { errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { ArmoryProgram, ArmoryCredential } from '../db/models/secrets.js';
import { PlatformSubmission } from '../db/models/billing.js';
import { User } from '../db/models/account.js';
import { platformFetch, authFor, getCredentials } from './armory.js';
import { sendEmail, emailConfigured } from './mailer.js';

const SEVERITIES = ['none', 'low', 'medium', 'high', 'critical'];
const bodyHash = (s) => crypto.createHash('sha256').update(`${s.title}\n${s.body}\n${s.impact}\n${s.severity}\n${s.programHandle}`).digest('hex');

function toSubmission(s) {
  return {
    id: String(s._id),
    platform: s.platform,
    programName: s.programName,
    programHandle: s.programHandle,
    title: s.title,
    severity: s.severity,
    cvssVector: s.cvssVector || null,
    asset: s.asset || null,
    findingId: s.findingId || null,
    chatId: s.chatId || null, // which hunt made it (shareStatus filters on this)
    findingFingerprint: s.findingFingerprint || null,
    status: s.status,
    platformReportId: s.platformReportId,
    platformUrl: s.platformUrl,
    platformState: s.platformState,
    error: s.error,
    activities: (s.activities ?? []).slice(-20),
    replyDrafts: s.replyDrafts ?? [],
    lastCheckedAt: s.lastCheckedAt ? new Date(s.lastCheckedAt).toISOString() : null,
    createdAt: s.createdAt?.toISOString?.() ?? null,
    updatedAt: s.updatedAt?.toISOString?.() ?? null,
  };
}

// ---------------------------------------------------------------------------
// Finding programs ("find programs like X")
// ---------------------------------------------------------------------------

/**
 * Ranks the user's synced programs against a free-text request.
 * Matches name, handle, policy text and scope assets/types; bounty-only and
 * asset-type filters are optional.
 */
export async function findPrograms(userId, { query = '', platform, assetType, bountyOnly = false, limit = 10 } = {}) {
  const filter = { userId };
  if (platform) filter.platform = platform;
  if (bountyOnly) filter.offersBounties = true;
  const programs = await ArmoryProgram.find(filter).lean();
  const words = String(query).toLowerCase().split(/[^a-z0-9.*-]+/).filter((w) => w.length > 1);
  const scored = programs
    .filter((p) => p.submissionState !== 'closed' && p.submissionState !== 'disabled')
    .map((p) => {
      const inScope = (p.scopes ?? []).filter((s) => s.inScope);
      if (assetType && !inScope.some((s) => String(s.assetType).toLowerCase().includes(String(assetType).toLowerCase()))) return null;
      const hay = [p.name, p.handle, p.policy, ...inScope.map((s) => `${s.assetType} ${s.identifier} ${s.instruction ?? ''}`)].join(' ').toLowerCase();
      let score = words.length ? words.reduce((n, w) => n + (hay.includes(w) ? (String(p.name).toLowerCase().includes(w) ? 3 : 1) : 0), 0) : 1;
      if (words.length && score === 0) return null;
      if (p.offersBounties) score += 0.5;
      return { p, score, inScope };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.min(25, limit));
  return scored.map(({ p, inScope }) => ({
    programId: String(p._id),
    platform: p.platform,
    name: p.name,
    handle: p.handle,
    url: p.url,
    offersBounties: p.offersBounties,
    bountyRange: p.bountyRange ?? null,
    submissionState: p.submissionState,
    inScopeAssets: inScope.slice(0, 15).map((s) => ({ type: s.assetType, identifier: s.identifier, maxSeverity: s.maxSeverity ?? null })),
  }));
}

// ---------------------------------------------------------------------------
// Drafting and submitting
// ---------------------------------------------------------------------------

function normAsset(v) {
  return String(v ?? '').toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '');
}

function matchesScope(s, a, raw) {
  const id = normAsset(s.identifier);
  if (!id) return false;
  if (id.startsWith('*.')) return a === id.slice(2) || a.endsWith(id.slice(1));
  return a === id || String(s.identifier).toLowerCase() === String(raw).toLowerCase();
}

/** The in-scope entry covering an asset; null if none, or if an out-of-scope entry names it. */
function assetInScope(program, asset) {
  if (!asset) return null;
  const a = normAsset(asset);
  const scopes = program.scopes ?? [];
  if (scopes.some((s) => !s.inScope && matchesScope(s, a, asset))) return null;
  return scopes.find((s) => s.inScope && matchesScope(s, a, asset)) ?? null;
}

/** Saves a report draft. Refuses assets that are not in the program's scope. */
export async function draftReport(userId, chatId, input) {
  const program = await ArmoryProgram.findOne({ _id: input.programId, userId }).lean().catch(() => null);
  if (!program) throw errors.notFound('Program');
  const scope = assetInScope(program, input.asset);
  if (input.asset && !scope) throw errors.validation(`"${input.asset}" is not in scope for ${program.name}. Only in-scope assets can be reported.`, { field: 'asset' });
  const severity = SEVERITIES.includes(String(input.severity).toLowerCase()) ? String(input.severity).toLowerCase() : 'none';
  // Snapshot the linked finding's fingerprint when it can be found in
  // this hunt; an unknown findingId is stored as-is (the approval card
  // then warns it could not be verified) rather than blocking the draft.
  let findingFingerprint = null;
  if (input.findingId && chatId) {
    const { listFindings } = await import('./verification.js');
    const finding = (await listFindings(userId, chatId).catch(() => []))
      .find((r) => r.id === String(input.findingId));
    findingFingerprint = finding?.fingerprint ?? null;
  }
  const sub = await PlatformSubmission.create({
    userId,
    chatId,
    platform: program.platform,
    programId: program._id,
    programHandle: program.platform === 'hackerone' ? program.handle : program.platformProgramId,
    programName: program.name,
    title: String(input.title).slice(0, 250),
    severity,
    cvssVector: input.cvssVector ? String(input.cvssVector).slice(0, 200) : '',
    weaknessId: input.weaknessId ? String(input.weaknessId) : null,
    scopeId: scope?.id ?? null,
    asset: input.asset ?? '',
    findingId: input.findingId ? String(input.findingId).slice(0, 80) : null,
    findingFingerprint,
    body: String(input.body).slice(0, 60000),
    impact: String(input.impact ?? '').slice(0, 20000),
  });
  return toSubmission(sub);
}

export async function updateDraft(userId, submissionId, patch) {
  const sub = await PlatformSubmission.findOne({ _id: submissionId, userId }).catch(() => null);
  if (!sub) throw errors.notFound('Report draft');
  if (!['draft', 'denied', 'failed'].includes(sub.status)) throw errors.conflict('This report was already sent', 'already_sent');
  for (const k of ['title', 'body', 'impact', 'cvssVector']) if (patch[k] !== undefined) sub[k] = String(patch[k]);
  if (patch.severity && SEVERITIES.includes(patch.severity)) sub.severity = patch.severity;
  sub.status = 'draft';
  await sub.save();
  return toSubmission(sub);
}

/**
 * Verification line for the approval card, re-derived from the hunt's
 * findings.json at approval time (never trusted from the draft): the
 * linked finding's class + blind summary, or an explicit
 * not-blind-verified warning. No hard block — the user decides, informed.
 * The bodyHash binding is unchanged: this line is display only.
 */
export async function findingVerificationLine(userId, sub, chatId = null) {
  const huntChatId = chatId ?? sub?.chatId ?? null;
  if (!sub?.findingId) {
    return '⚠️ Not blind-verified: no verify_finding record is linked to this report, so B0SS has not confirmed this bug with a blind treatment/control check.';
  }
  if (!huntChatId) {
    return '⚠️ Not blind-verified: the linked finding could not be re-checked (no hunt chat on this report).';
  }
  const { listFindings, verificationClass } = await import('./verification.js');
  const finding = (await listFindings(userId, huntChatId).catch(() => []))
    .find((r) => r.id === sub.findingId);
  if (!finding) {
    return "⚠️ Not blind-verified: the linked finding was not found in this hunt's findings, so its verification class could not be re-derived.";
  }
  const cls = verificationClass(finding);
  if (cls === 'evidence-verified') {
    const blind = finding.blindCheck ?? {};
    return `✅ Finding verification: evidence-verified — blind check passed (${blind.mode ?? 'live-pair'}, control ${blind.controlKind ?? '?'}, actor ${blind.claimActor ?? '?'}).`;
  }
  const blindNote = finding.blindCheck
    ? ` Blind check ${finding.blindCheck.outcome}${finding.blindCheck.reasons?.length ? ` (${finding.blindCheck.reasons.join(', ')})` : ''}.`
    : ' No blind check has passed for it.';
  return `⚠️ Not blind-verified: the linked finding is ${cls}, not a confirmed bug.${blindNote} Approving sends this report anyway.`;
}

/**
 * Puts an approval card in front of the user. Nothing is sent until they approve.
 * Returns the approval so the agent's tool can pause the hunt on it.
 */
export async function requestSubmission(userId, submissionId, { chatId, jobId }) {
  const sub = await PlatformSubmission.findOne({ _id: submissionId, userId }).catch(() => null);
  if (!sub) throw errors.notFound('Report draft');
  if (!['draft', 'denied', 'failed'].includes(sub.status)) throw errors.conflict(`This report is already ${sub.status}`, 'already_sent');
  await getCredentials(userId, sub.platform); // throws not_connected if the token was removed
  const { createApproval } = await import('./agentCore.js');
  const where = sub.platform === 'hackerone' ? 'HackerOne' : 'Bugcrowd (as a draft you finish on bugcrowd.com)';
  const verificationLine = await findingVerificationLine(userId, sub, chatId);
  const approval = await createApproval(userId, {
    chatId: chatId ?? sub.chatId,
    jobId,
    title: `Submit "${sub.title}" to ${sub.programName}?`,
    description: `Severity: ${sub.severity}${sub.asset ? ` · Asset: ${sub.asset}` : ''}. B0SS will file this report on ${where} in your name.\n${verificationLine}\n\n${sub.body.slice(0, 1500)}${sub.body.length > 1500 ? '…' : ''}`,
    action: 'platform.submit_report',
  });
  const { userData } = await import('../storage/userData.js');
  await userData(userId).approvals.patch(approval.id, { submissionId: String(sub._id), contentHash: bodyHash(sub) });
  sub.status = 'awaiting_approval';
  sub.approvalId = approval.id;
  await sub.save();
  return { approval, submission: toSubmission(sub) };
}

/** Called by decideApproval for platform.* approvals. Runs the real API call on Approve. */
export async function onApprovalDecided(userId, approval, decision) {
  if (approval.action !== 'platform.submit_report' || !approval.submissionId) return null;
  const sub = await PlatformSubmission.findOne({ _id: approval.submissionId, userId });
  if (!sub || sub.approvalId !== approval.id) return null;
  if (decision !== 'approved') {
    sub.status = 'denied';
    await sub.save();
    return toSubmission(sub);
  }
  if (bodyHash(sub) !== approval.contentHash) {
    sub.status = 'failed';
    sub.error = 'The report changed after you approved it, so it was not sent. Ask B0SS to submit it again.';
    await sub.save();
    return toSubmission(sub);
  }
  return submitNow(userId, sub);
}

async function submitNow(userId, sub) {
  // Claim it so a double tap cannot file twice.
  const claimed = await PlatformSubmission.findOneAndUpdate({ _id: sub._id, status: 'awaiting_approval' }, { $set: { status: 'submitting', error: null } }, { returnDocument: 'after' });
  if (!claimed) return toSubmission(sub);
  const creds = await getCredentials(userId, sub.platform);
  const auth = authFor(sub.platform, creds);
  let result;
  try {
    result = sub.platform === 'hackerone' ? await submitHackerOne(sub, auth) : await submitBugcrowd(sub, auth);
  } catch (err) {
    result = { error: err.message ?? 'The platform could not be reached' };
  }
  if (result.error) {
    claimed.status = 'failed';
    claimed.error = String(result.error).slice(0, 500);
  } else {
    claimed.status = result.draft ? 'draft_on_platform' : 'submitted';
    claimed.platformReportId = result.id;
    claimed.platformUrl = result.url;
    claimed.platformState = result.state ?? null;
    claimed.lastCheckedAt = new Date();
  }
  await claimed.save();
  const { notify } = await import('./agentCore.js');
  await notify(userId, {
    type: result.error ? 'report_failed' : 'report_submitted',
    title: result.error ? `Report not sent: ${sub.title}` : result.draft ? `Draft created on Bugcrowd: ${sub.title}. Finish submitting it there.` : `Report filed on HackerOne: ${sub.title}`,
    chatId: sub.chatId,
  }).catch(() => {});
  return toSubmission(claimed);
}

function platformError(r) {
  const d = r.detail;
  const msg = d?.errors?.map?.((e) => e.detail || e.title || e.code).filter(Boolean).join('; ') || d?.message || d?.error || `HTTP ${r.status}`;
  if (r.status === 403 && /insufficient_scope/.test(JSON.stringify(d ?? ''))) return 'Your Bugcrowd API token lacks the write:draft_submissions scope. Bugcrowd Researcher Success has to enable it.';
  return `The platform rejected the report: ${msg}`;
}

async function submitHackerOne(sub, auth) {
  const attributes = {
    team_handle: sub.programHandle,
    title: sub.title,
    vulnerability_information: sub.cvssVector ? `${sub.body}\n\nCVSS: ${sub.cvssVector}` : sub.body,
    impact: sub.impact || 'See report.',
    severity_rating: sub.severity,
    ...(sub.weaknessId && { weakness_id: Number(sub.weaknessId) || sub.weaknessId }),
    ...(sub.scopeId && { structured_scope_id: Number(sub.scopeId) || sub.scopeId }),
  };
  const r = await platformFetch(config.HACKERONE_API_BASE, 'hackers/reports', { auth, method: 'POST', body: { data: { type: 'report', attributes } }, retries: 0, returnErrors: true });
  if (r.__error) return { error: platformError(r) };
  const id = r?.data?.id;
  if (!id) return { error: 'HackerOne did not return a report id' };
  return { id: String(id), url: `https://hackerone.com/reports/${id}`, state: r.data.attributes?.state ?? 'new' };
}

async function submitBugcrowd(sub, auth) {
  const body = {
    engagement_id: sub.programHandle,
    title: sub.title,
    description: [sub.body, sub.impact && `## Impact\n${sub.impact}`, sub.cvssVector && `CVSS: ${sub.cvssVector}`].filter(Boolean).join('\n\n'),
    ...(sub.asset && { bug_url: /^https?:\/\//.test(sub.asset) ? sub.asset : `https://${sub.asset}` }),
    ...(sub.weaknessId && { vulnerability_type: sub.weaknessId }),
    ...(sub.scopeId && { target: sub.scopeId }),
  };
  const r = await platformFetch(config.BUGCROWD_API_BASE, 'submissions', { auth, method: 'POST', query: { draft: 'true' }, body, retries: 0, returnErrors: true });
  if (r.__error) return { error: platformError(r) };
  const data = r?.data ?? r;
  const id = data?.id ?? data?.uuid;
  if (!id) return { error: 'Bugcrowd did not return a submission id' };
  return { id: String(id), url: data?.links?.html ?? data?.attributes?.url ?? `https://bugcrowd.com/submissions/${id}`, state: data?.attributes?.state ?? 'draft', draft: true };
}

// ---------------------------------------------------------------------------
// Status, triage activity and reply drafts
// ---------------------------------------------------------------------------

export async function listSubmissions(userId, { limit = 20 } = {}) {
  const items = await PlatformSubmission.find({ userId }).sort({ updatedAt: -1 }).limit(Math.min(100, limit)).lean();
  return items.map(toSubmission);
}

/**
 * Bounded submission signals for hunt priority ordering (Cycle 4): the most
 * recent 50 submissions reduced to asset / programId / platformState /
 * updatedAt only — no titles, bodies or amounts ever leave this reader.
 */
export async function recentSubmissionSignals(userId, { limit = 50 } = {}) {
  const cap = Math.max(0, Math.min(50, Number.isFinite(limit) ? Math.floor(limit) : 50));
  if (!cap) return [];
  const items = await PlatformSubmission.find(
    { userId },
    { asset: 1, programId: 1, platformState: 1, updatedAt: 1 },
  ).sort({ updatedAt: -1 }).limit(cap).lean();
  return items.map((s) => ({
    asset: s.asset || null,
    programId: s.programId ? String(s.programId) : null,
    platformState: s.platformState ?? null,
    updatedAt: s.updatedAt ? new Date(s.updatedAt).toISOString() : null,
  }));
}

/** Finds a submission by id, platform report id or title words (for "what's the status of my XSS report?"). */
export async function findSubmission(userId, ref) {
  const r = String(ref ?? '').trim();
  if (/^[a-f0-9]{24}$/.test(r)) {
    const byId = await PlatformSubmission.findOne({ _id: r, userId }).lean();
    if (byId) return byId;
  }
  const byPlatform = await PlatformSubmission.findOne({ userId, platformReportId: r }).lean();
  if (byPlatform) return byPlatform;
  const words = r.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  const all = await PlatformSubmission.find({ userId }).sort({ updatedAt: -1 }).limit(200).lean();
  return all.find((s) => words.length && words.every((w) => s.title.toLowerCase().includes(w))) ?? all.find((s) => words.some((w) => s.title.toLowerCase().includes(w))) ?? null;
}

function parseHackerOneActivities(r, myHandle) {
  const list = r?.data?.relationships?.activities?.data ?? [];
  return list
    .filter((a) => a?.attributes && a.attributes.internal !== true)
    .map((a) => {
      const actor = a.relationships?.actor?.data?.attributes?.username ?? null;
      return {
        platformActivityId: String(a.id),
        type: a.type,
        message: String(a.attributes.message ?? '').slice(0, 5000),
        fromProgram: Boolean(actor) && actor !== myHandle,
        at: a.attributes.created_at ? new Date(a.attributes.created_at) : new Date(),
      };
    });
}

function parseBugcrowdActivities(r, myHandle) {
  const included = Array.isArray(r?.included) ? r.included : [];
  return included
    .filter((x) => /activit|comment/i.test(String(x.type)))
    .map((x) => {
      const at = x.attributes ?? {};
      const author = at.author?.username ?? at.author_name ?? at.actor ?? null;
      return {
        platformActivityId: String(x.id),
        type: x.type,
        message: String(at.body ?? at.message ?? at.key ?? '').slice(0, 5000),
        fromProgram: author ? author !== myHandle : true,
        at: at.created_at ? new Date(at.created_at) : new Date(),
      };
    });
}

/** Fetches the latest state + activity from the platform; notifies on new triage messages. */
export async function refreshSubmission(userId, sub, { notifyUser = true } = {}) {
  if (!sub.platformReportId) return { submission: toSubmission(sub), newActivities: [] };
  const cred = await ArmoryCredential.findOne({ userId, platform: sub.platform }).lean();
  if (!cred) return { submission: toSubmission(sub), newActivities: [] };
  const creds = await getCredentials(userId, sub.platform);
  const auth = authFor(sub.platform, creds);
  let state = sub.platformState;
  let fresh = [];
  if (sub.platform === 'hackerone') {
    const r = await platformFetch(config.HACKERONE_API_BASE, `hackers/reports/${encodeURIComponent(sub.platformReportId)}`, { auth, retries: 1 });
    state = r?.data?.attributes?.state ?? state;
    fresh = parseHackerOneActivities(r, cred.accountHandle ?? creds.username);
    // Public disclosure -> Feed (verified by the API itself).
    const { noteHackerOneDisclosure } = await import('./showcase.js');
    await noteHackerOneDisclosure(sub, r).catch((err) => logger.warn({ err: err.message }, 'disclosure publish failed'));
  } else {
    const r = await platformFetch(config.BUGCROWD_API_BASE, `submissions/${encodeURIComponent(sub.platformReportId)}`, { auth, query: { include: 'activities' }, retries: 1 });
    state = r?.data?.attributes?.state ?? state;
    fresh = parseBugcrowdActivities(r, cred.accountHandle);
  }
  const known = new Set((sub.activities ?? []).map((a) => a.platformActivityId));
  const added = fresh.filter((a) => !known.has(a.platformActivityId));
  const update = { platformState: state, lastCheckedAt: new Date() };
  if (state && sub.status === 'draft_on_platform' && !/draft/i.test(state)) update.status = 'submitted';
  const doc = await PlatformSubmission.findOneAndUpdate(
    { _id: sub._id, userId },
    { $set: update, ...(added.length && { $push: { activities: { $each: added } } }) },
    { returnDocument: 'after' },
  );
  const triage = added.filter((a) => a.fromProgram && a.message);
  if (notifyUser && triage.length) await notifyTriage(userId, doc, triage);
  return { submission: toSubmission(doc), newActivities: added };
}

async function notifyTriage(userId, sub, triage) {
  const { notify } = await import('./agentCore.js');
  const platformName = sub.platform === 'hackerone' ? 'HackerOne' : 'Bugcrowd';
  const title = `New reply from ${sub.programName} on "${sub.title}"`;
  await notify(userId, { type: 'triage_reply', title, chatId: sub.chatId }).catch(() => {});
  if (!emailConfigured()) return;
  const { getSettings } = await import('./settings.js');
  const settings = await getSettings(userId).catch(() => ({}));
  if (settings.notifications === false) return;
  const user = await User.findById(userId, { email: 1, isGuest: 1, name: 1 }).lean();
  if (!user?.email || user.isGuest) return;
  const latest = triage[triage.length - 1].message.slice(0, 1500);
  await sendEmail({
    to: user.email,
    subject: `[B0SS] ${title}`,
    text: `Hi ${user.name ?? ''},\n\n${sub.programName} replied on ${platformName} to your report "${sub.title}":\n\n${latest}\n\nOpen B0SS and ask "draft a reply to ${sub.title}", or view it on ${platformName}: ${sub.platformUrl ?? ''}\n\nB0SS · ${config.FRONTEND_URL}`,
  }).catch((err) => logger.warn({ err: err.message }, 'triage email failed'));
}

/** Stores a reply the agent drafted. Neither hacker API can post it, so the user sends it. */
export async function saveReplyDraft(userId, submissionId, { text, inReplyTo = null }) {
  const sub = await PlatformSubmission.findOne({ _id: submissionId, userId });
  if (!sub) throw errors.notFound('Report');
  const draft = { id: `rpl_${crypto.randomBytes(6).toString('hex')}`, inReplyTo, text: String(text).slice(0, 20000), status: 'draft', createdAt: new Date() };
  sub.replyDrafts.push(draft);
  await sub.save();
  return { draft, sendable: false, note: `${sub.platform === 'hackerone' ? 'HackerOne' : 'Bugcrowd'}'s hacker API has no endpoint for posting replies, so the user has to paste this on the report page: ${sub.platformUrl ?? ''}` };
}

/** Background poll: checks open submissions for new triage activity. Called by the worker. */
export async function pollSubmissions({ batch = 20 } = {}) {
  const minutes = config.PLATFORM_POLL_MINUTES;
  if (!minutes) return 0;
  const due = new Date(Date.now() - minutes * 60 * 1000);
  const subs = await PlatformSubmission.find({
    status: { $in: ['submitted', 'draft_on_platform'] },
    platformReportId: { $ne: null },
    platformState: { $nin: ['resolved', 'duplicate', 'informative', 'not-applicable', 'spam', 'closed'] },
    $or: [{ lastCheckedAt: null }, { lastCheckedAt: { $lt: due } }],
  }).sort({ lastCheckedAt: 1 }).limit(batch);
  let checked = 0;
  for (const sub of subs) {
    try {
      await refreshSubmission(String(sub.userId), sub);
      checked += 1;
    } catch (err) {
      await PlatformSubmission.updateOne({ _id: sub._id }, { $set: { lastCheckedAt: new Date() } });
      logger.warn({ err: err.message, platform: sub.platform }, 'report status check failed');
      if (err.code === 'rate_limited') break; // back off this round
    }
  }
  return checked;
}

let timer = null;
/** Starts the triage poller (once per process). */
export function startPlatformPoller() {
  if (timer || !config.PLATFORM_POLL_MINUTES) return;
  const every = Math.max(60_000, Math.min(config.PLATFORM_POLL_MINUTES * 60_000, 15 * 60_000) / 3);
  timer = setInterval(async () => {
    await pollSubmissions().catch((err) => logger.warn({ err: err.message }, 'report poller failed'));
    const { pollDisclosures } = await import('./showcase.js');
    await pollDisclosures().catch((err) => logger.warn({ err: err.message }, 'disclosure poller failed'));
  }, every);
  timer.unref?.();
}
export function stopPlatformPoller() {
  if (timer) clearInterval(timer);
  timer = null;
}

export { toSubmission };
