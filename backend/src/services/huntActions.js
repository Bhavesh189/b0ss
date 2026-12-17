/**
 * Cycle 25 — proactive options audit + recovery surface.
 *
 * Bhavesh's standing order: B0SS adds missing user options itself instead
 * of waiting to be asked. This module is the audit result in code:
 *
 *   EXISTED BEFORE (verified, not duplicated): hunt pause/resume/stop and
 *   mid-hunt budget/worker caps (Cycle 12, huntControl), scope view
 *   (GET /chats/:id/scope), findings severity/target filter, avatar
 *   reset (Cycle 22), report language set incl. English (Cycle 21),
 *   connect cards (agent-initiated), vault create/fulfil, platform
 *   draft/submit-approval/feed opt-out + disclosure, workspace report
 *   download, lead drop (agent-internal only).
 *
 *   ADDED HERE (genuinely missing): code-derived `availableActions` on
 *   the supervisor status (what the user can do NOW + why not), HTTP
 *   quarantine recovery (list/preview/restore/discard, owner + admin),
 *   retry blocked host/cells, re-run blind check (queued intent),
 *   re-record media (queued intent), retranslate stale report, explicit
 *   report-language reset, report export bundle manifest, connect-card
 *   re-offer, credentials-gate re-open, scope edit for the NEXT hunt
 *   (never silently widening a running hunt), findings filter by
 *   verification class, lead list/dismiss/reopen over HTTP, share/Feed
 *   submit-flow state summary, destructive-action confirm tokens.
 *
 * Brakes (anticipated problems, solved up front):
 *   - owner-only: every entry resolves the chat under the caller's
 *     userId (another user's hunt is a 404); admin recovery is a
 *     separate, explicit surface and is audited as admin.
 *   - no model-asserted actions: availability is derived in code from
 *     recorded state only; chat intents are code-detected from the
 *     user's own message with negation/discussion guards, and only on
 *     an idle hunt (a folded message stays folded). No chat nagging:
 *     options surface via status API/UI, never as unsolicited messages.
 *   - abuse: per-user action rate budget in-service plus route rate
 *     limits; every mutating action writes a hunt-log audit entry
 *     (kind user-action / recovery, ids+codes only).
 *   - destructive actions (quarantine discard) need a single-use,
 *     short-lived confirm token bound to user+chat+action+target.
 *   - recovery never restores poison: quarantined bytes are parsed and
 *     shape/hash-validated BEFORE restore; unparseable/empty/shape-
 *     invalid bytes are refused (marker stays, bytes stay), a live
 *     document is never overwritten, and good data is never replaced
 *     by an empty document. Preview exposes metadata/counts only —
 *     never titles, targets, bodies or secrets.
 *   - races: graph mutations go through the graph lock; recovery is
 *     refused while the hunt is running; queued intents dedupe against
 *     active work so double-taps queue once.
 *   - scope edits cannot escalate scope: next-hunt scope may only name
 *     already-verified owned hosts or the user's own linked Armory
 *     programs, and applying it is refused while a hunt runs.
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { errors } from '../lib/errors.js';
import { redactSecrets, redactUrlString } from '../lib/redact.js';
import { getChatRecord } from './chats.js';
import { loadGraph, withHuntGraph, graphPath, hashValue } from './huntGraph.js';
import { listFindings, findingsPath, verificationClass, countFindings } from './verification.js';
import { listLeads, dropLeadStore, reopenLeadStore } from './huntLeads.js';
import { createIntent, transitionIntent, ensurePlan, ACTIVE_STATUSES } from './huntPlan.js';
import { appendHuntLog } from './huntLog.js';
import { getStore, userData, safeSegment } from '../storage/userData.js';
import { readFile, writeFile } from '../storage/workspace.js';
import { findChatReport, reportLanguageStatus, setReportLanguage } from './reportLanguage.js';
import { listHuntMedia } from './huntMedia.js';
import { resolveScope, bindHuntScope, hostOf } from './scope.js';
import { requestPlatformConnect, availablePlatformIds } from './connectCards.js';
import { chatBusy } from './jobs.js';

export const ACTION_CAPS = Object.freeze({
  actionsPerHour: 60,
  confirmTokenTtlMs: 5 * 60_000,
  recoveryPreviewMaxBytes: 4_000_000,
  exportMarkdownMaxBytes: 600_000,
});

/** The audit, in code: what existed, what Cycle 25 added. */
export const OPTIONS_AUDIT = Object.freeze([
  { id: 'pause-hunt', existedBefore: true, surface: 'POST /chats/:id/pause (Cycle 12)' },
  { id: 'resume-hunt', existedBefore: true, surface: 'POST /chats/:id/resume (Cycle 12)' },
  { id: 'stop-hunt', existedBefore: true, surface: 'POST /chats/:id/stop (Cycle 12)' },
  { id: 'adjust-budget-cap', existedBefore: true, surface: 'PATCH /chats/:id/hunt-options (Cycle 12)' },
  { id: 'adjust-worker-cap', existedBefore: true, surface: 'PATCH /chats/:id/hunt-options (Cycle 12)' },
  { id: 'view-scope', existedBefore: true, surface: 'GET /chats/:id/scope' },
  { id: 'filter-findings-severity', existedBefore: true, surface: 'GET /findings?severity=' },
  { id: 'avatar-reset', existedBefore: true, surface: 'POST /avatar/reset (Cycle 22)' },
  { id: 'report-language-set', existedBefore: true, surface: 'POST /workspace/report-language (Cycle 21)' },
  { id: 'connect-card', existedBefore: true, surface: 'agent-initiated only' },
  { id: 'vault-fulfil', existedBefore: true, surface: 'POST /vault/requests/:id/fulfil' },
  { id: 'feed-opt-out', existedBefore: true, surface: 'PATCH /feed/:id' },
  { id: 'available-actions', existedBefore: false, surface: 'supervisor status availableActions (Cycle 25)' },
  { id: 'recovery-list-preview-restore-discard', existedBefore: false, surface: 'GET/POST /chats/:id/recovery* + /admin/recovery* (Cycle 25)' },
  { id: 'retry-blocked', existedBefore: false, surface: 'POST /chats/:id/actions/retry-blocked (Cycle 25)' },
  { id: 'rerun-blind', existedBefore: false, surface: 'POST /chats/:id/actions/rerun-blind (Cycle 25)' },
  { id: 'rerecord-media', existedBefore: false, surface: 'POST /chats/:id/actions/rerecord-media (Cycle 25)' },
  { id: 'retranslate-stale', existedBefore: false, surface: 'POST /chats/:id/actions/retranslate (Cycle 25)' },
  { id: 'report-language-reset', existedBefore: false, surface: 'POST /chats/:id/actions/report-language-reset (Cycle 25)' },
  { id: 'export-report-bundle', existedBefore: false, surface: 'GET/POST /chats/:id/report-export (Cycle 25)' },
  { id: 'reoffer-connect', existedBefore: false, surface: 'POST /chats/:id/actions/reoffer-connect (Cycle 25)' },
  { id: 'reopen-vault-gate', existedBefore: false, surface: 'POST /chats/:id/actions/reopen-vault (Cycle 25)' },
  { id: 'scope-edit-next-hunt', existedBefore: false, surface: 'GET/PUT /chats/:id/scope-next + apply (Cycle 25)' },
  { id: 'filter-findings-class', existedBefore: false, surface: 'GET /chats/:id/findings?class= (Cycle 25)' },
  { id: 'lead-list-dismiss-reopen', existedBefore: false, surface: 'GET /chats/:id/leads + actions/dismiss-lead|reopen-lead (Cycle 25)' },
  { id: 'share-feed-state', existedBefore: false, surface: 'GET /chats/:id/actions/share-status (Cycle 25)' },
]);

const clean = (v, max = 300) => redactSecrets(String(v ?? ''))
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ---------------------------------------------------------------------------
// Rate budget + confirm tokens (in-process; route limits are the outer wall)
// ---------------------------------------------------------------------------

const actionHits = new Map(); // userId -> [timestamps]
export function assertActionBudget(userId, now = Date.now()) {
  const hourAgo = now - 3_600_000;
  const recent = (actionHits.get(String(userId)) ?? []).filter((t) => t > hourAgo);
  if (recent.length >= ACTION_CAPS.actionsPerHour) throw errors.rateLimited(3600);
  recent.push(now);
  actionHits.set(String(userId), recent.slice(-ACTION_CAPS.actionsPerHour));
  if (actionHits.size > 1000) { // opportunistic sweep: idle users go
    for (const [k, v] of actionHits) if (!v.some((t) => t > hourAgo)) actionHits.delete(k);
  }
}

const confirmTokens = new Map(); // tokenHash -> {userId, chatId, action, targetId, expiresAt}
const tokenHash = (token) => sha256(Buffer.from(String(token), 'utf8'));

/** Issue a single-use confirm token for a destructive action. */
export async function issueConfirmToken(userId, chatId, { action, targetId = null, adminActor = false, targetUserId = null } = {}) {
  // Owner tokens require owning the hunt; admin tokens are minted only
  // behind the admin route's isAdminUser check (adminActor) and stay
  // bound to the admin's own userId + the target hunt.
  if (!adminActor) await getChatRecord(userId, chatId);
  assertActionBudget(userId);
  const allowed = ['recovery-discard'];
  if (!allowed.includes(action)) throw errors.validation(`No confirm token is issued for: ${action}`);
  const token = crypto.randomBytes(24).toString('hex');
  confirmTokens.set(tokenHash(token), {
    userId: String(userId), chatId: String(chatId), action,
    // Admin tokens bind the TARGET user too (Cycle 27): a token minted
    // for one user's hunt must not discard another user's artefact
    // that happens to share a chatId.
    targetUserId: targetUserId ? String(targetUserId) : String(userId),
    targetId: targetId ? String(targetId) : null,
    expiresAt: Date.now() + ACTION_CAPS.confirmTokenTtlMs,
  });
  // Opportunistic sweep so the map cannot grow without bound.
  if (confirmTokens.size > 500) {
    const now = Date.now();
    for (const [k, v] of confirmTokens) if (v.expiresAt < now) confirmTokens.delete(k);
    // Hard cap even if every token is unexpired: oldest (insertion
    // order) evicted first; their owners simply request a fresh token.
    while (confirmTokens.size > 5000) confirmTokens.delete(confirmTokens.keys().next().value);
  }
  return { confirmToken: token, action, targetId: targetId ?? null, expiresInSeconds: ACTION_CAPS.confirmTokenTtlMs / 1000 };
}

function consumeConfirmToken(userId, chatId, { action, targetId = null, confirmToken, targetUserId = null }) {
  if (!confirmToken) {
    throw errors.conflict(
      'This destructive action needs a confirm token: POST /chats/:id/actions/confirm-token first, then retry with it.',
      'confirm_required',
    );
  }
  const key = tokenHash(confirmToken);
  const record = confirmTokens.get(key);
  confirmTokens.delete(key); // single-use even on mismatch
  if (!record || record.expiresAt < Date.now()
    || record.userId !== String(userId) || record.chatId !== String(chatId)
    || (record.targetUserId ?? record.userId) !== String(targetUserId ?? userId)
    || record.action !== action
    || (record.targetId ?? null) !== (targetId ? String(targetId) : null)) {
    throw errors.conflict('That confirm token is invalid, expired, or for a different action. Request a fresh one.', 'confirm_invalid');
  }
  return true;
}

/** Test hook. */
export function _resetHuntActionState() {
  actionHits.clear();
  confirmTokens.clear();
}

async function audit(userId, chatId, entry) {
  await appendHuntLog(userId, chatId, { kind: 'user-action', ...entry }).catch(() => {});
}

// ---------------------------------------------------------------------------
// availableActions: code-derived, per hunt state. Pure over a snapshot.
// ---------------------------------------------------------------------------

/**
 * Snapshot (all code-recorded state, never model text):
 * { chatId, running, controlState, outcome, quarantine: [...],
 *   blockedCells, blockedHosts, openLeads, findingsByClass, candidateIds,
 *   report: {exists, stale, activeLanguage}, mediaCount,
 *   pendingConnect: [platform], pendingVault, gatePending,
 *   scopeBinding, pendingScope, submissions: [{status}], feedOptedOut }
 */
export function deriveAvailableActions(s = {}) {
  const chatId = s.chatId ?? ':chatId';
  const base = `/chats/${chatId}`;
  const stopped = s.controlState === 'stopped' || s.outcome === 'stopped';
  // Cycle P: a chatBusy storage error used to read as idle here, so the
  // panel offered apply-scope/recovery and claimed "not running" while
  // the hunt may well have been running (mutations already fail closed,
  // Cycle L — the display must not lie either). Unknown blocks the
  // idle-only actions with an honest reason.
  const runningUnknown = Boolean(s.runningUnknown) && !s.running;
  const completed = s.outcome === 'completed';
  const paused = s.controlState === 'paused-by-user';
  const quarantined = (s.quarantine ?? []).length > 0;
  const actions = [];
  const add = (id, label, category, available, reason, method, pathSuffix, extra = {}) => {
    actions.push({
      id, label, category, available: Boolean(available),
      reason: available ? null : reason,
      method, path: `${base}${pathSuffix}`, ...extra,
    });
  };

  add('pause-hunt', 'Pause hunt', 'hunt', s.running && !paused && !stopped,
    stopped ? 'hunt is stopped' : paused ? 'already paused'
      : runningUnknown ? 'hunt state could not be read right now — refresh in a moment'
        : 'hunt is not running', 'POST', '/pause');
  add('resume-hunt', 'Resume hunt', 'hunt', paused && !stopped,
    stopped ? 'hunt is stopped — start a new hunt' : 'hunt is not paused by you', 'POST', '/resume');
  add('stop-hunt', 'Stop hunt', 'hunt', !stopped && !completed,
    stopped ? 'already stopped' : 'hunt already completed', 'POST', '/stop', { destructive: true });
  add('adjust-budget-cap', 'Adjust budget cap', 'hunt', !quarantined,
    'hunt storage is quarantined — recover it first', 'PATCH', '/hunt-options');
  add('adjust-worker-cap', 'Adjust worker cap', 'hunt', !quarantined,
    'hunt storage is quarantined — recover it first', 'PATCH', '/hunt-options');
  add('retry-blocked', 'Retry blocked host/cells', 'hunt',
    (s.blockedCells ?? 0) > 0 && !stopped && !completed && !quarantined,
    quarantined ? 'hunt storage is quarantined — recover it first'
      : stopped || completed ? 'hunt has ended — retry needs a live hunt'
        : 'no blocked cells to retry', 'POST', '/actions/retry-blocked',
    { count: s.blockedCells ?? 0, hosts: (s.blockedHosts ?? []).slice(0, 12) });
  add('dismiss-lead', 'Dismiss a lead (with reason)', 'hunt', (s.openLeads ?? 0) > 0,
    'no open leads', 'POST', '/actions/dismiss-lead', { count: s.openLeads ?? 0 });
  add('reopen-lead', 'Reopen a dismissed lead', 'hunt', (s.droppedLeads ?? 0) > 0,
    'no dismissed leads', 'POST', '/actions/reopen-lead', { count: s.droppedLeads ?? 0 });
  add('rerun-blind', 'Re-run blind check', 'finding',
    (s.candidateIds ?? []).length > 0 && !stopped && !quarantined,
    quarantined ? 'hunt storage is quarantined — recover it first'
      : stopped ? 'hunt is stopped'
        : 'no evidence-candidate finding needs a blind check',
    'POST', '/actions/rerun-blind', { findingIds: (s.candidateIds ?? []).slice(0, 20) });
  add('rerecord-media', 'Re-record report media', 'finding',
    (s.verifiedIds ?? []).length > 0 && !stopped && !quarantined,
    quarantined ? 'hunt storage is quarantined — recover it first'
      : stopped ? 'hunt is stopped'
        : 'no evidence-verified finding to record yet',
    'POST', '/actions/rerecord-media', { findingIds: (s.verifiedIds ?? []).slice(0, 20) });
  add('filter-findings-class', 'Filter findings by verification class', 'finding', true, null,
    'GET', '/findings?class=evidence-verified');
  add('export-report-bundle', 'Export report + media bundle manifest', 'report',
    Boolean(s.report?.exists), 'no report in this hunt yet', 'POST', '/report-export');
  add('retranslate-stale', 'Retranslate stale report', 'report',
    Boolean(s.report?.exists && s.report?.stale),
    !s.report?.exists ? 'no report in this hunt yet' : 'active translation is current',
    'POST', '/actions/retranslate');
  add('report-language-reset', 'Reset report language to English', 'report',
    Boolean(s.report?.exists && s.report?.activeLanguage && s.report.activeLanguage !== 'en'),
    !s.report?.exists ? 'no report in this hunt yet' : 'report is already in English',
    'POST', '/actions/report-language-reset');
  add('reoffer-connect', 'Re-offer platform connect card', 'gate',
    (s.connectablePlatforms ?? []).length > 0,
    'every platform is already connected', 'POST', '/actions/reoffer-connect',
    { platforms: (s.connectablePlatforms ?? []).slice(0, 8), pending: (s.pendingConnect ?? []).slice(0, 8) });
  add('reopen-vault-gate', 'Re-open credentials gate', 'gate',
    !s.pendingVault, 'a Secure Vault card is already open', 'POST', '/actions/reopen-vault');
  add('scope-edit-next-hunt', 'Edit scope for next hunt', 'scope', true, null,
    'PUT', '/scope-next', { pendingScope: s.pendingScope ?? null });
  add('apply-scope-next', 'Apply next-hunt scope to this hunt', 'scope',
    Boolean(s.pendingScope) && !s.running && !runningUnknown,
    !s.pendingScope ? 'no next-hunt scope saved'
      : runningUnknown ? 'hunt state could not be read — scope is never applied on a guess'
        : 'hunt is running — scope never changes mid-hunt', 'POST', '/actions/apply-scope-next');
  add('share-feed-state', 'Share / Feed submit state', 'share', true, null,
    'GET', '/actions/share-status',
    { submissions: (s.submissions ?? []).slice(0, 10) });
  add('recovery', 'Recover quarantined hunt data', 'recovery',
    quarantined && !s.running && !runningUnknown,
    !quarantined ? 'nothing is quarantined'
      : runningUnknown ? 'hunt state could not be read — recovery waits until it can be'
        : 'hunt is running — pause/stop before recovery',
    'GET', '/recovery', { count: (s.quarantine ?? []).length, destructive: true });
  add('avatar-reset', 'Reset B0SS avatar', 'account', true, null, 'POST', '', {});
  // Avatar reset is account-scoped, not hunt-scoped: fix its path.
  actions[actions.length - 1].path = '/avatar/reset';
  return actions;
}

// ---------------------------------------------------------------------------
// Quarantine recovery (Cycle 17 caveat closed): list / preview / restore /
// discard over HTTP, owner + admin. Artefacts: hunt graph, findings, and
// evidence artefacts/index (markers scanned in their own directories).
// ---------------------------------------------------------------------------

function artefactFiles(userId, chatId) {
  const store = getStore();
  return [
    { id: 'graph', kind: 'graph', file: graphPath(userId, chatId) },
    { id: 'findings', kind: 'findings', file: store.userPath(userId, `workspace/${findingsPath(chatId)}`) },
  ];
}

async function evidenceArtefacts(userId, chatId) {
  const store = getStore();
  const dir = store.userPath(userId, `workspace/evidence/${safeSegment(chatId)}/http`);
  const entries = await store.list(dir).catch(() => []);
  const out = [];
  for (const entry of entries.slice(0, 200)) {
    const m = String(entry.name).match(/^(ev_[A-Za-z0-9_-]+|index)\.json\.quarantine\.json$/);
    if (!m) continue;
    out.push({
      id: m[1] === 'index' ? 'evidence-index' : m[1],
      kind: m[1] === 'index' ? 'evidence-index' : 'evidence',
      file: path.join(dir, `${m[1]}.json`),
    });
  }
  return out;
}

async function allArtefacts(userId, chatId) {
  return [...artefactFiles(userId, chatId), ...(await evidenceArtefacts(userId, chatId))];
}

/** Shape validation per artefact kind. Returns {ok, problems, counts}. */
export function validateArtefactDoc(kind, doc) {
  const problems = [];
  const counts = {};
  if (kind === 'graph') {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) problems.push('graph is not an object');
    else {
      for (const key of ['assets', 'nodes', 'cells', 'phases']) {
        if (doc[key] != null && (typeof doc[key] !== 'object' || Array.isArray(doc[key]))) {
          problems.push(`graph.${key} is not an object`);
        }
        counts[key] = doc[key] && typeof doc[key] === 'object' ? Object.keys(doc[key]).length : 0;
      }
      counts.intents = doc.plan?.intents && typeof doc.plan.intents === 'object'
        ? Object.keys(doc.plan.intents).length : 0;
      if (!counts.assets && !counts.nodes && !counts.cells && !counts.intents) {
        problems.push('graph is empty (no assets/nodes/cells/intents) — restoring it would replace hunt state with nothing');
      }
    }
  } else if (kind === 'findings') {
    if (!Array.isArray(doc)) problems.push('findings is not an array');
    else {
      counts.records = doc.length;
      counts.findings = doc.filter((r) => r?.kind === 'finding').length;
      counts.observations = doc.filter((r) => r?.kind === 'observation').length;
      if (!doc.length) problems.push('findings list is empty — restoring it would erase finding history');
      if (doc.some((r) => !r || typeof r !== 'object' || !r.id || !r.kind)) {
        problems.push('findings contain records without id/kind');
      }
    }
  } else if (kind === 'evidence') {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) problems.push('evidence is not an object');
    else {
      counts.hasRequest = doc.request ? 1 : 0;
      counts.hasResponse = doc.response ? 1 : 0;
      if (!doc.id || !doc.hash || !doc.request || !doc.response) {
        problems.push('evidence artefact is missing id/hash/request/response');
      } else if (hashValue({ request: doc.request, response: doc.response }) !== doc.hash) {
        problems.push('evidence content hash does not match — bytes were tampered with or torn');
      }
    }
  } else if (kind === 'evidence-index') {
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.entries)) {
      problems.push('evidence index has no entries array');
    } else counts.entries = doc.entries.length;
  } else {
    problems.push(`unknown artefact kind ${kind}`);
  }
  return { ok: problems.length === 0, problems, counts };
}

async function previewArtefact(artefact, marker) {
  const store = getStore();
  const live = await fsp.stat(artefact.file).then((s) => ({ exists: true, bytes: s.size }))
    .catch(() => ({ exists: false, bytes: 0 }));
  const quarantinedName = path.basename(String(marker.quarantined ?? ''));
  const quarantinedPath = path.join(path.dirname(artefact.file), quarantinedName);
  let preview = { parseable: false, valid: false, problems: ['quarantined bytes missing'], counts: {}, sha256: null, bytes: marker.bytes ?? null };
  const stat = await fsp.stat(quarantinedPath).catch(() => null);
  if (stat) {
    preview.bytes = stat.size;
    if (stat.size > ACTION_CAPS.recoveryPreviewMaxBytes) {
      preview.problems = [`quarantined file is ${stat.size} bytes (preview cap ${ACTION_CAPS.recoveryPreviewMaxBytes}) — restore needs admin inspection`];
    } else {
      const buf = await fsp.readFile(quarantinedPath).catch(() => null);
      if (buf) {
        preview.sha256 = sha256(buf);
        try {
          const doc = JSON.parse(buf.toString('utf8'));
          const check = validateArtefactDoc(artefact.kind, doc);
          preview = { ...preview, parseable: true, valid: check.ok, problems: check.problems, counts: check.counts };
        } catch {
          preview.problems = ['quarantined bytes are not parseable JSON — they cannot be restored as-is; discard to start fresh (bytes are kept) or repair the file on disk first'];
        }
      }
    }
  }
  return {
    id: artefact.id,
    kind: artefact.kind,
    file: path.basename(artefact.file),
    quarantined: quarantinedName || null,
    quarantinedAt: marker.at ?? null,
    reason: clean(marker.reason, 200) || null,
    liveExists: live.exists,
    liveBytes: live.bytes,
    preview,
    restorable: preview.valid && !live.exists,
    restoreBlockedReason: live.exists
      ? 'a live document already exists — restore never overwrites it'
      : !preview.valid ? preview.problems[0] : null,
    discardable: true,
  };
}

/** All quarantined artefacts for one hunt, metadata/counts only. */
export async function listRecovery(userId, chatId) {
  const store = getStore();
  const items = [];
  for (const artefact of await allArtefacts(userId, chatId)) {
    const marker = await store.quarantineStatus(artefact.file).catch(() => null);
    if (marker) items.push(await previewArtefact(artefact, marker));
  }
  return { chatId, quarantined: items.length, items };
}

/** Compact recovery state for the supervisor status API. */
export async function recoveryStatus(userId, chatId) {
  const { quarantined, items } = await listRecovery(userId, chatId)
    .catch(() => ({ quarantined: 0, items: [] }));
  return {
    quarantined,
    items: items.map((i) => ({
      id: i.id, kind: i.kind, quarantinedAt: i.quarantinedAt,
      restorable: i.restorable, discardable: i.discardable,
    })),
  };
}

async function resolveArtefact(userId, chatId, artefactId) {
  const artefact = (await allArtefacts(userId, chatId)).find((a) => a.id === artefactId);
  if (!artefact) throw errors.notFound('Quarantined artefact');
  const marker = await getStore().quarantineStatus(artefact.file);
  if (!marker) throw errors.conflict('That artefact is not quarantined any more', 'not_quarantined');
  return { artefact, marker };
}

/**
 * Fail-closed idle gate: scope changes and quarantine recovery must
 * never race a running hunt. A chatBusy storage error used to read as
 * "idle" (catch -> false), so a DB hiccup could change scope mid-hunt
 * or restore artefacts under hunt writes. Unknown = refuse, retry.
 */
export async function assertChatIdle(userId, chatId, message, busyFn = chatBusy) {
  let busy;
  try { busy = await busyFn(userId, chatId); }
  catch { throw errors.conflict('Could not confirm the hunt is idle — try again in a moment.', 'hunt_state_unknown'); }
  if (busy) throw errors.conflict(message, 'hunt_running');
}

/**
 * Restore or discard one quarantined artefact. `actor` is 'owner' or
 * 'admin' (admin route checks isAdminUser before calling). Restore is
 * validation-gated; discard needs a confirm token (owner-issued, or
 * the admin's own token bound to the target hunt).
 */
export async function recoverArtefact(userId, chatId, artefactId, {
  action, confirmToken = null, actor = 'owner', actorUserId = null,
} = {}) {
  if (!['restore', 'discard'].includes(action)) {
    throw errors.validation('Recovery action must be restore or discard');
  }
  await assertChatIdle(userId, chatId,
    'The hunt is running — pause or stop it before recovery, so recovery cannot race hunt writes.');
  const { artefact, marker } = await resolveArtefact(userId, chatId, artefactId);
  const item = await previewArtefact(artefact, marker);
  if (action === 'restore') {
    if (item.liveExists) {
      throw errors.conflict('A live document already exists; refusing to overwrite it with the quarantined copy.', 'storage_corrupt');
    }
    if (!item.preview.valid) {
      throw errors.conflict(
        `Refusing to restore invalid quarantined data: ${item.preview.problems.join('; ')}. The quarantine is unchanged.`,
        'recovery_invalid',
      );
    }
  } else {
    consumeConfirmToken(actorUserId ?? userId, chatId, {
      action: 'recovery-discard', targetId: artefactId, confirmToken,
      targetUserId: userId,
    });
  }
  const resolved = await getStore().recoverQuarantine(artefact.file, { action });
  await appendHuntLog(userId, chatId, {
    kind: 'recovery', action, artefact: artefactId, artefactKind: artefact.kind,
    actor, counts: item.preview.counts,
  }).catch(() => {});
  return {
    ok: true, action, artefact: artefactId, kind: artefact.kind,
    recoveredWith: resolved?.recoveredWith ?? action,
    bytesRetained: action === 'discard' ? item.quarantined : null,
    recovery: await recoveryStatus(userId, chatId),
  };
}

// ---------------------------------------------------------------------------
// Missing user actions (owner-only; every one audited + rate-budgeted)
// ---------------------------------------------------------------------------

async function ownerAction(userId, chatId, actionId, fn) {
  await getChatRecord(userId, chatId); // 404 for someone else's hunt
  assertActionBudget(userId);
  const result = await fn();
  await audit(userId, chatId, { action: actionId, ok: result?.ok !== false });
  return result;
}

/** Queue one planner intent, deduped against active work (double-tap safe). */
async function queueUserIntent(userId, chatId, partial) {
  return withHuntGraph(userId, chatId, (graph) => {
    const plan = ensurePlan(graph.plan);
    const probe = createIntent(partial, { plan, createdBy: 'user' });
    const active = Object.values(plan.intents).find((i) =>
      i.dedupKey === probe.dedupKey && ACTIVE_STATUSES.includes(i.status));
    if (active) return { queued: false, reused: true, intentId: active.id, status: active.status };
    plan.intents[probe.id] = probe;
    return { queued: true, reused: false, intentId: probe.id, status: probe.status };
  });
}

function assertHuntActionable(graph) {
  const sup = graph?.plan?.supervisor ?? {};
  if (sup.control?.state === 'stopped' || sup.outcome === 'stopped') {
    throw errors.conflict('This hunt is stopped — start a new hunt for more testing.', 'hunt_stopped');
  }
  if (sup.outcome === 'completed') {
    throw errors.conflict('This hunt already completed its predicate — start a new hunt instead of reopening finished work.', 'hunt_completed');
  }
}

/**
 * Retry blocked work: blocked frontier cells (optionally one host) go
 * back to untested with their block history kept, and blocked/deferred
 * intents for that host requeue. The per-host governor is NOT un-braked
 * (Cycle 24 rule) — retries still respect backoff, they just become
 * eligible work again instead of a permanent close.
 */
export async function retryBlocked(userId, chatId, { host = null, cellKeys = null } = {}) {
  return ownerAction(userId, chatId, 'retry-blocked', async () => {
    const wantedHost = host ? clean(host, 253).toLowerCase() : null;
    const wantedCells = Array.isArray(cellKeys) && cellKeys.length
      ? new Set(cellKeys.slice(0, 100).map(String)) : null;
    const result = await withHuntGraph(userId, chatId, (graph) => {
      assertHuntActionable(graph);
      let cellsReopened = 0;
      const hosts = new Set();
      for (const cell of Object.values(graph.cells ?? {})) {
        if (cell.status !== 'blocked') continue;
        const cellHost = graph.assets?.[cell.assetKey]?.host
          ?? String(cell.assetKey ?? '').replace(/^host:/, '').split('/')[0];
        if (wantedHost && cellHost !== wantedHost) continue;
        if (wantedCells && !wantedCells.has(cell.key)) continue;
        cell.lastBlockedReason = cell.closeReason ?? null;
        cell.retryCount = (cell.retryCount ?? 0) + 1;
        cell.status = 'untested';
        cell.closeReason = null;
        cell.closedBy = null;
        cell.closedAt = null;
        cell.closeEvidenceRefs = [];
        cellsReopened += 1;
        if (cellHost) hosts.add(cellHost);
      }
      let intentsRequeued = 0;
      const plan = ensurePlan(graph.plan);
      for (const intent of Object.values(plan.intents)) {
        if (!['blocked', 'deferred'].includes(intent.status)) continue;
        const anchors = (intent.anchors ?? []).join(' ');
        if (wantedHost && !anchors.includes(wantedHost)) continue;
        try {
          transitionIntent(plan, intent.id, 'queued', { by: 'user', reason: 'user asked to retry blocked work' });
          intentsRequeued += 1;
        } catch { /* illegal from here: leave it, count only real moves */ }
      }
      return { cellsReopened, intentsRequeued, hosts: [...hosts].slice(0, 12) };
    });
    if (!result.cellsReopened && !result.intentsRequeued) {
      return { ok: false, reason: 'nothing-blocked', ...result, governorUnchanged: true };
    }
    return { ok: true, ...result, governorUnchanged: true };
  });
}

async function findFinding(userId, chatId, findingId) {
  const records = await listFindings(userId, chatId);
  const finding = records.find((r) => r.kind === 'finding'
    && (r.id === findingId || r.fingerprint === findingId));
  if (!finding) throw errors.notFound('Finding');
  return finding;
}

/** Re-run the blind check for one finding: queued as planner work. */
export async function rerunBlind(userId, chatId, { findingId } = {}) {
  return ownerAction(userId, chatId, 'rerun-blind', async () => {
    const finding = await findFinding(userId, chatId, findingId);
    const cls = verificationClass(finding);
    const graph = await loadGraph(userId, chatId);
    assertHuntActionable(graph);
    const queued = await queueUserIntent(userId, chatId, {
      kind: 'blind', source: 'user-rerun-blind',
      title: `Re-run blind check: ${clean(finding.title, 120)}`,
      anchors: finding.target ? [String(finding.target).slice(0, 300)] : [],
      sourceRef: { store: 'finding', id: String(finding.fingerprint ?? finding.id) },
      mutation: `run verify_finding with blind {actor, control, marker} for findingId=${finding.id} — a fresh treatment/control pair; the latest blind outcome decides the class, a failed pair downgrades honestly`,
      expectedSignal: 'blind outcome recorded (passed confirms, failed downgrades, blocked carries a concrete reason)',
      priorityScore: 88, priorityReasons: ['user-requested-blind-rerun'],
    });
    return { ok: true, findingId: finding.id, verificationClass: cls, ...queued };
  });
}

/** Re-record elite report media for one finding: queued as planner work. */
export async function rerecordMedia(userId, chatId, { findingId } = {}) {
  return ownerAction(userId, chatId, 'rerecord-media', async () => {
    const finding = await findFinding(userId, chatId, findingId);
    const graph = await loadGraph(userId, chatId);
    assertHuntActionable(graph);
    const queued = await queueUserIntent(userId, chatId, {
      kind: 'verify', source: 'finding-media',
      title: `Re-record report media: ${clean(finding.title, 120)}`,
      anchors: finding.target ? [String(finding.target).slice(0, 300)] : [],
      sourceRef: { store: 'finding', id: String(finding.fingerprint ?? finding.id) },
      mutation: `record reproduction media with record_reproduction findingId=${finding.id} steps expect proof state actor matching the blind claim — user asked for a fresh recording`,
      expectedSignal: 'a reproduced mediaRef bound to this finding, or an honest drop reason (browser unavailable, wall, cap)',
      priorityScore: 84, priorityReasons: ['user-requested-media-rerecord'],
    });
    return { ok: true, findingId: finding.id, verificationClass: verificationClass(finding), ...queued };
  });
}

/** Owner lead list (secret values never leave: `value` is dropped). */
export async function listHuntLeads(userId, chatId) {
  await getChatRecord(userId, chatId);
  const leads = await listLeads(userId, chatId).catch(() => []);
  return {
    items: leads.slice(-200).map((l) => ({
      id: l.id, kind: l.kind, status: l.status,
      target: clean(redactUrlString(String(l.target ?? '')), 300),
      detail: clean(l.detail, 300), priority: l.priority ?? null,
      reason: l.reason ? clean(l.reason, 300) : null,
      at: l.at ?? null, droppedAt: l.droppedAt ?? null, reopenedAt: l.reopenedAt ?? null,
    })),
  };
}

export async function dismissLead(userId, chatId, { leadId, reason } = {}) {
  return ownerAction(userId, chatId, 'dismiss-lead', async () => {
    if (clean(reason, 300).length < 10) {
      throw errors.validation('Dismissing a lead needs a concrete reason (10+ chars) so it is not re-tested later');
    }
    const lead = await dropLeadStore(userId, chatId, leadId, reason).catch((err) => {
      throw errors.validation(err.message);
    });
    if (!lead) throw errors.conflict('That lead is not open (already followed or dismissed)', 'lead_not_open');
    return { ok: true, lead: { id: lead.id, status: lead.status } };
  });
}

export async function reopenLead(userId, chatId, { leadId, reason } = {}) {
  return ownerAction(userId, chatId, 'reopen-lead', async () => {
    if (clean(reason, 300).length < 10) {
      throw errors.validation('Reopening a lead needs a concrete reason (10+ chars)');
    }
    const lead = await reopenLeadStore(userId, chatId, leadId, reason).catch((err) => {
      throw errors.validation(err.message);
    });
    if (!lead) throw errors.conflict('That lead is not dismissed, so it cannot be reopened', 'lead_not_dropped');
    return { ok: true, lead: { id: lead.id, status: lead.status } };
  });
}

export const FINDING_CLASSES = Object.freeze([
  'evidence-verified', 'evidence-candidate', 'legacy-verified', 'suspected',
]);

/** Canonical findings for one hunt, filterable by verification class. */
export async function listHuntFindings(userId, chatId, { cls = null, severity = null, bugClass = null } = {}) {
  await getChatRecord(userId, chatId);
  if (cls && !FINDING_CLASSES.includes(cls)) {
    throw errors.validation(`class must be one of: ${FINDING_CLASSES.join(', ')}`);
  }
  const records = await listFindings(userId, chatId);
  let items = records.filter((r) => r.kind === 'finding');
  if (cls) items = items.filter((r) => verificationClass(r) === cls);
  if (severity) items = items.filter((r) => (r.severity ?? 'info') === severity);
  if (bugClass) items = items.filter((r) => String(r.bugClass ?? '').toLowerCase() === String(bugClass).toLowerCase());
  return {
    items: items.slice(-200).map((r) => ({
      id: r.id, fingerprint: r.fingerprint ?? null,
      title: clean(r.title, 200), severity: r.severity ?? 'info',
      bugClass: r.bugClass ? clean(r.bugClass, 80) : null,
      target: r.target ? clean(redactUrlString(String(r.target)), 300) : null,
      verificationClass: verificationClass(r),
      blindOutcome: r.blindCheck?.outcome ?? null,
      mediaCount: (r.mediaRefs ?? []).length,
      createdAt: r.createdAt ?? null, updatedAt: r.updatedAt ?? null,
    })),
    counts: countFindings(records),
  };
}

/**
 * Report export: canonical markdown + a media bundle manifest (every
 * artefact path with sha256/bytes, hash-verified at export time).
 * GET previews the manifest; POST writes it to exports/ and shares it
 * to the Library. No zip dependency on the 1 GB VM — the manifest is
 * the bundle index a triager/downloader walks.
 */
export async function reportExport(userId, chatId, { write = false } = {}) {
  await getChatRecord(userId, chatId);
  if (write) assertActionBudget(userId);
  const reportPath = await findChatReport(userId, chatId).catch(() => null);
  if (!reportPath) throw errors.notFound('Report');
  const { content: markdown, size } = await readFile(userId, reportPath, {
    maxBytes: ACTION_CAPS.exportMarkdownMaxBytes + 1,
  }).catch(() => { throw errors.notFound('Report'); });
  if (size > ACTION_CAPS.exportMarkdownMaxBytes) {
    throw errors.fileTooLarge('This report is too large for a bundle manifest export');
  }
  const [language, media, records] = await Promise.all([
    reportLanguageStatus(userId, reportPath, { chatId }).catch(() => null),
    listHuntMedia(userId, chatId, { verifyHashes: true }).catch(() => []),
    listFindings(userId, chatId).catch(() => []),
  ]);
  const manifest = {
    kind: 'b0ss-report-bundle',
    version: 1,
    chatId,
    generatedAt: new Date().toISOString(),
    report: {
      path: reportPath,
      bytes: size,
      sha256: sha256(Buffer.from(markdown, 'utf8')),
      activeLanguage: language?.activeLanguage ?? 'en',
      stale: Boolean(language?.stale),
      translations: (language?.translations ?? []).map((t) => ({
        code: t.code, path: t.path, stale: Boolean(t.stale),
      })),
    },
    findings: countFindings(records),
    media: media.slice(0, 64).map((m) => ({
      id: m.id, findingId: m.findingId ?? null, outcome: m.outcome ?? null,
      verified: m._verified ?? null,
      files: (m._files ?? []).map((f) => ({
        file: f.file, kind: f.kind, sha256: f.sha256 ?? null, ok: Boolean(f.ok),
      })),
    })),
  };
  if (!write) return { ok: true, manifest, markdown };
  const slug = reportPath.split('/').pop().replace(/\.md$/i, '');
  const rel = `exports/${slug}-bundle-manifest.json`;
  await writeFile(userId, rel, JSON.stringify(manifest, null, 2));
  const { shareWorkspaceFile } = await import('./files.js');
  const file = await shareWorkspaceFile(userId, rel, {
    name: `${slug}-bundle-manifest.json`, mimeType: 'application/json', chatId,
  }).catch(() => null);
  await audit(userId, chatId, { action: 'export-report-bundle', media: manifest.media.length });
  return { ok: true, manifest, manifestPath: rel, file };
}

/** Retranslate only when the active (or named) translation is stale. */
export async function retranslateStale(userId, chatId, { language = null } = {}) {
  return ownerAction(userId, chatId, 'retranslate-stale', async () => {
    const reportPath = await findChatReport(userId, chatId).catch(() => null);
    if (!reportPath) throw errors.notFound('Report');
    const status = await reportLanguageStatus(userId, reportPath, { chatId });
    const code = language ?? status.activeLanguage;
    if (code === 'en') return { ok: false, reason: 'english-canonical', status };
    const translation = status.translations.find((t) => t.code === code);
    if (translation && !translation.stale && code === status.activeLanguage) {
      return { ok: false, reason: 'already-current', status };
    }
    const result = await setReportLanguage(userId, reportPath, code, { chatId });
    return { ok: true, retranslated: Boolean(result.translated), cached: Boolean(result.cached), status: result.status };
  });
}

/** Explicit reset to the canonical English report. */
export async function resetReportLanguage(userId, chatId) {
  return ownerAction(userId, chatId, 'report-language-reset', async () => {
    const reportPath = await findChatReport(userId, chatId).catch(() => null);
    if (!reportPath) throw errors.notFound('Report');
    const result = await setReportLanguage(userId, reportPath, 'en', { chatId });
    return { ok: true, status: result.status };
  });
}

/** Re-offer a platform connect card (deduped by connectCards). */
export async function reofferConnect(userId, chatId, { platform } = {}) {
  return ownerAction(userId, chatId, 'reoffer-connect', async () => {
    if (!availablePlatformIds().includes(platform)) {
      throw errors.validation(`platform must be one of: ${availablePlatformIds().join(', ')}`);
    }
    const result = await requestPlatformConnect(userId, {
      platform, chatId, reason: 'You asked to re-open the connect card from hunt options.',
    });
    return { ok: result.ok !== false, ...result, note: undefined };
  });
}

/**
 * Re-open the credentials gate: a fresh Secure Vault request. A pending
 * card is returned as-is (no duplicate); a denied/ignored card is
 * re-created from its label/hosts/fields; fulfilled secrets are never
 * reused or echoed — re-opening always asks for fresh values.
 */
export async function reopenVaultGate(userId, chatId, { label = null, allowedHosts = null, fields = null } = {}) {
  return ownerAction(userId, chatId, 'reopen-vault', async () => {
    const approvals = await userData(userId).approvals.all().catch(() => []);
    const mine = approvals.filter((a) => a.chatId === chatId && (a.vaultId || a.action === 'vault.provide'));
    const pending = mine.find((a) => a.status === 'pending');
    if (pending) {
      return { ok: true, reused: true, approvalId: pending.id, vaultId: pending.vaultId ?? null };
    }
    const prior = [...mine].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] ?? null;
    const finalLabel = clean(label ?? prior?.title?.replace(/^Secret needed:\s*/i, '') ?? '', 200);
    if (!finalLabel) {
      throw errors.validation('Name the credential gate to re-open (label), e.g. "Test account A login"');
    }
    let hosts = Array.isArray(allowedHosts) && allowedHosts.length
      ? allowedHosts.slice(0, 20).map((h) => clean(h, 253).toLowerCase()).filter(Boolean)
      : (prior?.allowedHosts ?? []);
    // Hosts must belong to this hunt's scope when scope is known: the
    // options API can never widen where a secret may be used.
    const scope = await resolveScope(userId, { chatId }).catch(() => null);
    const scopeHosts = new Set((scope?.assets ?? []).map((a) => hostOf(a.identifier)).filter(Boolean));
    if (scopeHosts.size) {
      hosts = hosts.filter((h) => scopeHosts.has(h.replace(/^\*\./, '')));
      if (!hosts.length) {
        throw errors.validation('allowedHosts must name hosts inside this hunt\'s scope');
      }
    }
    const finalFields = (Array.isArray(fields) && fields.length ? fields : (prior?.fields ?? ['username', 'password']))
      .slice(0, 10).map((f) => clean(f, 50)).filter(Boolean);
    const { createVaultRequest } = await import('./agentCore.js');
    const request = await createVaultRequest(userId, {
      chatId, label: finalLabel, allowedHosts: hosts, fields: finalFields,
    });
    return { ok: true, reused: false, approvalId: request.approvalId, vaultId: request.id, allowedHosts: hosts };
  });
}

// ---------------------------------------------------------------------------
// Scope for the NEXT hunt: saved separately, applied only when idle.
// ---------------------------------------------------------------------------

const pendingScopeId = (chatId) => `next:${chatId}`;

export async function getScopeNext(userId, chatId) {
  await getChatRecord(userId, chatId);
  const [scope, pending] = await Promise.all([
    resolveScope(userId, { chatId }).catch(() => null),
    userData(userId).huntBindings.get(pendingScopeId(chatId)).catch(() => null),
  ]);
  return {
    current: scope ? { binding: scope.binding, assets: scope.assets, excluded: scope.excluded } : null,
    pendingScope: pending ? { ...pending, id: undefined } : null,
  };
}

export async function setScopeNext(userId, chatId, input = {}) {
  return ownerAction(userId, chatId, 'scope-edit-next-hunt', async () => {
    if (input.kind === 'clear') {
      await userData(userId).huntBindings.remove(pendingScopeId(chatId)).catch(() => false);
      return { ok: true, pendingScope: null };
    }
    let pending;
    if (input.kind === 'owned') {
      const hosts = [...new Set((input.hosts ?? []).map((h) => clean(h, 253).toLowerCase()).filter(Boolean))].slice(0, 20);
      if (!hosts.length) throw errors.validation('Name at least one verified owned host');
      const owned = await userData(userId).ownedAssets.all().catch(() => []);
      const ownedHosts = new Set(owned.map((o) => hostOf(o.identifier)).filter(Boolean));
      const unverified = hosts.filter((h) => !ownedHosts.has(h));
      if (unverified.length) {
        throw errors.validation(
          `These hosts are not verified owned assets, so they cannot enter scope from hunt options: ${unverified.join(', ')}. Verify ownership first.`,
        );
      }
      pending = { kind: 'owned', hosts, includeSubdomains: input.includeSubdomains === true };
    } else if (input.kind === 'armory') {
      const scope = await resolveScope(userId, { chatId }).catch(() => null);
      const program = (scope?.programs ?? []).find((p) => String(p.id) === String(input.programId));
      if (!program) throw errors.validation('That Armory program is not linked to your account');
      pending = { kind: 'armory', programId: String(program.id), name: program.name };
    } else {
      throw errors.validation('kind must be owned, armory, or clear');
    }
    const record = { id: pendingScopeId(chatId), ...pending, savedAt: new Date().toISOString() };
    await userData(userId).huntBindings.update((items) => {
      const i = items.findIndex((x) => x.id === record.id);
      if (i === -1) items.push(record); else items[i] = record;
    });
    return { ok: true, pendingScope: pending };
  });
}

export async function applyScopeNext(userId, chatId) {
  return ownerAction(userId, chatId, 'apply-scope-next', async () => {
    const runningMsg = 'The hunt is running — scope never changes mid-hunt. Pause/stop first, or keep it for the next hunt.';
    await assertChatIdle(userId, chatId, runningMsg);
    const pending = await userData(userId).huntBindings.get(pendingScopeId(chatId)).catch(() => null);
    if (!pending) return { ok: false, reason: 'no-pending-scope' };
    const { id, savedAt, name, ...binding } = pending;
    // Re-check immediately before binding: a hunt that started while
    // the pending scope was read must not get its scope swapped.
    await assertChatIdle(userId, chatId, runningMsg);
    await bindHuntScope(userId, chatId, binding);
    await userData(userId).huntBindings.remove(pendingScopeId(chatId)).catch(() => false);
    const scope = await resolveScope(userId, { chatId }).catch(() => null);
    return { ok: true, applied: binding, binding: scope?.binding ?? null };
  });
}

/** Share/Feed submit-flow states for this hunt, code-read only. */
export async function shareStatus(userId, chatId) {
  await getChatRecord(userId, chatId);
  const [{ listSubmissions }, { listFeedForUser }] = await Promise.all([
    import('./platform.js'), import('./showcase.js'),
  ]);
  const [submissions, feed] = await Promise.all([
    listSubmissions(userId, { limit: 50 }).catch(() => []),
    listFeedForUser(userId, {}).catch(() => ({ items: [] })),
  ]);
  // THIS hunt only: unlinked/other-hunt submissions used to leak into
  // every hunt's share status (toSubmission dropped chatId, so the old
  // `!s.chatId ||` filter matched everything).
  const mine = (Array.isArray(submissions) ? submissions : submissions.items ?? [])
    .filter((s) => s.chatId === chatId)
    .slice(0, 20)
    .map((s) => ({
      id: s.id, platform: s.platform, status: s.status,
      platformState: s.platformState ?? null,
      flow: s.status === 'draft' ? 'draft — review, then approve submission'
        : s.status === 'awaiting-approval' ? 'waiting for your approval to submit'
          : s.status === 'submitted' ? 'submitted — waiting on the platform'
            : s.status === 'disclosed' ? 'disclosed — eligible for Feed'
              : s.status,
    }));
  // Own Feed entries for THIS hunt's submissions only — feed.items is
  // the PUBLIC feed (everyone's), which used to be reported as this
  // hunt's share state.
  const mySubmissionIds = new Set(mine.map((s) => String(s.id)));
  const feedItems = (feed.mine ?? [])
    .filter((f) => mySubmissionIds.has(String(f.submissionId)))
    .slice(0, 20).map((f) => ({
      id: f.id, optedOut: Boolean(f.optedOut), hidden: Boolean(f.hiddenByAdmin ?? f.hidden),
    }));
  return { submissions: mine, feed: feedItems };
}

// ---------------------------------------------------------------------------
// Snapshot gather for the status API (bounded, every read fail-soft so a
// corrupt artefact still yields a status with recovery options).
// ---------------------------------------------------------------------------

export async function availableActionsFor(userId, chatId, {
  graph = null, running = false, runningUnknown = false, outcome = null, controlState = null,
} = {}) {
  const [recovery, leads, records, reportPath, approvals, pending, share] = await Promise.all([
    recoveryStatus(userId, chatId).catch(() => ({ quarantined: 0, items: [] })),
    listLeads(userId, chatId).catch(() => []),
    listFindings(userId, chatId).catch(() => []),
    findChatReport(userId, chatId).catch(() => null),
    userData(userId).approvals.all().catch(() => []),
    userData(userId).huntBindings.get(pendingScopeId(chatId)).catch(() => null),
    shareStatus(userId, chatId).catch(() => ({ submissions: [] })),
  ]);
  const language = reportPath
    ? await reportLanguageStatus(userId, reportPath, { chatId }).catch(() => null)
    : null;
  const cells = Object.values(graph?.cells ?? {});
  const blocked = cells.filter((c) => c.status === 'blocked');
  const blockedHosts = [...new Set(blocked.map((c) =>
    graph?.assets?.[c.assetKey]?.host
    ?? String(c.assetKey ?? '').replace(/^host:/, '').split('/')[0]).filter(Boolean))];
  const findings = records.filter((r) => r.kind === 'finding');
  const { isPlatformConnected } = await import('./connectCards.js');
  const platformIds = availablePlatformIds();
  const connected = await Promise.all(platformIds.map((platform) =>
    isPlatformConnected(userId, platform).catch(() => true)));
  const connectable = platformIds.filter((_, i) => !connected[i]);
  const mine = approvals.filter((a) => a.chatId === chatId && a.status === 'pending');
  const snapshot = {
    chatId, running, runningUnknown, outcome,
    controlState: controlState ?? graph?.plan?.supervisor?.control?.state ?? null,
    quarantine: recovery.items,
    blockedCells: blocked.length,
    blockedHosts,
    openLeads: leads.filter((l) => l.status === 'open').length,
    droppedLeads: leads.filter((l) => l.status === 'dropped').length,
    candidateIds: findings.filter((f) => verificationClass(f) === 'evidence-candidate').map((f) => f.id),
    verifiedIds: findings.filter((f) => verificationClass(f) === 'evidence-verified').map((f) => f.id),
    report: {
      exists: Boolean(reportPath),
      stale: Boolean(language?.stale),
      activeLanguage: language?.activeLanguage ?? null,
    },
    connectablePlatforms: connectable,
    pendingConnect: mine.filter((a) => a.action === 'armory.connect').map((a) => a.platform),
    pendingVault: mine.some((a) => a.vaultId || a.action === 'vault.provide'),
    pendingScope: pending ? { kind: pending.kind, hosts: pending.hosts ?? null, programId: pending.programId ?? null } : null,
    submissions: share.submissions,
  };
  return { availableActions: deriveAvailableActions(snapshot), recovery, snapshot };
}

// ---------------------------------------------------------------------------
// Chat intent (code-detected, Bhavesh pattern): a small set of hunt-option
// commands typed in chat. Negation/discussion/foreign guards mirror the
// report-language/avatar detectors; anything unclear stays normal chat.
// ---------------------------------------------------------------------------

const NEGATION = /\b(don'?t|do not|never|mat|nahi|nahin|no need)\b/i;
const DISCUSSION = /^\s*(how|what|why|kya hota|kaise|explain|meaning)\b/i;

export function detectHuntActionIntent(content) {
  const text = String(content ?? '').trim();
  if (!text || text.length > 300) return { intent: false };
  const lower = text.toLowerCase();
  if (NEGATION.test(lower) || DISCUSSION.test(lower)) return { intent: false };
  if (/["“”].{0,80}["“”]\s*(mean|matlab)/.test(lower)) return { intent: false };
  const rules = [
    ['show-options', /\b(what (can i|options)|options (dikhao|batao|show)|kya options|available options|hunt options)\b/],
    ['retry-blocked', /\b(retry|phir se try|dobara try).{0,30}\b(blocked|host|site)\b|\bblocked (host|site).{0,20}(retry|try)\b/],
    ['rerun-blind', /\b(re-?run|dobara|phir se).{0,25}\bblind (check|test)\b|\bblind check (dobara|phir|again|re-?run)\b/],
    ['rerecord-media', /\b(re-?record|dobara record|phir se record).{0,30}\b(media|recording|video|screenshot)\b|\brecording (dobara|phir se|again)\b/],
    ['export-report', /\b(export|download).{0,25}\breport\b|\breport (export|download) (kar|karo|do)\b/],
    ['report-language-reset', /\breport (language )?(reset|english mein wapas|wapas english)\b|\breset report language\b/],
  ];
  for (const [action, re] of rules) {
    if (re.test(lower)) return { intent: true, action };
  }
  return { intent: false };
}

/**
 * Run a chat-detected action; returns a short code-written reply.
 * Blind/media re-runs queue planner work (honest: queued, not faked as
 * done) and pick the newest eligible finding when none is named.
 */
export async function runChatActionIntent(userId, chatId, action) {
  if (action === 'show-options') {
    const graph = await loadGraph(userId, chatId).catch(() => null);
    const { availableActions } = await availableActionsFor(userId, chatId, { graph });
    const open = availableActions.filter((a) => a.available);
    return {
      text: open.length
        ? `Abhi ye options available hain:\n${open.map((a) => `• ${a.label}`).join('\n')}\nJo chahiye wo bol do, ya hunt options panel se tap kar do.`
        : 'Abhi koi extra hunt option available nahi hai — hunt chal raha hai ya khatam ho gaya hai.',
      result: { available: open.map((a) => a.id) },
    };
  }
  if (action === 'retry-blocked') {
    const r = await retryBlocked(userId, chatId, {});
    return {
      text: r.ok
        ? `Blocked work retry ke liye wapas queue kar diya: ${r.cellsReopened} cell(s), ${r.intentsRequeued} intent(s). Governor backoff ab bhi respect hoga — host ko zabardasti hammer nahi karunga.`
        : 'Retry karne ke liye koi blocked cell/intent nahi mila.',
      result: r,
    };
  }
  if (action === 'rerun-blind' || action === 'rerecord-media') {
    const records = await listFindings(userId, chatId).catch(() => []);
    const eligible = records.filter((r) => r.kind === 'finding' && (action === 'rerun-blind'
      ? verificationClass(r) === 'evidence-candidate'
      : verificationClass(r) === 'evidence-verified'));
    const finding = eligible[eligible.length - 1];
    if (!finding) {
      return {
        text: action === 'rerun-blind'
          ? 'Blind check re-run karne ke liye koi evidence-candidate finding nahi hai abhi.'
          : 'Media re-record karne ke liye koi evidence-verified finding nahi hai abhi.',
        result: { ok: false },
      };
    }
    const r = action === 'rerun-blind'
      ? await rerunBlind(userId, chatId, { findingId: finding.id })
      : await rerecordMedia(userId, chatId, { findingId: finding.id });
    return {
      text: r.reused
        ? 'Ye kaam pehle se queue mein hai — double queue nahi kiya. Hunt chalega to supervisor isse uthayega.'
        : `Queue kar diya: "${clean(finding.title, 100)}" par ${action === 'rerun-blind' ? 'fresh blind check' : 'fresh media recording'} hoga jab hunt chalega. Abhi done claim nahi kar raha — kaam queue mein hai.`,
      result: r,
    };
  }
  if (action === 'export-report') {
    const r = await reportExport(userId, chatId, { write: true });
    return {
      text: `Report bundle manifest Library mein save kar diya: ${r.manifestPath} (report sha256 ${r.manifest.report.sha256.slice(0, 12)}…, ${r.manifest.media.length} media item(s) hash-verified).`,
      result: { ok: true, manifestPath: r.manifestPath },
    };
  }
  if (action === 'report-language-reset') {
    const r = await resetReportLanguage(userId, chatId);
    return { text: 'Report language wapas English (canonical) par reset kar di hai.', result: r };
  }
  return { text: 'Ye option mujhe samajh nahi aaya.', result: { ok: false } };
}
