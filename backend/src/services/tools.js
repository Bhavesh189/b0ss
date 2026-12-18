/**
 * Tool registry — what the agent can do.
 *
 * Tools are plain functions with a JSON schema the LLM sees. There is no
 * predefined playbook: the agent picks tools itself, in whatever order the
 * leads suggest. Every call is audit-logged (who, what, which target).
 *
 * The scope guard lives here: any tool that touches a target first checks
 * `assertInScope`. Tools that need a secret the agent doesn't have ask for it
 * through a Secure Vault card instead of ever seeing the value.
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { config } from '../config/env.js';
import { maskServerSecrets, redactForLog, redactHeadersForLog } from '../lib/redact.js';
import { errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { assertInScope, assertPublicHost, bindHuntScope, isInScope, hostOf, safeFetch, resolveScope, rawHttpTransport } from './scope.js';
import { searchMessages, setAgentReaction, allMessages, REACTION_EMOJI } from './chats.js';
import { appendEvent } from '../storage/eventLog.js';
import { searchMemories, listTasks, updateTask, createTask } from './memory.js';
import { listJobs } from './jobs.js';
import { readFile, writeFile } from '../storage/workspace.js';
import { listWorkspace } from './workspaceBrowser.js';
import { shareWorkspaceFile, shouldAutoSave } from './files.js';
import { listPrograms, getProgram } from './armory.js';
import * as platform from './platform.js';
import { requestPlatformConnect, isPlatformConnected, notConnectedResult, availablePlatformIds } from './connectCards.js';
import { createApproval, createVaultRequest, resolveVaultRef } from './agentCore.js';
import { getStore, userData } from '../storage/userData.js';
import { recordHypothesis, dropLead } from './reasoningLoop.js';
import * as recon from './recon.js';
import { NoiseGovernor, ToolCallCache, isCacheableCall, scopeCheckedFetch, parseRetryAfterMs, clampGovernorConfig } from './brakes.js';
import { compactToolSchema, schemaCostAudit } from './contextCost.js';
import { governorConfig as adminGovernorConfig } from './platformState.js';
import { appendHuntLog } from './huntLog.js';
import { captureHttpEvidence, readEvidence, evidenceRef, performRetest, redactUrl, isEvidenceBoundVerified, verificationClass, findingFingerprint } from './evidence.js';
import { runBlindCheck, blindGuidance, BLIND_CONTROLS } from './blindCheck.js';
import { withHuntGraph, addNodeIn, closeHypothesisIn, reopenHypothesisIn, loadGraph, openHypotheses, closeFrontierCells, frontierStatus, normalizeActor } from './huntGraph.js';
import { runDifferential } from './differential.js';
import { discoverApiSurface } from './apiDiscovery.js';
import { runBatchSweep } from './differentialBatch.js';
import { runProbeInput, PROBE_FAMILIES } from './probeInput.js';
import { createCanary, listCanaries } from './oobCanary.js';
import {
  applyBlindOutcomeIn, authzSummary, closeAuthzCellsIn, discoverFromAssetsIn,
  publicAuthzView, registerActorIn, syncLeadsIn, upsertResourceIn,
} from './authzMatrix.js';
import {
  browseGate, browseGateBlocksTool, browseSummary, canonicalBrowsePattern,
  recordBrowseObservationIn, waiveBrowseHostIn, FLOW_KINDS, WAIVER_BASES,
  BLOCKED_REASONS,
} from './huntBrowse.js';
import {
  applyCaptureEvents, headersWithJar, loadJarsIn, saveJarsIn,
  syncJarEpochIn,
} from './sessionJars.js';
import { ensureAuthz } from './authzMatrix.js';
import {
  applyLogicBlindOutcomeIn, closeLogicCasesIn, declareWorkflowIn,
  deriveLogicFromBrowseIn, publicLogicView, recordLogicRunIn, runLogicCase,
  WORKFLOW_KINDS, CLOSE_BASES,
} from './huntLogic.js';

// ---------------------------------------------------------------------------
// Activity + audit log (per-user JSONL, one file per month)
// ---------------------------------------------------------------------------

export async function logActivity(userId, entry) {
  const now = new Date();
  const file = getStore().userPath(userId, `activity/${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}.jsonl`);
  await getStore().appendLine(file, { at: now.toISOString(), ...entry });
}

export async function logToolCall(userId, { jobId, chatId, tool, args, ok, ms, error }) {
  // Secrets never reach the log (Cycle 13): deep redaction of nested
  // Authorization/Cookie/X-Api-Key headers, URL query secrets, JSON/form
  // body secrets and vault refs, at any depth (lib/redact.js).
  const safeArgs = redactForLog(args ?? {});
  await logActivity(userId, { kind: 'tool_call', jobId: jobId ? String(jobId) : null, chatId, tool, args: safeArgs, ok, ms, ...(error ? { error: String(redactForLog(String(error))).slice(0, 300) } : {}) });
}

export async function listActivity(userId, { limit = 50 } = {}) {
  const now = new Date();
  const files = [];
  for (let i = 0; i < 3; i += 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    files.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}.jsonl`);
  }
  const out = [];
  for (const f of files) {
    const lines = await getStore().readLines(getStore().userPath(userId, `activity/${f}`));
    out.push(...lines);
  }
  out.sort((a, b) => (a.at < b.at ? 1 : -1));
  return out.slice(0, limit);
}


// ---------------------------------------------------------------------------
// Runtime brakes (Cycle 18): ONE noise governor per target host, shared by
// every hunt and every user in this process — previously each user+chat
// hunt owned a bucket, so N hunts multiplied the aggregate rate against
// one target and a 429 brake in one hunt did not slow the others. The
// duplicate tool-call cache stays per hunt (same user+chat). Backoff
// (strikes/blockedUntil/epoch) persists to system/noise-governor.json on
// every strike/clear and reloads on boot / when another process updates
// the file, so a restart never resets a brake. Per-owner fairness inside
// the governor stops one user draining the shared refill stream.
// ---------------------------------------------------------------------------

export const GOVERNOR_DEFAULTS = Object.freeze({ capacity: 30, refillPerSec: 5, baseBackoffMs: 5000, maxBackoffMs: 300000, waitBudgetMs: 3000 });

/** Effective governor config: admin setting > env > defaults, clamped. */
export function effectiveGovernorConfig() {
  const fromEnv = clampGovernorConfig({
    capacity: config.GOVERNOR_CAPACITY,
    refillPerSec: config.GOVERNOR_REFILL_PER_SEC,
    baseBackoffMs: config.GOVERNOR_BASE_BACKOFF_MS,
    maxBackoffMs: config.GOVERNOR_MAX_BACKOFF_MS,
    waitBudgetMs: config.GOVERNOR_WAIT_BUDGET_MS,
  }, GOVERNOR_DEFAULTS);
  const admin = adminGovernorConfig();
  return admin ? clampGovernorConfig(admin, fromEnv) : fromEnv;
}

/** Apply the effective (bounded) config to the shared governor live. */
export function applyGovernorConfig() {
  const effective = effectiveGovernorConfig();
  const applied = sharedNoiseGovernor().configure(effective);
  // Clamped = the raw admin/env request differed from what applied.
  const raw = adminGovernorConfig() ?? {
    capacity: config.GOVERNOR_CAPACITY, refillPerSec: config.GOVERNOR_REFILL_PER_SEC,
    baseBackoffMs: config.GOVERNOR_BASE_BACKOFF_MS, maxBackoffMs: config.GOVERNOR_MAX_BACKOFF_MS,
    waitBudgetMs: config.GOVERNOR_WAIT_BUDGET_MS,
  };
  const clamped = Object.keys(effective).some((k) => Number(raw[k]) !== effective[k]);
  return { ...applied, clamped };
}

/**
 * Owner-safe governor status for one hunt's hosts (Cycle 24): aggregate
 * tokens/backoff/strikes/counts for those hosts only — no other
 * tenant's activity, no owner list (admin flag adds activeOwners).
 */
export function governorStatusForHosts(hosts, { admin = false, owner = null } = {}) {
  return sharedNoiseGovernor().status({ hosts, admin, owner });
}
const RUNTIME_MAX = 50;
const huntRuntimes = new Map(); // `${userId}:${chatId}` -> { governor(view), cache, lastUsed }

let sharedGovernor = null;
let sharedGovernorPath = null;
let sharedGovernorMtimeMs = 0;
let governorPersisting = false;

export function governorStatePath() {
  return path.join(getStore().systemRoot(), 'noise-governor.json');
}

function readPersistedGovernor(file) {
  try {
    const parsed = JSON.parse(fsSync.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && parsed.hosts ? parsed : null;
  } catch {
    return null; // absent/corrupt persisted brake file: start clean, never fail a hunt
  }
}

function persistSharedGovernor() {
  if (!sharedGovernor || governorPersisting) return;
  governorPersisting = true;
  try {
    const file = governorStatePath();
    // Merge-before-write: another process (API vs worker) may have braked
    // a host since our last read; its strike must survive our write.
    const existing = readPersistedGovernor(file);
    if (existing) sharedGovernor.mergeSnapshot(existing);
    const snapshot = sharedGovernor.snapshot();
    // Persist brakes, not rate buckets: only hosts with strike memory.
    snapshot.hosts = Object.fromEntries(Object.entries(snapshot.hosts)
      .filter(([, h]) => h.strikes > 0 || h.blockedUntil > Date.now()));
    fsSync.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fsSync.writeFileSync(tmp, JSON.stringify(snapshot));
    fsSync.renameSync(tmp, file);
    sharedGovernorPath = file;
    sharedGovernorMtimeMs = fsSync.statSync(file).mtimeMs;
  } catch (err) {
    logger.warn({ err: err.message }, 'noise governor persistence failed; brake kept in memory');
  } finally {
    governorPersisting = false;
  }
}

/** The process-wide per-host governor, (re)loaded from its persisted file. */
export function sharedNoiseGovernor() {
  const file = governorStatePath();
  if (!sharedGovernor || sharedGovernorPath !== file) {
    sharedGovernor = new NoiseGovernor({
      ...effectiveGovernorConfig(),
      onChange: () => persistSharedGovernor(),
    });
    sharedGovernorPath = file;
    sharedGovernorMtimeMs = 0;
    const persisted = readPersistedGovernor(file);
    if (persisted) {
      governorPersisting = true; // loading must not rewrite the file
      try { sharedGovernor.mergeSnapshot(persisted); } finally { governorPersisting = false; }
      try { sharedGovernorMtimeMs = fsSync.statSync(file).mtimeMs; } catch { /* absent */ }
    }
    return sharedGovernor;
  }
  // Another process updated the brake file: fold its strikes in before
  // the next acquire so cross-process hunts share backoff too.
  try {
    const mtimeMs = fsSync.statSync(file).mtimeMs;
    if (mtimeMs !== sharedGovernorMtimeMs) {
      const persisted = readPersistedGovernor(file);
      if (persisted) {
        governorPersisting = true;
        try { sharedGovernor.mergeSnapshot(persisted); } finally { governorPersisting = false; }
      }
      sharedGovernorMtimeMs = mtimeMs;
    }
  } catch { /* no file yet */ }
  return sharedGovernor;
}

/** Drop in-memory governor state and reload persisted brakes (restart). */
export function resetSharedGovernor() {
  sharedGovernor = null;
  sharedGovernorPath = null;
  sharedGovernorMtimeMs = 0;
  return sharedNoiseGovernor();
}

/**
 * Owner-bound view of the shared governor: acquire spends the aggregate
 * host bucket plus this owner's fairness share; record/snapshot delegate.
 */
class GovernorView {
  constructor(owner) { this.owner = owner != null ? String(owner) : null; }
  acquire(host, cost = 1) { return sharedNoiseGovernor().acquire(host, cost, { owner: this.owner }); }
  acquireWithWaitBudget(host, cost = 1, opts = {}) {
    return sharedNoiseGovernor().acquireWithWaitBudget(host, cost, { owner: this.owner, ...opts });
  }
  recordWait(host, waitMs) { return sharedNoiseGovernor().recordWait(host, waitMs, { owner: this.owner }); }
  status(opts = {}) { return sharedNoiseGovernor().status({ owner: this.owner, ...opts }); }
  config() { return sharedNoiseGovernor().config(); }
  recordResponse(host, status, opts = {}) { return sharedNoiseGovernor().recordResponse(host, status, { owner: this.owner, ...opts }); }
  snapshot() { return sharedNoiseGovernor().snapshot(); }
  mergeSnapshot(snapshot) { return sharedNoiseGovernor().mergeSnapshot(snapshot); }
  get hosts() { return sharedNoiseGovernor().hosts; }
  get capacity() { return sharedNoiseGovernor().capacity; }
  get refillPerSec() { return sharedNoiseGovernor().refillPerSec; }
}

export function huntRuntimeFor(userId, chatId, overrides = {}) {
  if (overrides.governor || overrides.cache) {
    return { governor: overrides.governor ?? new GovernorView(userId), cache: overrides.cache ?? new ToolCallCache() };
  }
  if (!chatId) return { governor: new GovernorView(userId), cache: new ToolCallCache() };
  const key = `${userId}:${chatId}`;
  let runtime = huntRuntimes.get(key);
  if (!runtime) {
    if (huntRuntimes.size >= RUNTIME_MAX) {
      const oldest = [...huntRuntimes.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
      if (oldest) huntRuntimes.delete(oldest[0]);
    }
    runtime = { governor: new GovernorView(userId), cache: new ToolCallCache(), lastUsed: Date.now() };
    huntRuntimes.set(key, runtime);
  }
  runtime.lastUsed = Date.now();
  return runtime;
}

/** Checkpoint-safe snapshot (additive fields; old checkpoints lack them). */
export function snapshotHuntRuntime(userId, chatId) {
  if (!chatId) return null;
  const runtime = huntRuntimes.get(`${userId}:${chatId}`);
  if (!runtime) return null;
  return {
    governor: runtime.governor.snapshot(),
    cacheEntries: [...runtime.cache.entries.entries()].slice(-100),
  };
}

export function restoreHuntRuntime(userId, chatId, snapshot) {
  if (!chatId || !snapshot) return huntRuntimeFor(userId, chatId);
  const runtime = huntRuntimeFor(userId, chatId);
  // Merge, never replace: the governor is shared across hunts now, and a
  // checkpoint restore must not un-brake a host another hunt braked.
  if (snapshot.governor) runtime.governor.mergeSnapshot(snapshot.governor);
  if (Array.isArray(snapshot.cacheEntries)) {
    for (const [key, entry] of snapshot.cacheEntries.slice(-100)) {
      if (typeof key === 'string' && entry && typeof entry === 'object' && 'result' in entry) {
        runtime.cache.entries.set(key, { result: entry.result, at: Number(entry.at) || Date.now() });
      }
    }
  }
  return runtime;
}

/** Tools that touch a target host: the noise governor applies in runTool. */
export const TARGET_FACING_TOOLS = new Set([
  'http_fetch', 'http_probe', 'dns_lookup', 'subdomain_enum', 'port_scan',
  'tls_check', 'browser_open', 'analyze_js', 'github_recon', 'wayback_urls',
  'discover_params', 'discover_api', 'run_command', 'run_script', 'differential_test', 'differential_sweep', 'probe_input',
  'record_reproduction', 'business_logic',
]);
/** Self-governed: they pass the governor into scopeCheckedFetch per hop. */
const SELF_GOVERNED_TOOLS = new Set(['http_fetch', 'differential_test', 'differential_sweep', 'probe_input', 'business_logic', 'discover_api']);
/** Scope-checked tools whose cached result must re-verify scope before reuse. */
const SCOPE_CHECKED_TOOLS = new Set([
  'http_fetch', 'http_probe', 'dns_lookup', 'subdomain_enum', 'port_scan',
  'tls_check', 'browser_open', 'analyze_js', 'github_recon', 'wayback_urls',
  'discover_params', 'discover_api', 'differential_test', 'differential_sweep', 'probe_input', 'record_reproduction',
]);

/**
 * Cycle 10 worker tool allowlists, by specialist family. A pool worker
 * executes ONE manager-assigned intent with only its family's tools:
 * never spawn_* (the Manager spawns), never approval/vault/submission/
 * platform/schedule/goal/settings tools (gates stay with the parent
 * turn and the user), and no install_tool. Recording tools every
 * worker needs (playbook, board lead, hypothesis, frontier/authz
 * close, finding verification) ride in the base set; intent-kind
 * additions (report writing, chaining) layer on top. Normal chat
 * sub-agents keep the full toolset — this only binds pool workers.
 */
const WORKER_BASE_TOOLS = [
  'get_playbook', 'post_lead', 'list_leads', 'record_hypothesis',
  'drop_lead', 'close_frontier_cells', 'authz_matrix', 'verify_finding',
  'add_graph_node', 'record_observation', 'mark_asset_blocked',
  'record_browse_observation',
];
export const WORKER_TOOL_ALLOWLISTS = Object.freeze({
  recon: [...WORKER_BASE_TOOLS,
    'dns_lookup', 'subdomain_enum', 'http_probe', 'tls_check', 'http_fetch', 'port_scan',
    'analyze_js', 'github_recon', 'wayback_urls', 'discover_params', 'discover_api', 'web_search', 'run_command'],
  auth: [...WORKER_BASE_TOOLS,
    'http_fetch', 'http_probe', 'differential_test', 'differential_sweep', 'browser_open',
    'analyze_js', 'discover_params'],
  injection: [...WORKER_BASE_TOOLS,
    'http_fetch', 'browser_open', 'discover_params', 'analyze_js', 'probe_input',
    'differential_test', 'oob_canary', 'run_command', 'run_script', 'write_script'],
  logic: [...WORKER_BASE_TOOLS,
    'http_fetch', 'differential_test', 'browser_open', 'discover_params', 'analyze_js', 'business_logic'],
  headers: [...WORKER_BASE_TOOLS,
    'http_fetch', 'http_probe', 'tls_check', 'dns_lookup', 'browser_open'],
  cloud: [...WORKER_BASE_TOOLS,
    'dns_lookup', 'subdomain_enum', 'http_probe', 'http_fetch', 'tls_check', 'port_scan',
    'wayback_urls', 'github_recon', 'analyze_js', 'run_command'],
  api: [...WORKER_BASE_TOOLS,
    'http_fetch', 'differential_test', 'differential_sweep', 'probe_input', 'discover_params', 'discover_api', 'analyze_js',
    'browser_open', 'http_probe', 'oob_canary', 'run_command'],
  general: [...WORKER_BASE_TOOLS,
    'http_fetch', 'http_probe', 'dns_lookup', 'tls_check', 'browser_open', 'port_scan',
    'analyze_js', 'discover_params', 'discover_api', 'differential_test', 'differential_sweep', 'probe_input', 'oob_canary', 'wayback_urls'],
});

/** Allowlist for one pool worker (family + intent-kind additions). */
export function workerToolAllowlist({ family = 'general', kind = null } = {}) {
  const base = WORKER_TOOL_ALLOWLISTS[String(family ?? 'general').toLowerCase()]
    ?? WORKER_TOOL_ALLOWLISTS.general;
  const tools = new Set(base);
  if (kind === 'report') tools.add('write_report');
  // Elite media recording rides only on verify intents (the planner's
  // finding-media intent): every extra tool schema counts against the
  // worker token-slice prompt estimate, so it never rides along on
  // whole families or report workers.
  if (kind === 'verify') tools.add('record_reproduction');
  if (kind === 'logic') tools.add('business_logic');
  if (kind === 'coverage') {
    // Coverage playbooks span families (e.g. subdomain-takeover needs
    // specialized recon tools whatever lane the intent landed in).
    for (const t of ['dns_lookup', 'subdomain_enum', 'port_scan', 'tls_check', 'http_probe', 'run_command']) tools.add(t);
  }
  if (kind === 'chain') { tools.add('chain_leads'); tools.add('propose_chain'); tools.add('link_findings'); }
  if (kind === 'recon-widen' || kind === 'browse-first') {
    for (const t of WORKER_TOOL_ALLOWLISTS.recon) tools.add(t);
  }
  // Browse-first is real-user navigation: browser goto rides along for
  // that intent only (recon lane otherwise stays browser-free).
  if (kind === 'browse-first') tools.add('browser_open');
  // Defence in depth: spawning/gates/submission never ride along.
  for (const banned of [
    'spawn_subagent', 'spawn_specialist', 'request_approval',
    'request_vault_secret', 'request_platform_connect', 'submit_platform_report',
    'draft_platform_report', 'platform_login', 'install_tool', 'hunt_complete', 'account_action',
  ]) tools.delete(banned);
  return tools;
}

/** Filter a built toolset down to one pool worker's allowlist. */
export function toolsForPoolWorker(tools, { family = 'general', kind = null } = {}) {
  const allowed = workerToolAllowlist({ family, kind });
  return (tools ?? []).filter((t) => allowed.has(t.name));
}

export function targetHostForCall(name, args = {}) {
  const raw = args.url ?? args.target ?? args.host ?? args.domain ?? null;
  if (raw) return hostOf(raw);
  if (name === 'run_command' || name === 'run_script') {
    const target = (args.args ?? []).find((a) => typeof a === 'string' && (a.includes('://') || a.includes('.')));
    return target ? hostOf(target) : '';
  }
  return '';
}

function cacheableHere(name, args) {
  if (!isCacheableCall(name, args)) return false;
  // Authenticated reads are never served from cache: auth state can change,
  // and a cached response must not outlive the credential that produced it.
  if (args.vaultRef) return false;
  const headers = args.headers ?? {};
  if (Object.keys(headers).some((k) => /^(authorization|cookie)$/i.test(k))) return false;
  return true;
}

/**
 * One HTTP hop for scopeCheckedFetch: SSRF-checked, time/size capped, never
 * follows redirects itself (the wrapper scope-checks every hop first).
 */
export async function singleHopTransport(target, opts = {}) {
  return rawHttpTransport(target, opts);
}

/**
 * Record-only scope validation: when the hunt's scope is known and a record
 * names a target outside it, say so. Returns { known, inScope } — unknown
 * scope (nothing linked yet) never blocks recording.
 */
export async function recordScopeCheck(userId, chatId, target) {
  const host = hostOf(target ?? '');
  if (!host) return { known: false, inScope: null };
  const scope = await resolveScope(userId, { chatId }).catch(() => ({ assets: [] }));
  if (!scope.assets?.length) return { known: false, inScope: null };
  return { known: true, inScope: await isInScope(userId, target, { chatId, method: 'GET' }) };
}

/**
 * Code-validated bot-wall evidence (Cycle 15): a blocked waiver needs at
 * least two DISTINCT captured artefacts for the host, hash-verified from
 * the evidence store, each showing a bot-wall signal in code (403/429/503
 * plus captcha/DataDome/Cloudflare markers in headers or body). Model
 * prose alone waives nothing.
 */
export async function validateBotwallEvidence(userId, chatId, host, refs) {
  const ids = [...new Set((Array.isArray(refs) ? refs : [])
    .map((r) => (typeof r === 'string' ? r : r?.id)).filter(Boolean))];
  const signals = [];
  const artefactIds = [];
  for (const id of ids) {
    const read = chatId ? await readEvidence(userId, chatId, id).catch(() => null) : null;
    if (!read?.ok || !read.hashOk) continue;
    const art = read.evidence;
    const artHost = hostOf(art.request?.url ?? '');
    if (!artHost || (artHost !== host && !artHost.endsWith(`.${host}`) && !host.endsWith(`.${artHost}`))) continue;
    const status = Number(art.response?.status);
    const headerText = Object.entries(art.response?.headers ?? {})
      .map(([k, v]) => `${k}: ${v}`).join('\n').toLowerCase();
    const bodyText = String(art.response?.body?.text ?? art.response?.body ?? '').toLowerCase();
    const found = [];
    if ([403, 429, 503].includes(status)) found.push(`status-${status}`);
    if (/cf-mitigated|cloudflare/.test(headerText)) found.push('cloudflare-header');
    if (/datadome/.test(headerText)) found.push('datadome-header');
    if (/captcha|datadome|cloudflare|attention required|verify you are human|are you a robot|bot detection|access denied/.test(bodyText)) {
      found.push('botwall-body');
    }
    if (found.length && ([403, 429, 503].includes(status) || found.length >= 2)) {
      artefactIds.push(id);
      signals.push(...found);
    }
  }
  const valid = artefactIds.length >= 2;
  return {
    valid,
    botwallEvidence: valid ? {
      validatedBy: 'code', artefactIds, signals: [...new Set(signals)], host,
    } : null,
    artefactIds,
    signals: [...new Set(signals)],
  };
}

/** Sync one hypothesis into the hunt graph (open / close / reopen with reason). */
export async function syncGraphHypothesis(userId, chatId, { target, hypothesis, status = 'open', reason = null, source = 'record_hypothesis', evidenceRefs = null } = {}) {
  if (!chatId || !hypothesis) return null;
  return withHuntGraph(userId, chatId, (graph) => {
    const { node } = addNodeIn(graph, {
      kind: 'hypothesis',
      text: hypothesis,
      anchors: target ? [target] : [],
      source,
      provenance: { via: source },
    }) ?? {};
    if (!node) return null;
    if (status === 'open') {
      if (node.status !== 'open') reopenHypothesisIn(graph, node.id, { reason: reason || 'reopened by the agent' });
    } else if (node.status === 'open') {
      closeHypothesisIn(graph, node.id, {
        status,
        reason: reason || `marked ${status} by the agent after testing this hypothesis against the target`,
        evidenceRefs,
      });
    }
    return { id: node.id, status: node.status };
  }).catch(() => null);
}

/** Drop matching board leads (hunt-4: dropped hypotheses left board leads open). */
export async function syncBoardDrop(userId, chatId, { hypothesis = null, reason } = {}) {
  if (!chatId || !hypothesis) return 0;
  try {
    const { listLeads, updateLead } = await import('./huntBoard.js');
    const norm = (t) => String(t ?? '').trim().toLowerCase();
    const leads = await listLeads(userId, chatId);
    let dropped = 0;
    for (const lead of leads) {
      if (!['open', 'assigned', 'escalated'].includes(lead.status)) continue;
      if (norm(lead.hypothesis) === norm(hypothesis) || norm(lead.title) === norm(hypothesis)) {
        await updateLead(userId, { chatId, leadId: lead.id, status: 'dropped', reason });
        dropped += 1;
      }
    }
    return dropped;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

function tool(name, description, parameters, handler, opts = {}) {
  return { name, description, parameters, handler, ...opts };
}

const str = (description) => ({ type: 'string', description });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

export function buildTools(ctx) {
  const { userId, chatId, job } = ctx;
  // Cycle 10: in a non-stop hunt the Manager spawns pool workers — the
  // parent LLM and pool workers cannot spawn. Normal chat turns (no
  // nonStop flag, no pool payload) keep spawn tools exactly as before.
  const managerSpawnsOnly = Boolean(job?.payload?.nonStop || job?.payload?.worker);
  const spawnRefused = () => ({
    ok: false,
    code: 'manager_spawns_only',
    error: 'In a non-stop hunt the manager assigns queued intents to pool workers; spawning is not model-discretionary. Work your assigned intent, or finish and let the supervisor replan.',
  });
  const scopeTarget = async (target, method = 'GET', opts = {}) => assertInScope(userId, target, { chatId, method, ...opts });
  const hopScope = (fallbackMethod) => (target, hopMethod) => assertInScope(userId, target, { chatId, method: hopMethod ?? fallbackMethod });
  // Platform tools answer platform_not_connected (instead of failing) so the agent asks for a connect card.
  const missingPlatform = async (only) => {
    const wanted = only ? [only] : availablePlatformIds();
    const linked = [];
    for (const p of wanted) if (await isPlatformConnected(userId, p)) linked.push(p);
    if (linked.length) return null;
    return only ? notConnectedResult(only) : { ...notConnectedResult(wanted[0]), platforms: wanted, note: `No bug bounty platform is linked in Armory. Ask which one the user uses, then call request_platform_connect. Never ask for a token in chat.` };
  };

  return [
    tool(
      'web_search',
      'Search the public web for information (documentation, CVEs, write-ups, program rules). For live target data use http_fetch on an in-scope asset instead.',
      obj({ query: str('Search query'), count: { type: 'integer', description: 'Max results (default 5)' } }, ['query']),
      async ({ query, count = 5 }) => {
        if (!config.WEB_SEARCH_URL) return recon.webSearch(query, count);
        const url = new URL(config.WEB_SEARCH_URL);
        url.searchParams.set('q', query);
        const headers = {};
        if (config.WEB_SEARCH_API_KEY) headers.Authorization = `Bearer ${config.WEB_SEARCH_API_KEY}`;
        const res = await safeFetch(url.toString(), { headers });
        const data = JSON.parse(res.text());
        const results = (data.results ?? data.items ?? []).slice(0, count).map((r) => ({ title: r.title, url: r.url, snippet: r.snippet ?? r.content ?? '' }));
        return { ok: true, results };
      },
    ),

    tool(
      'http_fetch',
      'Fetch a URL and read the response. ONLY for in-scope targets — the scope guard rejects anything else, and every redirect hop is scope-checked before it is followed (a redirect out of scope is refused, never fetched). The result echoes the FULL request you sent (method, URL, headers, body) next to the FULL response (status, headers, body), so you can reason about exactly what happened: for every request, say what you expect to change if you mutate one thing (a header, the method, a parameter, the auth, the content-type, the encoding), then test that one change and record the outcome with record_hypothesis. Each fetch is captured as redacted evidence — pass its evidenceRef to verify_finding to prove a bug. TRACE is supported for method checks. State-changing methods (PUT/PATCH/DELETE) are for your own test accounts and objects only — never destructive, never another user’s data, never outside the program’s rules.',
      obj(
        {
          url: str('Full URL to fetch'),
          method: { type: 'string', enum: ['GET', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE', 'TRACE'], description: 'Default GET' },
          headers: { type: 'object', description: 'Extra request headers' },
          body: str('Request body for POST/PUT/PATCH'),
          vaultRef: str('Optional "vault:<id>" reference: a secret the user supplied via a Secure Vault card, sent as the Authorization header'),
          followRedirects: { type: 'boolean', description: 'Default true. Set false to get the redirect response itself (status + Location) — how open-redirect is proven; a redirect out of scope is returned as evidence, never fetched.' },
          actor: { type: 'string', enum: ['unauth', 'A', 'B'], description: 'Which test account this fetch acts as (default: inferred — A when credentials are sent, else unauth). Set B when fetching with account B credentials so the evidence artefact is bound to B for verify_finding blind checks. SESSION JARS: Set-Cookie from in-scope responses is captured into this actor\'s sealed jar and replayed automatically (domain/path/secure rules) on later http_fetch/differential_test calls as the same actor — log in once as A (and separately as B), then stop pasting Cookie headers. Unauth never carries an auth cookie.' },
          freshSession: { type: 'boolean', description: 'Clear this actor\'s session jar before the fetch (re-login: old session cookies are dropped, then this response\'s Set-Cookie starts a fresh jar)' },
        },
        ['url'],
      ),
      async ({ url, method = 'GET', headers = {}, body, vaultRef, actor, followRedirects = true, freshSession = false }) => {
        const explicitActor = actor != null && String(actor).trim() !== '' ? normalizeActor(actor) : null;
        if (actor != null && String(actor).trim() !== '' && !explicitActor) {
          throw errors.validation('actor must be unauth, A or B', { field: 'actor' });
        }
        const verb = String(method).toUpperCase();
        await assertInScope(userId, url, { chatId, method: verb });
        const finalHeaders = { 'User-Agent': 'B0SS-Hunter/1.0 (authorised security research)', ...headers };
        if (vaultRef) {
          const secret = await resolveVaultRef(userId, vaultRef, hostOf(url));
          finalHeaders.Authorization = secret.startsWith('Basic ') || secret.startsWith('Bearer ') || secret.startsWith('Token ') ? secret : `Bearer ${secret}`;
        }
        // Scope-checked fetch: deny rules + scope are re-checked before EVERY
        // redirect hop, and the noise governor brakes per hop (429/503
        // backoff; a 403 is an authz/WAF answer to read, not a brake signal).
        const runtime = huntRuntimeFor(userId, chatId, ctx);
        const jarActor = explicitActor ?? (vaultRef || headers.Authorization || headers.Cookie ? 'A' : 'unauth');
        // Session jar for this actor (sealed at rest, names-only in
        // results). Explicit Cookie seeds A/B once; jar rotation wins.
        let jars = null;
        const captureEvents = [];
        const captureLive = { stored: [], deleted: [], refused: [] };
        const sentCookieNames = new Set();
        let firstSentCookie = undefined;
        if (chatId) {
          jars = await withHuntGraph(userId, chatId, (graph) => {
            const authz = ensureAuthz(graph);
            const loaded = loadJarsIn(authz);
            if (freshSession) loaded[jarActor].clear();
            const explicitCookie = Object.entries(headers ?? {})
              .find(([k]) => k.toLowerCase() === 'cookie')?.[1];
            if (explicitCookie && jarActor !== 'unauth') {
              loaded[jarActor].seedFromCookieHeader(url, explicitCookie);
            }
            saveJarsIn(authz, loaded);
            return loaded;
          }).catch(() => null);
        }
        const fetchOnce = () => scopeCheckedFetch(url, {
          method: verb,
          headers: finalHeaders,
          body,
          assertScope: hopScope(verb),
          transport: singleHopTransport,
          governor: runtime.governor,
          backoffStatuses: [429, 503],
          maxRedirects: followRedirects === false ? 0 : 5,
          captureRefusedRedirect: true,
          ...(jars ? {
            headersForHop: (hopUrl, hopHeaders) => {
              for (const name of jars[jarActor].cookieNamesFor(hopUrl)) sentCookieNames.add(name);
              const out = headersWithJar(jars[jarActor], hopUrl, hopHeaders);
              if (firstSentCookie === undefined) firstSentCookie = out.Cookie ?? null;
              return out;
            },
            onHopResponse: (hopUrl, hopRes) => {
              captureEvents.push({ url: hopUrl, headers: hopRes?.headers ?? {} });
              const applied = applyCaptureEvents(jars, jarActor,
                [{ url: hopUrl, headers: hopRes?.headers ?? {} }]);
              captureLive.stored.push(...applied.stored);
              captureLive.deleted.push(...applied.deleted);
              captureLive.refused.push(...applied.refused);
            },
          } : {}),
        });
        let res;
        try {
          res = await fetchOnce();
        } catch (err) {
          // Rate (not backoff): wait briefly for a token instead of failing
          // the hunt step. A 429 backoff window is respected, never waited out.
          if (err?.governorReason === 'rate' && err.retryAfterMs <= 3000) {
            await new Promise((r) => setTimeout(r, err.retryAfterMs));
            res = await fetchOnce();
          } else {
            await persistJarCapture();
            throw err;
          }
        }
        await persistJarCapture();
        async function persistJarCapture() {
          if (!chatId || !jars || !captureEvents.length) return;
          await withHuntGraph(userId, chatId, (graph) => {
            const authz = ensureAuthz(graph);
            const stored = loadJarsIn(authz);
            if (stored[jarActor].epoch === jars[jarActor].epoch) {
              applyCaptureEvents(stored, jarActor, captureEvents);
              saveJarsIn(authz, stored);
              jars = stored;
            }
          }).catch(() => null);
        }
        if (jars) {
          // Evidence/echo reflect what the jar actually sent (redacted).
          if (firstSentCookie) finalHeaders.Cookie = firstSentCookie;
          else delete finalHeaders.Cookie;
        }
        const text = typeof res.body === 'string' ? res.body : String(res.body ?? '');
        // Capture redacted evidence for every fetch: the artefact a finding
        // later binds to. A capture failure never fails the fetch itself.
        const evidence = chatId
          ? await captureHttpEvidence(userId, chatId, {
              request: { method: verb, url, headers: finalHeaders, body: body ?? '' },
              response: { status: res.status, headers: res.headers, body: text },
              tool: 'http_fetch',
              actor: jarActor,
            }).catch(() => null)
          : null;
        // Echo the request next to the response, so the agent can reason
        // about exactly what it sent — with every credential redacted
        // (Cycle 13): Authorization/Cookie/X-Api-Key/token headers, URL
        // query secrets and body secrets never echo back.
        const sentHeaders = redactHeadersForLog(finalHeaders);
        return {
          // A refused out-of-scope redirect is proof, not success.
          ok: res.status < 400 && !res.redirectRefused,
          ...(res.redirectRefused ? { error: res.redirectRefused.reason } : {}),
          status: res.status,
          headers: redactHeadersForLog(res.headers),
          body: text.slice(0, 20000),
          truncated: text.length > 20000,
          finalUrl: redactUrl(res.finalUrl ?? url),
          hops: (res.hops ?? []).map((h) => ({ url: redactUrl(h.url), status: h.status, timingMs: h.timingMs, ...(h.location ? { location: redactUrl(h.location) } : {}) })),
          timingMs: res.timingMs,
          ...(res.redirectRefused ? { redirectRefused: { to: redactUrl(res.redirectRefused.to), reason: res.redirectRefused.reason } } : {}),
          ...(evidence ? { evidenceRef: evidence } : {}),
          actor: jarActor,
          ...(jars ? {
            session: {
              ...jars[jarActor].summary(),
              sentCookieNames: [...sentCookieNames],
              capturedCookieNames: [...new Set(captureLive.stored)],
              refusedCookies: captureLive.refused,
            },
          } : {}),
          request: redactForLog({ method: verb, url, headers: sentHeaders, ...(body !== undefined ? { body: String(body).slice(0, 4000) } : {}) }),
        };
      },
      { action: true },
    ),

    // ---- light recon tools (pure Node, fit a 1 GB server; scope-checked) ----
    tool(
      'verify_ownership',
      'Let the user hunt a site they OWN (no bug bounty program needed). Step 1: call with just the domain to get a token and tell the user to add it as a DNS TXT record (on the domain or _b0ss.<domain>) or as the file /.well-known/b0ss-verify.txt. Step 2: when they say it is done, call again with check=true; once verified the domain and its subdomains are in scope.',
      obj({ domain: str('Domain the user owns, e.g. "mysite.com"'), check: { type: 'boolean', description: 'true = check now that the user added the token' } }, ['domain']),
      async ({ domain, check = false }) => {
        const host = hostOf(domain);
        if (!host || !host.includes('.')) throw errors.validation('That does not look like a domain', { field: 'domain' });
        if (await isInScope(userId, host, { chatId })) return { ok: true, verified: true, alreadyInScope: true, domain: host };
        // Already verified as owned earlier: selecting it binds THIS hunt
        // to the owned site (one scope source per hunt, Cycle 13) without
        // re-proving ownership.
        const ownedRecords = await userData(userId).ownedAssets.all();
        if (chatId && ownedRecords.some((o) => hostOf(o.identifier) === host)) {
          const hosts = [...new Set(ownedRecords.map((o) => hostOf(o.identifier)))];
          await bindHuntScope(userId, chatId, { kind: 'owned', hosts, includeSubdomains: true });
          return { ok: true, verified: true, alreadyInScope: true, bound: true, domain: host, note: 'This hunt is now bound to your verified owned site(s) only.' };
        }
        const token = recon.ownershipToken(userId, host);
        if (!check) {
          return {
            ok: true,
            verified: false,
            domain: host,
            token,
            howTo: [`DNS: add a TXT record on ${host} (or _b0ss.${host}) with the value ${token}`, `or file: put ${token} in https://${host}/.well-known/b0ss-verify.txt`],
          };
        }
        const res = await recon.checkOwnership(userId, host);
        if (!res.verified) return { ok: false, verified: false, domain: host, token, note: 'Token not found yet. DNS changes can take a few minutes; ask the user to check the value and try again.' };
        const { verifyOwnedAsset } = await import('./agentCore.js');
        await verifyOwnedAsset(userId, { identifier: host, method: res.method });
        if (chatId) {
          const hosts = [...new Set((await userData(userId).ownedAssets.all()).map((o) => hostOf(o.identifier)))];
          await bindHuntScope(userId, chatId, { kind: 'owned', hosts, includeSubdomains: true });
        }
        return { ok: true, verified: true, bound: Boolean(chatId), domain: host, method: res.method, note: 'Verified. This hunt is bound to your owned site(s) only — the domain and its subdomains are in scope.' };
      },
    ),

    tool(
      'dns_lookup',
      'Look up DNS records (A, AAAA, CNAME, MX, NS, TXT) for an in-scope host.',
      obj({ host: str('Hostname, e.g. "api.example.com"') }, ['host']),
      async ({ host }) => {
        await scopeTarget(host, 'GET', { hostOnly: true });
        return recon.dnsRecords(hostOf(host));
      },
      { action: true },
    ),

    tool(
      'subdomain_enum',
      'Find subdomains of an in-scope domain using certificate-transparency logs (crt.sh) plus a small DNS wordlist. Marks which names resolve. Use before probing.',
      obj({ domain: str('Root domain, e.g. "example.com"'), wordlist: { type: 'boolean', description: 'Also try common names like api/dev/staging (default true)' } }, ['domain']),
      async ({ domain, wordlist = true }) => {
        const root = hostOf(domain);
        // Enumerating under a wildcard asset is the point of the wildcard;
        // the apex itself is not thereby in scope, and every reported
        // name is still exact-filtered below.
        const scope = await resolveScope(userId, { chatId });
        const wildcardRoot = scope.assets.some((a) => hostOf(String(a.identifier).replace(/^https?:\/\//i, '').replace(/^\*\./, '')) === root && /^\*\.|^https?:\/\/\*\./i.test(String(a.identifier)));
        if (!wildcardRoot) await scopeTarget(domain, 'GET', { hostOnly: true });
        // Heavy tool layer (Cycle 16): wordlist enumeration serialises
        // behind the same single heavy slot as sandbox runs, whatever
        // the worker declared at assignment.
        const { withHeavySlot } = await import('./sandbox.js');
        const res = await withHeavySlot(() => recon.enumSubdomains(root, { wordlist }));
        // Only report names that are themselves in scope.
        const inScope = [];
        for (const s of res.subdomains) if (await isInScope(userId, s.name, { chatId })) inScope.push(s);
        return { ...res, subdomains: inScope, count: inScope.length, live: inScope.filter((s) => s.resolves).length };
      },
      { action: true },
    ),

    tool(
      'port_scan',
      'TCP connect scan of an in-scope host (about 80 common ports by default, or the ports you list). Lightweight nmap stand-in: reports open ports with service guesses and banners.',
      obj({ host: str('Hostname or IP'), ports: { type: 'array', items: { type: 'integer' }, description: 'Ports to check (optional, max 1000)' } }, ['host']),
      async ({ host, ports }) => {
        const asset = await scopeTarget(host, 'GET', { hostOnly: true });
        // Asset-exact ports: an asset naming a port (explicitly or via
        // scheme default) authorises scanning that port only; a bare
        // host / wildcard / CIDR asset authorises the requested set.
        const { parseScopeRef } = await import('../lib/scopeMatch.js');
        const assetPort = parseScopeRef(asset.identifier)?.port ?? null;
        const requested = Array.isArray(ports) && ports.length ? ports.map(Number) : null;
        const allowed = assetPort === null ? requested : [assetPort];
        const { withHeavySlot } = await import('./sandbox.js');
        const out = await withHeavySlot(() => recon.portScan(hostOf(host), { ports: allowed ?? undefined }));
        return assetPort === null ? out : { ...out, scopeNote: `Scope asset ${asset.identifier} names port ${assetPort}; only that port was scanned.` };
      },
      { action: true },
    ),

    tool(
      'http_probe',
      'Probe an in-scope host or URL over https and http: status, page title, server/tech headers, redirect target, cookie flags and missing security headers.',
      obj({ target: str('Host or URL') }, ['target']),
      async ({ target }) => {
        await scopeTarget(target, 'GET', { hostOnly: !String(target).includes('://') });
        return recon.httpProbe(target, { assertScope: hopScope('GET') });
      },
      { action: true },
    ),

    tool(
      'tls_check',
      'Read the TLS certificate and connection details of an in-scope host: issuer, expiry, names covered, protocol and cipher.',
      obj({ host: str('Hostname'), port: { type: 'integer', description: 'Default 443' } }, ['host']),
      async ({ host, port = 443 }) => {
        await scopeTarget(host, 'GET', { hostOnly: true, port: Number(port) || 443 });
        return recon.tlsInfo(hostOf(host), port);
      },
      { action: true },
    ),

    tool(
      'browser_open',
      'Open a URL in a headless browser and read the rendered page (for JavaScript-heavy targets). Pass steps to drive a multi-step flow in the same browser: click, fill, type, press, goto, wait, waitForSelector — e.g. fill a login form and submit it, then read the resulting page, its network requests and cookies. In-scope targets only; every navigation and request is scope-checked, so a click can never follow the browser out of scope. Launches a fresh Chromium per use and always closes it — nothing lingers on the server. Requires the optional Playwright dependency.',
      obj({
        url: str('URL to open'),
        waitMs: { type: 'integer', description: 'Extra wait after load (default 2000)' },
        steps: { type: 'array', description: 'Optional multi-step actions, in order. Each: { action, selector?, value?, key?, url?, ms?, timeoutMs? }. Actions: click, fill, type, press, goto, wait, waitForSelector. fill/type values are never logged.' },
        captureNetwork: { type: 'boolean', description: 'Record request URL/method/status (default true)' },
        captureCookies: { type: 'boolean', description: 'Read the page origin cookies (default true)' },
        includeBodies: { type: 'boolean', description: 'Also capture document/xhr/fetch response bodies, size-capped (default false)' },
        maxBodyBytes: { type: 'integer', description: 'Per-body cap in bytes (default 4096, max 65536)' },
        timeoutMs: { type: 'integer', description: 'Hard session deadline in ms (default 60000)' },
      }, ['url']),
      async ({ url, waitMs = 2000, steps, captureNetwork = true, captureCookies = true, includeBodies = false, maxBodyBytes = 4096, timeoutMs = 60000 }) => {
        await scopeTarget(url, 'GET');
        const { renderPage, interactWithPage } = await import('./browser.js');
        const result = steps?.length
          ? await interactWithPage({
              url,
              steps,
              // Authorisation on EVERY hop, not just the first URL: scopeTarget
              // is assertInScope; assertPublicHost is the SSRF guard.
              checkScope: async (u, method) => { await scopeTarget(u, method ?? 'GET'); await assertPublicHost(hostOf(u), { allowPrivate: false }); },
              waitMs,
              captureNetwork,
              captureCookies,
              includeBodies,
              maxBodyBytes,
              timeoutMs,
            })
          : await renderPage({ url, waitMs, checkScope: (u, method) => scopeTarget(u, method ?? 'GET') });
        // Capture the rendered page as redacted evidence (text + status only;
        // cookies and filled values are never captured).
        if (result?.ok && chatId) {
          const evidence = await captureHttpEvidence(userId, chatId, {
            request: { method: 'GET', url: result.url ?? url, headers: {}, body: '' },
            response: { status: result.status ?? null, headers: {}, body: result.text ?? '' },
            tool: 'browser_open',
            actor: 'unauth',
            note: result.title ? `title: ${String(result.title).slice(0, 200)}` : null,
          }).catch(() => null);
          if (evidence) return { ...result, evidenceRef: evidence };
        }
        return result;
      },
      { action: true },
    ),

    tool(
      'run_command',
      'Run a recon tool inside the sandboxed job container (httpx, subfinder, nuclei, ffuf, nmap, curl, dig). One heavy run at a time; hard memory/CPU/pids caps with a watchdog that kills over-limit runs. Only the hunt workspace is mounted; egress only to in-scope targets (scope-checked before launch). Disabled unless SANDBOX_DRIVER=docker is configured.',
      obj(
        {
          command: str('Binary to run, e.g. "subfinder"'),
          args: { type: 'array', items: { type: 'string' }, description: 'Arguments' },
          network: { type: 'string', enum: ['auto', 'offline', 'scoped'], description: 'auto (default): network only when a target is given; offline: no network; scoped: network to the scope-checked target' },
        },
        ['command'],
      ),
      async ({ command, args = [], network = 'auto' }) => {
        const { runSandboxed } = await import('./sandbox.js');
        const { workspaceRoot } = await import('../storage/workspace.js');
        return runSandboxed({ userId, chatId, command, args, workspaceDir: workspaceRoot(userId), network });
      },
      { action: true },
    ),

    tool(
      'install_tool',
      'Install a tool you lack, so you can use it in this hunt. Downloads are allow-listed only (npm registry, PyPI, Go proxy, GitHub releases) and checksum-verified where a checksum is published; anything else is refused. The installed tool runs only inside the sandbox, under the same scope gate as the built-in tools. Size cap 50 MB; least-recently-used tools are removed automatically when space is tight.',
      obj(
        {
          url: str('Full download URL of the tool binary/script (allow-listed host only)'),
          package: str('Or a package: npm:<name>@<version> or pypi:<name>==<version>'),
          name: str('Name to install it as (optional; defaults to the file name in the URL)'),
          checksum: str('Expected sha256/sha512 checksum (optional; registry checksums are verified automatically)'),
          purpose: str('Why you need this tool (optional)'),
        },
      ),
      async ({ url, package: pkg, name, checksum, purpose }) => {
        const { installTool } = await import('./installTool.js');
        return installTool(userId, { url, package: pkg, name, checksum, purpose });
      },
      { action: true },
    ),

    tool(
      'write_script',
      'Write a small script of your own (bash, python or node) into workspace scripts/ so you can reuse and improve it across hunts. Scripts run only inside the sandbox, under the same scope gate as any tool. Name must end .sh, .bash, .py or .js; 64 KB max. Writing the same name again updates it (version goes up).',
      obj(
        {
          name: str('Script file name, e.g. "probe-headers.sh" or "check-xss.py"'),
          content: str('Full script contents'),
          note: str('What it does / what changed in this version (optional)'),
        },
        ['name', 'content'],
      ),
      async ({ name, content, note }) => {
        const { writeScript } = await import('./agentScripts.js');
        return writeScript(userId, { name, content, note, chatId });
      },
      { action: true },
    ),

    tool(
      'run_script',
      'Run one of your scripts (from write_script) inside the sandbox. Target arguments are scope-checked exactly like any tool run. Note: the sandbox image only ships sh today, so .sh scripts run now; bash/python/node scripts fail honestly until the sandbox image gains those interpreters.',
      obj(
        {
          name: str('Script file name, e.g. "probe-headers.sh"'),
          args: { type: 'array', items: { type: 'string' }, description: 'Arguments to the script (in-scope targets only)' },
        },
        ['name'],
      ),
      async ({ name, args = [] }) => {
        const { runScript } = await import('./agentScripts.js');
        return runScript(userId, { name, args, chatId });
      },
      { action: true },
    ),

    // ---- deep hunting: playbooks + verification (self-tooling) ----
    tool(
      'get_playbook',
      'Get the deep test cases for one bug class against one target (42 playbooks: headers/CORS/cookies, auth/session, IDOR/access control, XSS, SSRF, open redirect, injection, SQLi, info disclosure, API exposure, subdomain takeover, business logic, JWT, OAuth, race conditions and more — the full list is in your instructions). Work through the checks instead of surface recon.',
      obj(
        {
          bugClass: str('Playbook id, e.g. headers-cors-cookies, auth-session, idor-access-control, xss, ssrf, open-redirect, injection, sqli, info-disclosure, api-exposure, subdomain-takeover, business-logic, jwt, oauth'),
          target: str('In-scope target, e.g. https://api.example.com/login'),
        },
        ['bugClass'],
      ),
      async ({ bugClass, target }) => {
        const { enumerateChecks } = await import('./playbooks.js');
        return enumerateChecks(bugClass, target ?? '');
      },
    ),

    tool(
      'verify_finding',
      'Record a candidate finding and say whether you reproduced it. Verification classes: (1) evidence-verified (the only confirmed class): pass evidenceRefs captured as the claimed actor, retest {url, method, headers/body or vaultRef} for the bound request, AND blind {actor, control, marker, param?} — B0SS runs a code-judged treatment/control pair (treatment replay must return the bound status with your specific marker present; the code-built control — strip-auth, mutate-id, drop-param or benign-value — must NOT contain the marker). strip-auth/mutate-id require differential_test refs for actor A (reference, exact same object, marker present) and B/unauth (treatment) under ANY family label — own-object access never confirms. drop-param/benign-value only prove input-driven families bound to the payload parameter; plain reflection is not XSS. POST/state-changing methods and TRACE are judged from differential artefacts only, never replayed live. Max 3 blind attempts per finding per hunt; the latest attempt wins. (2) evidence-candidate: captured evidence + reproduced retest but no passed blind check — NOT confirmed. (3) legacy-verified: reproduced=true AND steps with no captured proof — self-attested only. Anything else is UNVERIFIED/suspected. Only blind-passed evidence-verified findings teach the learning memory.',
      obj(
        {
          title: str('Finding title, e.g. "Reflected XSS on search"'),
          bugClass: str('Playbook class, e.g. "xss" (optional)'),
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'], description: 'Default low' },
          target: str('Target URL or host'),
          evidence: str('What you saw: requests, responses, headers (no secrets)'),
          impact: str('Impact of the bug for the elite report (optional; reviewer placeholder otherwise)'),
          remediation: str('Remediation guidance for the elite report (optional; reviewer placeholder otherwise)'),
          reproduction: str('Exact steps to reproduce it, so anyone can re-run them'),
          reproduced: { type: 'boolean', description: 'true only if you actually reproduced it with those steps' },
          evidenceRefs: { type: 'array', description: 'Evidence references captured by http_fetch / browser_open / differential_test (the evidenceRef objects, or their ids)', items: { type: ['object', 'string'] } },
          retest: { type: ['boolean', 'object'], description: 'true = replay GET target scope-checked; or {url, method, headers, body, vaultRef, actor} for the exact bound request. expectStatus/expectBodyContains are deprecated (candidate leg only, ignored by the blind judgement). State-changing replays only on your own test accounts/objects.' },
          blind: {
            type: 'object',
            description: 'Blind treatment/control check: {actor: unauth|A|B, control: strip-auth|mutate-id|drop-param|benign-value, marker: specific value (>=8 chars or canary/email-like, never generic page text) present in the bound evidence response, param?: parameter for drop-param/benign-value/mutate-id, vaultRef?: host-bound secret for the treatment replay}. B0SS selects the bound artefact from evidenceRefs in code and judges the pair; the marker is stored only as a hash.',
            properties: {
              actor: { type: 'string', enum: ['unauth', 'A', 'B'] },
              control: { type: 'string', enum: BLIND_CONTROLS },
              marker: { type: 'string' },
              param: { type: 'string' },
              vaultRef: { type: 'string' },
            },
            required: ['actor', 'control', 'marker'],
            additionalProperties: false,
          },
          requireEvidenceGate: { type: 'boolean', description: 'true = only the evidence+retest+blind gate can verify this finding (no legacy-verified path)' },
        },
        ['title'],
      ),
      async (args) => {
        const { recordFinding, listFindings } = await import('./verification.js');
        // Record-only scope validation: a finding about a target outside the
        // known scope is refused, so the graph/report stay clean.
        if (args.target) {
          const check = await recordScopeCheck(userId, chatId, args.target);
          if (check.known && !check.inScope) {
            return { ok: false, code: 'out_of_scope', error: `That target is not in scope for this hunt, so no finding was recorded for it. If it is in scope, verify the program / ownership first.` };
          }
        }
        // Validate evidence refs against the artefacts on disk: a made-up or
        // tampered ref never counts toward the gate.
        const validRefs = [];
        const artefacts = [];
        const invalidRefs = [];
        for (const ref of args.evidenceRefs ?? []) {
          const id = typeof ref === 'string' ? ref : ref?.id;
          const read = id && chatId ? await readEvidence(userId, chatId, id).catch(() => null) : null;
          if (read?.ok && read.hashOk) {
            validRefs.push(evidenceRef(read.evidence));
            artefacts.push(read.evidence);
          } else invalidRefs.push(String(id ?? 'unknown'));
        }
        let retestRecord = null;
        let blindCheck = null;
        const spec = args.retest === true ? {} : (args.retest ?? {});
        const request = {
          url: spec.url ?? args.target,
          method: String(spec.method ?? 'GET').toUpperCase(),
          headers: spec.headers ?? {},
          body: spec.body,
        };
        const runtime = huntRuntimeFor(userId, chatId, ctx);
        const plainRetest = async () => {
          const headers = { ...request.headers };
          const vaultRef = spec.vaultRef ?? args.blind?.vaultRef;
          if (vaultRef && !headers.Authorization && !headers.authorization) {
            const secret = await resolveVaultRef(userId, vaultRef, hostOf(request.url));
            headers.Authorization = /^(Basic|Bearer|Token) /.test(secret) ? secret : `Bearer ${secret}`;
          }
          // performRetest scope-checks every hop; an out-of-scope retest
          // throws forbidden and is surfaced, never recorded as a finding.
          const record = await performRetest(userId, chatId, {
            request: { ...request, headers },
            expect: { status: spec.expectStatus ?? null, bodyContains: spec.expectBodyContains ?? null },
            actor: spec.actor ?? args.blind?.actor ?? null,
            assertScope: async (uid, target, opts) => assertInScope(uid, target, { chatId, method: opts?.method ?? request.method }),
            // Scope-check every redirect hop + raw transport (TRACE-safe).
            transport: (target, opts) => scopeCheckedFetch(target, {
              ...opts,
              assertScope: hopScope(request.method),
              transport: singleHopTransport,
              governor: runtime.governor,
              backoffStatuses: [429, 503],
            }),
          });
          if (record.evidenceRef && !validRefs.some((r) => r.id === record.evidenceRef.id)) {
            validRefs.push(record.evidenceRef);
          }
          return record;
        };
        if (args.blind) {
          if (!request.url) return { ok: false, code: 'validation', error: 'A blind check needs the bound request URL (retest.url or target).' };
          const fingerprint = findingFingerprint({ bugClass: args.bugClass ?? null, target: args.target ?? request.url, title: args.title, method: request.method, param: args.blind?.param ?? null });
          const existingRecords = chatId ? await listFindings(userId, chatId).catch(() => []) : [];
          const existing = existingRecords.find((r) => r.kind === 'finding'
            && (r.fingerprint ?? findingFingerprint({ ...r, method: r.method ?? r.retest?.method ?? null, param: r.param ?? null })) === fingerprint);
          const priorAttempts = existing?.blindAttempts?.length ?? (existing?.blindCheck ? 1 : 0);
          // Code-run treatment/control pair. A forbidden hop throws and is
          // surfaced, never recorded; every other outcome is recorded with
          // reason codes. Agent expect* fields play no part in the judgement.
          const out = await runBlindCheck(userId, chatId, {
            bugClass: args.bugClass ?? null,
            target: args.target ?? request.url,
            fingerprint,
            request,
            blind: { ...args.blind, vaultRef: args.blind.vaultRef ?? spec.vaultRef },
            artefacts,
            existingRecords,
            priorAttempts,
            assertScope: hopScope(request.method),
            transport: singleHopTransport,
            governor: runtime.governor,
            resolveSecret: (ref, host) => resolveVaultRef(userId, ref, host),
          });
          blindCheck = out.blindCheck;
          retestRecord = out.retest;
          // Blind blocked before any treatment (bad marker, unbound
          // evidence, attempts exhausted…): a plain retest can still earn
          // evidence-candidate for safe methods / POST. State-changing
          // methods are never replayed as a fallback.
          if (!retestRecord && args.retest
            && !(blindCheck.reasons ?? []).some((r) => r.startsWith('vault-'))
            && ['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
            retestRecord = await plainRetest();
          }
        } else if (args.retest) {
          if (!request.url) return { ok: false, code: 'validation', error: 'A retest needs a URL (retest.url or target).' };
          retestRecord = await plainRetest();
        }
        const evidenceBound = Boolean(args.requireEvidenceGate || (args.evidenceRefs?.length) || args.retest || args.blind);
        const record = await recordFinding(userId, chatId, {
          title: args.title,
          bugClass: args.bugClass ?? null,
          severity: args.severity ?? 'low',
          target: args.target ?? null,
          evidence: args.evidence ?? '',
          reproduction: args.reproduction ?? '',
          impact: args.impact ?? null,
          remediation: args.remediation ?? null,
          reproduced: args.reproduced === true,
          evidenceRefs: evidenceBound ? validRefs : null,
          retest: retestRecord,
          blindCheck,
          requireEvidenceGate: evidenceBound,
          method: request.method,
          param: args.blind?.param ?? null,
        });
        // A non-suspected finding becomes a graph finding node (anchored,
        // deduped), provenance carrying its honest verification class.
        if (verificationClass(record) !== 'suspected' && chatId && args.target) {
          await withHuntGraph(userId, chatId, (graph) => addNodeIn(graph, {
            kind: 'finding',
            text: record.title,
            anchors: [args.target],
            severity: record.severity,
            source: 'verify_finding',
            provenance: {
              findingId: record.id,
              verificationClass: verificationClass(record),
              evidenceBound: isEvidenceBoundVerified(record),
              blindOutcome: (record.blindCheck ?? blindCheck)?.outcome ?? null,
            },
          })).catch(() => null);
        }
        // Cycle 5 blind feeder write-back: a blind pass keeps the matrix
        // leak cell + fingerprint; a blind fail downgrades leak->suspected.
        // No blind judgement/attempt/evidence-class semantics change here.
        if (blindCheck && chatId) {
          await withHuntGraph(userId, chatId, (graph) => applyLogicBlindOutcomeIn(graph, {
            outcome: blindCheck.outcome,
            fingerprint: record.fingerprint ?? null,
            evidenceIds: validRefs.map((r) => r.id),
          })).catch(() => null);
          await withHuntGraph(userId, chatId, (graph) => applyBlindOutcomeIn(graph, {
            target: request.url ?? args.target,
            actor: blindCheck.claimActor ?? args.blind?.actor,
            outcome: blindCheck.outcome,
            method: request.method,
            fingerprint: record.fingerprint ?? findingFingerprint({ bugClass: args.bugClass ?? null, target: args.target ?? request.url, title: args.title, method: request.method, param: args.blind?.param ?? null }),
            evidenceIds: validRefs.map((r) => r.id),
          })).catch(() => null);
        }
        const gateNote = record.gateMissing?.length
          ? ` Missing for evidence-verified: ${record.gateMissing.join(', ')}.`
          : '';
        const cls = record.verificationClass ?? verificationClass(record);
        const blind = record.blindCheck ?? blindCheck;
        const blindNote = blind
          ? ` Blind check ${blind.outcome} (${blind.mode}, control ${blind.controlKind ?? '?'}, actor ${blind.claimActor ?? '?'}).${blind.reasons?.length ? ` ${blindGuidance(blind.reasons)}` : ''}`
          : '';
        return {
          ok: true,
          record,
          verificationClass: cls,
          ...(blind ? { blindCheck: blind } : {}),
          ...(invalidRefs.length ? { invalidEvidenceRefs: invalidRefs } : {}),
          note: cls === 'evidence-verified'
            ? `Evidence-verified and recorded — blind treatment/control pair passed on bound captured proof.${blindNote} Now capture elite report media with record_reproduction (findingId=${record.id}, reproduction steps + expect proof state) so the report carries the screen recording and key-step screenshots.`
            : cls === 'evidence-candidate'
              ? `Recorded as EVIDENCE-CANDIDATE — captured proof + reproduced retest, but the blind check has not passed, so this is NOT a confirmed bug. Supply blind {actor, control, marker} with the bound evidenceRefs to confirm it.${blindNote}${gateNote}`
              : cls === 'legacy-verified'
                ? `Recorded as LEGACY-VERIFIED — self-attested reproduction with no captured proof. Not evidence-verified and not a confirmed bug; capture proof with http_fetch / browser_open / differential_test (pass its evidenceRef) and pass a blind check to upgrade it.${blindNote}`
                : `Recorded as UNVERIFIED (suspected) — reproduce it before calling it a bug.${blindNote}${gateNote}`,
        };
      },
      { action: true },
    ),

    tool(
      'record_reproduction',
      'Capture elite report media for a finding: bounded browser session (<=120s, 1280x720) screen-recording the reproduction + key-step screenshots, hash-bound to the finding, in the Library. Call after verify_finding earns evidence-verified. expect names the proof state code must see; media is elite proof only when it matched AND the finding is evidence-verified — failed/partial attempts are labelled, never proof. In-scope only. Click/press steps need confirmOwnObject=true (own test account/objects, non-destructive). Filled values never stored; password/OTP/card fields blurred.',
      obj({
        findingId: str('Finding id from verify_finding (record.id)'),
        url: str('Reproduction start URL (in scope, same host as the finding target)'),
        steps: { type: 'array', description: 'Reproduction steps in order (max 30). Each: { action, selector?, value?, key?, url?, ms?, timeoutMs?, label? }. Actions: click, fill, type, press, goto, wait, waitForSelector.' },
        actor: { type: 'string', enum: ['unauth', 'A', 'B'], description: 'Actor reproducing (match the blind claim actor for elite media)' },
        expect: {
          type: 'object',
          description: 'Proof state code must see at the end: { textContains?, selector?, urlContains?, status? }. At least one is required for the media to count as reproduced.',
          properties: {
            textContains: str('Specific text visible only in the bug state'),
            selector: str('CSS selector present only in the bug state'),
            urlContains: str('Substring of the final URL in the bug state'),
            status: { type: 'integer', description: 'Final navigation HTTP status' },
          },
          additionalProperties: false,
        },
        vaultRef: str('Optional "vault:<id>" secret sent as Authorization for the actor session'),
        confirmOwnObject: { type: 'boolean', description: 'Required true when steps click/press (form-submit capable): confirms own test account/objects only, non-destructive' },
        force: { type: 'boolean', description: 'Re-record even if an identical reproduction already exists' },
      }, ['findingId', 'url']),
      async (args) => {
        if (!chatId) return { ok: false, code: 'no_hunt', error: 'record_reproduction needs a hunt chat so media binds to the finding.' };
        const steps = Array.isArray(args.steps) ? args.steps : [];
        const stateChanging = steps.some((st) => ['click', 'press'].includes(st?.action));
        if (stateChanging && args.confirmOwnObject !== true) {
          return {
            ok: false, code: 'confirm_own_object_required',
            error: 'These steps click/press and can submit forms. Pass confirmOwnObject=true only if this reproduction uses your own test account/objects and is non-destructive; otherwise use read-only steps (goto/wait/waitForSelector).',
          };
        }
        await scopeTarget(args.url, 'GET');
        const { listFindings, attachFindingMedia } = await import('./verification.js');
        const records = await listFindings(userId, chatId).catch(() => []);
        const finding = records.find((r) => r.kind === 'finding' && r.id === args.findingId);
        if (!finding) {
          return { ok: false, code: 'finding_not_found', error: `No finding ${args.findingId} in this hunt; verify_finding first, then record its reproduction.` };
        }
        let headers = null;
        if (args.vaultRef) {
          const secret = await resolveVaultRef(userId, args.vaultRef, hostOf(args.url));
          headers = { Authorization: /^(Basic|Bearer|Token) /.test(secret) ? secret : `Bearer ${secret}` };
        }
        const { recordReproductionMedia } = await import('./huntMedia.js');
        const out = await recordReproductionMedia(userId, chatId, {
          finding,
          url: args.url,
          steps,
          actor: args.actor ?? finding.blindCheck?.claimActor ?? null,
          expect: args.expect ?? null,
          headers,
          force: args.force === true,
          checkScope: async (u, method) => { await scopeTarget(u, method ?? 'GET'); await assertPublicHost(hostOf(u), { allowPrivate: false }); },
        });
        if (!out.ok) return out;
        const updated = await attachFindingMedia(userId, chatId, finding.id, out.ref).catch(() => null);
        // Captured proof page also lands as a redacted evidence artefact
        // reference in the manifest network log; the media manifest is
        // the binding record, so no extra artefact is minted here.
        return {
          ok: true,
          deduped: out.deduped === true,
          media: out.ref,
          presentation: out.presentation,
          outcome: out.manifest.outcome,
          captureMethod: out.manifest.recording?.captureMethod ?? 'frame-sequence',
          screenshots: (out.manifest.screenshots ?? []).length,
          library: out.library ?? [],
          finding: updated ? { id: updated.id, verificationClass: updated.verificationClass, mediaRefs: updated.mediaRefs } : null,
          note: out.note,
        };
      },
      { action: true },
    ),

    tool(
      'differential_test',
      'A/B differential test: replay the SAME request as unauth / account A / account B and compare status + body in code (broken access control shows up when B or nobody gets what only A should get). Each actor response is captured as redacted evidence; hints are NOT findings — confirm with verify_finding (evidenceRefs + bound retest + blind treatment/control check). Pass per-actor headers or a vaultRef for A/B, and declare ownerActor/sensitivity so the authz matrix can judge leak vs allowed (undeclared = suspected at most). Unauth always strips auth headers and never carries an auth cookie. SESSION JARS: each actor replays its own sealed jar (captured from in-scope Set-Cookie via http_fetch login or earlier differential runs, domain/path/secure/expiry rules, no cross-actor leakage) — after logging in as A/B via http_fetch you do not need to paste Cookie headers here; an explicit Cookie seeds the jar once and server rotation then wins (freshSession per actor = re-login). PUT/PATCH/DELETE need confirmOwnObject + declared private owner. In-scope targets only, every redirect hop scope-checked, noise-governed.',
      obj(
        {
          url: str('Full in-scope URL to replay'),
          method: { type: 'string', enum: ['GET', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE', 'TRACE'], description: 'Default GET' },
          headers: { type: 'object', description: 'Headers shared by every actor' },
          body: str('Request body (same for every actor)'),
          riskFamily: str('Frontier family, e.g. "access-control" (default)'),
          actors: {
            type: 'array',
            description: 'Actors to replay as, e.g. [{label:"unauth"},{label:"A",vaultRef:"vault:…"},{label:"B",headers:{Cookie:"…"}}]. Default unauth + A.',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', enum: ['unauth', 'A', 'B'] },
                headers: { type: 'object' },
                vaultRef: str('Optional "vault:<id>" secret sent as Authorization for this actor'),
                freshSession: { type: 'boolean', description: 'Clear this actor session jar before replay (re-login); explicit Cookie header then reseeds it' },
              },
              required: ['label'],
              additionalProperties: false,
            },
          },
          ignoreJsonPaths: { type: 'array', items: { type: 'string' }, description: 'JSON paths to ignore in the diff (volatile fields)' },
          ownerActor: { type: 'string', enum: ['A', 'B', 'shared', 'public', 'unknown'], description: 'Declare whose object this is (authz matrix expectation). A/B + sensitivity private = only the owner may reach it.' },
          sensitivity: { type: 'string', enum: ['private', 'shared', 'public', 'unknown'], description: 'Declare data sensitivity for the authz matrix (private/shared/public/unknown)' },
          functionKind: { type: 'string', enum: ['object-read', 'object-write', 'collection', 'function', 'admin-function', 'unknown'], description: 'Declare function kind (default inferred from method/path)' },
          objectParam: str('Query/body parameter carrying the object id, if not a path segment (optional)'),
          confirmOwnObject: { type: 'boolean', description: 'PUT/PATCH/DELETE only: confirm this is your OWN test object (requires declared private owner)' },
          force: { type: 'boolean', description: 'Re-run even when fresh same-epoch matrix cells exist (default: cached, zero requests)' },
        },
        ['url'],
      ),
      async ({ url, method = 'GET', headers = {}, body, riskFamily = 'access-control', actors, ignoreJsonPaths = [], ownerActor, sensitivity, functionKind, objectParam, confirmOwnObject, force }) => {
        const verb = String(method).toUpperCase();
        await assertInScope(userId, url, { chatId, method: verb });
        // No actors named: differential defaults to unauth+A+B when B has
        // registered credentials, else unauth+A with a no-account-b hint.
        const actorSpecs = actors?.length ? actors : null;
        const resolvedActors = [];
        for (const actor of actorSpecs ?? []) {
          const actorHeaders = { ...(actor.headers ?? {}) };
          if (actor.vaultRef) {
            // Host-bound vault resolution (existing resolveVaultRef contract).
            const secret = await resolveVaultRef(userId, actor.vaultRef, hostOf(url));
            actorHeaders.Authorization = secret.startsWith('Basic ') || secret.startsWith('Bearer ') || secret.startsWith('Token ') ? secret : `Bearer ${secret}`;
          }
          // vaultRef travels only into the internal actor registry; it is
          // never rendered in the tool result.
          resolvedActors.push({ label: actor.label, headers: actorHeaders, vaultRef: actor.vaultRef ?? null });
        }
        const runtime = huntRuntimeFor(userId, chatId, ctx);
        const out = await runDifferential(userId, chatId, {
          request: { method: verb, url, headers, body },
          actors: actorSpecs ? resolvedActors : null,
          ownerActor, sensitivity, functionKind, objectParam, confirmOwnObject, force,
          riskFamily,
          assertScope: hopScope(verb),
          transport: singleHopTransport,
          governor: runtime.governor,
          ignoreJsonPaths,
        });
        return {
          ok: true,
          ...out,
          note: out.cached
            ? 'Cached authz matrix cells (fresh, same credential epoch) — zero requests made. Pass force=true to retest.'
            : out.hints.length
              ? 'Hints only — not findings; matrix leak/suspected cells are unverified until a blind pair passes. Confirm the data is private to the owner, then verify_finding with these evidenceRefs, the bound retest request and blind {actor, control, marker}.'
              : 'No differential hint: actors did not receive the same data. Record the outcome on your hypothesis.',
        };
      },
      { action: true },
    ),


    tool(
      'differential_sweep',
      'Batch A/B sweep: replay MANY candidate object routes (from discover_api templates / analyze_js endpoints) as unauth/A/B in one call. Candidates are deduped by route template (/api/users/1 and /api/users/2 = one entry), object-slot routes run first, each entry uses the full differential machinery (scope-checked hops, session jars, evidence, authz matrix, fresh-cell cache = zero requests), and the sweep stops on the first governor/429/503 brake. GET/HEAD only — state-changing verbs stay single declared differential_test calls. Declare ownerActor/sensitivity per target (or once for the batch) so the matrix can judge leak vs allowed. Ranked hints are NOT findings: confirm with verify_finding blind pairs.',
      obj(
        {
          targets: {
            type: 'array',
            description: 'Candidate URLs (strings) or {url, ownerActor, sensitivity} objects. Max 20 planned, default 12.',
            items: { type: ['string', 'object'] },
          },
          actors: {
            type: 'array',
            description: 'Actors to replay as, e.g. [{label:"unauth"},{label:"A",vaultRef:"vault:…"},{label:"B"}]. Default unauth + A (+B when registered).',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', enum: ['unauth', 'A', 'B'] },
                headers: { type: 'object' },
                vaultRef: str('Optional "vault:<id>" secret sent as Authorization for this actor (resolved per target host)'),
                freshSession: { type: 'boolean' },
              },
              required: ['label'],
              additionalProperties: false,
            },
          },
          ownerActor: { type: 'string', enum: ['A', 'B', 'shared', 'public', 'unknown'], description: 'Default owner declaration for targets without their own' },
          sensitivity: { type: 'string', enum: ['private', 'shared', 'public', 'unknown'], description: 'Default sensitivity declaration' },
          maxTargets: { type: 'integer', description: 'Planned entries cap (default 12, max 20)' },
          force: { type: 'boolean', description: 'Re-run even when fresh matrix cells exist' },
        },
        ['targets'],
      ),
      async ({ targets, actors, ownerActor, sensitivity, maxTargets, force }) => {
        const runtime = huntRuntimeFor(userId, chatId, ctx);
        const actorsFor = actors?.length ? async (url) => {
          const resolved = [];
          for (const actor of actors) {
            const actorHeaders = { ...(actor.headers ?? {}) };
            if (actor.vaultRef) {
              const secret = await resolveVaultRef(userId, actor.vaultRef, hostOf(url));
              actorHeaders.Authorization = secret.startsWith('Basic ') || secret.startsWith('Bearer ') || secret.startsWith('Token ') ? secret : `Bearer ${secret}`;
            }
            resolved.push({ label: actor.label, headers: actorHeaders, vaultRef: actor.vaultRef ?? null, freshSession: actor.freshSession === true });
          }
          return resolved;
        } : null;
        const out = await runBatchSweep(userId, chatId, {
          targets, actorsFor, ownerActor, sensitivity, maxTargets, force,
          assertScope: hopScope('GET'),
          transport: singleHopTransport,
          governor: runtime.governor,
        });
        return out;
      },
      { action: true },
    ),

    tool(
      'probe_input',
      'Deterministic input-probe pack for ONE parameter: sends a benign baseline, then a fixed ordered payload set (reflection, SQL error, SSTI arithmetic, path traversal, open redirect) with a stable marker, and judges signals in code against the baseline (raw vs encoded reflection, DB error signatures, 31337*7 evaluated, passwd shape, redirect Location — the out-of-scope redirect hop is refused, never fetched). Sequential, capped, stops on governor/429/503, every hop scope-checked. Signals are leads, NOT findings: plain reflection is not XSS, an error string is not SQLi — confirm with verify_finding blind pairs. Baseline and signal responses are captured as evidence.',
      obj(
        {
          url: str('In-scope URL carrying the parameter'),
          param: str('Parameter name to probe, e.g. "q" or "redirect"'),
          location: { type: 'string', enum: ['query', 'json', 'form'], description: 'Where the parameter lives (default query; json/form POST)' },
          families: { type: 'array', items: { type: 'string', enum: [...PROBE_FAMILIES] }, description: 'Families to run (default all)' },
          headers: { type: 'object', description: 'Headers sent with every probe (e.g. your test-account session)' },
          bodyTemplate: { type: 'object', description: 'Base JSON/form fields for json/form locations (the probed param is overwritten)' },
          actor: { type: 'string', enum: ['unauth', 'A', 'B'], description: 'Actor label for evidence capture (default unauth)' },
          maxProbes: { type: 'integer', description: 'Probe cap (default 12, max 16)' },
        },
        ['url', 'param'],
      ),
      async ({ url, param, location = 'query', families, headers = {}, bodyTemplate, actor = 'unauth', maxProbes }) => {
        await scopeTarget(url, location === 'query' ? 'GET' : 'POST');
        const runtime = huntRuntimeFor(userId, chatId, ctx);
        return runProbeInput({
          url, param, location, families, headers, bodyTemplate, maxProbes,
          assertScope: hopScope(location === 'query' ? 'GET' : 'POST'),
          transport: singleHopTransport,
          governor: runtime.governor,
          capture: (req, res) => captureHttpEvidence(userId, chatId, {
            request: { method: req.method, url: req.url, headers: { ...headers, ...req.headers }, body: req.body ?? '' },
            response: { status: res.status, headers: res.headers, body: String(res.body ?? '') },
            tool: 'probe_input', actor,
          }),
        });
      },
      { action: true },
    ),

    tool(
      'oob_canary',
      'Out-of-band canary for blind bugs (SSRF, XXE, blind XSS, command injection with no output channel). action=create mints an unguessable URL on B0SS own API origin — embed it in a payload sent to the IN-SCOPE target via http_fetch/probe_input (the canary host is never a target itself), with a label naming the probe. action=check lists this hunt canaries and their hits (time, method, path suffix, query keys, user-agent, source tag). A hit proves something fetched the URL only your payload knew; correlate label/timing, rule out your own fetch, then confirm via verify_finding. Canaries expire in 7 days.',
      obj(
        {
          action: { type: 'string', enum: ['create', 'check'], description: 'create | check' },
          label: str('Probe label, e.g. "ssrf-avatar-url" (create: names the canary; check: filter by it)'),
        },
        ['action'],
      ),
      async ({ action, label }) => {
        if (action === 'create') return { ok: true, ...(await createCanary(userId, chatId, { label })) };
        const canaries = await listCanaries(userId, chatId, { label });
        return {
          ok: true, canaries,
          hitCount: canaries.reduce((n, c) => n + c.hitCount, 0),
          note: canaries.some((c) => c.hitCount)
            ? 'Hits recorded — correlate label/timing/sourceTag with your payload, rule out your own fetch, then verify_finding. A hit alone is not a confirmed finding.'
            : 'No hits yet. Blind payloads can fire late (stored XSS, async jobs) — check again after other work.',
        };
      },
    ),

    tool(
      'authz_matrix',
      'Systematic authorization matrix (per-hunt memory of who may reach what). action=list: counts + next cells (leak > suspected > unknown-private > unknown) + capped redacted rows — leak/suspected are UNVERIFIED signals, not findings, until a blind pair passes. action=declare: declare a resource ownerActor/sensitivity/functionKind (or expectedOverrides) — stored observations reclassify in code with zero requests; also register actor credentials provenance (actorLabel + vaultRef, admin is registry-only). action=close: close cells with a MANDATORY reason. Work the next cells with differential_test declaring owner/sensitivity.',
      obj(
        {
          action: { type: 'string', enum: ['list', 'declare', 'close', 'register'], description: 'list | declare | close | register' },
          url: str('Resource URL (declare/close)'),
          method: { type: 'string', enum: ['GET', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE', 'TRACE'], description: 'Default GET' },
          resourceKey: str('Matrix resource key from list (close, optional alternative to url)'),
          actor: { type: 'string', enum: ['unauth', 'A', 'B'], description: 'Cell actor to close (REQUIRED for close — one actor per call)' },
          ownerActor: { type: 'string', enum: ['A', 'B', 'shared', 'public', 'unknown'], description: 'Declared owner (declare)' },
          sensitivity: { type: 'string', enum: ['private', 'shared', 'public', 'unknown'], description: 'Declared sensitivity (declare)' },
          functionKind: { type: 'string', enum: ['object-read', 'object-write', 'collection', 'function', 'admin-function', 'unknown'], description: 'Declared function kind (declare)' },
          objectParam: str('Object id parameter name (declare, optional)'),
          expectedOverrides: { type: 'object', description: 'Per-actor expectation override {unauth|A|B|admin: allow|deny|unknown} (declare)' },
          actorLabel: { type: 'string', enum: ['unauth', 'A', 'B', 'admin'], description: 'Actor to register credential provenance for (register; admin is registry-only)' },
          vaultRef: str('vault:<id> for actorLabel (register; stored internally only, never rendered)'),
          reason: str('Why this cell is closed — MANDATORY for close, concrete 40+ chars, recorded on the closed cell'),
          evidenceRefs: { type: 'array', description: 'Captured bot-wall evidenceRefs (close of unauth/registered actor requires 2+ code-validated artefacts)', items: { type: ['object', 'string'] } },
          limit: { type: 'integer', description: 'Max rows for list (default 50, cap 250)' },
        },
        ['action'],
      ),
      async (args) => {
        if (!chatId) return { ok: false, code: 'validation', error: 'authz_matrix needs a hunt chat.' };
        try {
          if (args.action === 'list') {
            const { listLeads: listExtractedLeads } = await import('./huntLeads.js').catch(() => ({ listLeads: null }));
            const leads = listExtractedLeads ? await listExtractedLeads(userId, chatId).catch(() => []) : [];
            const view = await withHuntGraph(userId, chatId, (graph) => {
              discoverFromAssetsIn(graph, { source: 'authz-matrix' });
              syncLeadsIn(graph, leads);
              return publicAuthzView(graph, { limit: Math.min(250, Math.max(1, Number(args.limit) || 50)) });
            });
            return {
              ok: true, ...view,
              note: 'Leak/suspected cells are unverified matrix signals — not findings until verify_finding blind pair passes. Declare owner/sensitivity, then work next cells with differential_test.',
            };
          }
          if (args.action === 'register') {
            if (!args.actorLabel) return { ok: false, code: 'validation', error: 'register needs actorLabel (unauth, A, B or admin).' };
            const actor = await withHuntGraph(userId, chatId, (graph) => {
              const registered = registerActorIn(graph, {
                label: args.actorLabel, vaultRef: args.vaultRef ?? null,
                authKind: args.vaultRef ? 'vault' : (args.actorLabel === 'unauth' ? 'none' : 'headers'),
                host: args.url ? hostOf(args.url) : null,
              });
              // Re-login (epoch bump) invalidates the old session jar now.
              syncJarEpochIn(ensureAuthz(graph), args.actorLabel, registered.credentialEpoch);
              return registered;
            });
            return { ok: true, actor, note: 'Credential provenance registered (vaultRef stored internally only). A changed vaultRef increments the credential epoch, stales that actor cells and clears its session jar (re-login).' };
          }
          if (args.action === 'declare') {
            if (!args.url) return { ok: false, code: 'validation', error: 'declare needs the resource url.' };
            await assertInScope(userId, args.url, { chatId, method: String(args.method ?? 'GET').toUpperCase() });
            const out = await withHuntGraph(userId, chatId, (graph) => {
              if (args.actorLabel) {
                const registered = registerActorIn(graph, {
                  label: args.actorLabel, vaultRef: args.vaultRef ?? null,
                  authKind: args.vaultRef ? 'vault' : 'headers', host: hostOf(args.url),
                });
                syncJarEpochIn(ensureAuthz(graph), args.actorLabel, registered.credentialEpoch);
              }
              const resource = upsertResourceIn(graph, {
                url: args.url, method: String(args.method ?? 'GET').toUpperCase(),
                ownerActor: args.ownerActor, sensitivity: args.sensitivity,
                functionKind: args.functionKind, objectParam: args.objectParam,
                expectedOverrides: args.expectedOverrides, source: 'authz-matrix-declare',
              });
              if (!resource) return null;
              const view = publicAuthzView(graph, { limit: 250 });
              return {
                row: view.rows.find((r) => r.resourceKey === resource.key) ?? null,
                summary: authzSummary(graph),
              };
            });
            if (!out) return { ok: false, code: 'cap', error: 'Authz matrix resource cap reached.' };
            return { ok: true, ...out, requestsMade: 0, note: 'Declared — stored observations reclassified in code, zero requests made.' };
          }
          if (args.action === 'close') {
            // No reason pre-check here: closeAuthzCellsIn owns precedence,
            // so a leak/suspected/stale cell refuses as "cannot be closed"
            // even when the offered reason is missing or too short.
            if (!args.actor) return { ok: false, code: 'validation', error: 'close must name one actor (unauth, A or B) — closing all actors at once is not allowed.' };
            const host = hostOf(args.url ?? '');
            const botwall = args.evidenceRefs?.length && host
              ? await validateBotwallEvidence(userId, chatId, host, args.evidenceRefs)
              : { valid: false, botwallEvidence: null, artefactIds: [] };
            const out = await withHuntGraph(userId, chatId, (graph) => {
              const closed = closeAuthzCellsIn(graph, {
                resourceKey: args.resourceKey ?? null, url: args.url ?? null,
                method: String(args.method ?? 'GET').toUpperCase(),
                actor: args.actor, reason: args.reason,
                evidenceRefs: botwall.artefactIds,
                closeEvidence: botwall.botwallEvidence,
              });
              return { ...closed, summary: authzSummary(graph) };
            });
            return { ok: true, ...out, botwallValidated: botwall.valid, note: `Closed ${out.closed} authz cell(s) with the recorded reason.` };
          }
          return { ok: false, code: 'validation', error: `Unknown authz_matrix action: ${args.action}` };
        } catch (err) {
          return { ok: false, code: err.code ?? 'validation', error: err.message ?? 'authz_matrix failed' };
        }
      },
      { action: true },
    ),

    tool(
      'business_logic',
      'Stateful business-logic tracker + executor (money/state workflows). action=list: workflows + abuse cases + verdicts (violated = CANDIDATE until verify_finding blind passes). action=declare: declare/extend a workflow from browsed reality — transitions [{id,name,method,url ({{var}} placeholders),actor,body,extract:{var:json.path},role:setup|step|final|coupon|refund|limit|cleanup,payment}], invariants [{kind,field,...}], observation {url,fields:{name:json.path}}, ownerActor, testMode/sandbox/testAmounts. Declared transitions are labelled claimed unless evidenceRefs hash-verify for the host. action=run: execute ONE abuse case (caseId) as actors unauth/A/B — bounded sequence, scope-exact every hop, governor, redacted evidence per step, invariants judged in code from before/after observations. State-changing steps need confirmOwnObject + declared own-test owner. PAYMENT GATES ARE HARD: never real instruments, never complete a real-money checkout, payment/refund steps only in declared sandbox/test mode under amount caps, stop on real-charge signal. action=close: close cases with basis (no-test-creds|payment-gate|no-sandbox|blocked|not-applicable|destructive-gate|scope) + concrete 40+ char reason; violated cases never close.',
      obj(
        {
          action: { type: 'string', enum: ['list', 'declare', 'run', 'close'], description: 'list | declare | run | close' },
          workflowId: str('Workflow id from list (declare-extend/run/close)'),
          caseId: str('Abuse case id from list (run)'),
          caseIds: { type: 'array', items: { type: 'string' }, description: 'Case ids to close (close)' },
          kind: str('Workflow kind checkout|cart|payment|coupon|transfer|limit|order|wallet|refund|generic (declare); for close, abuse-case kind selector e.g. skip-step'),
          host: str('Workflow host (declare)'),
          pattern: str('Workflow pattern host/path (declare, optional)'),
          name: str('Workflow name (declare, optional)'),
          transitions: { type: 'array', description: 'Declared transitions [{id,name,method,url,actor,body,extract,role,payment,destructive}] — urls may carry {{var}} placeholders filled from extract/variables; never credentials or real payment instruments', items: { type: 'object' } },
          invariants: { type: 'array', description: 'Declared invariants [{id,kind,field,fields,itemsField,max,expected,order}] — kinds: non-negative, balance-never-negative, max-value, coupon-once, quantity-limit, sum-items, sum-fields, discount-cap, state-machine, ownership, currency-fixed, unchanged-from-baseline, expiry-enforced', items: { type: 'object' } },
          observation: { type: 'object', description: 'Observation endpoint {url,method,actor,fields:{name:json.path}} read before/after each case to judge invariants in code' },
          ownerActor: { type: 'string', enum: ['A', 'B'], description: 'Own-test object owner (declare)' },
          testMode: { type: 'boolean', description: 'Declared sandbox/test mode for payment steps (declare)' },
          sandbox: { type: 'boolean', description: 'Declared sandbox environment (declare; implies testMode)' },
          testAmounts: { type: 'array', items: { type: 'number' }, description: 'Declared test amount allowlist for payment steps (declare)' },
          maxTestAmount: { type: 'number', description: 'Declared test amount cap, bounded by code caps (declare)' },
          evidenceRefs: { type: 'array', description: 'Captured evidenceRefs proving declared transitions (declare; hash-verified same-host = tool-proven, else claimed)', items: { type: ['object', 'string'] } },
          actors: {
            type: 'array',
            description: 'Actor contexts for run: [{label:unauth|A|B,headers,vaultRef}]',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', enum: ['unauth', 'A', 'B'] },
                headers: { type: 'object' },
                vaultRef: str('vault:<id> secret sent as Authorization for this actor'),
              },
              required: ['label'],
              additionalProperties: false,
            },
          },
          variables: { type: 'object', description: 'Run variables for {{var}} placeholders (own test object ids/codes only, never credentials or real instruments)' },
          confirmOwnObject: { type: 'boolean', description: 'run: confirm every state-changing step touches only your own test account/objects (required)' },
          destructiveDeclared: { type: 'boolean', description: 'run: explicit declaration for a destructive/irreversible transition on your own test object' },
          basis: { type: 'string', enum: [...CLOSE_BASES], description: 'Close basis (close)' },
          reason: str('Concrete 40+ char reason (close)'),
          limit: { type: 'integer', description: 'Max workflows for list (default 40)' },
        },
        ['action'],
      ),
      async (args) => {
        if (!chatId) return { ok: false, code: 'validation', error: 'business_logic needs a hunt chat.' };
        try {
          if (args.action === 'list') {
            const view = await withHuntGraph(userId, chatId, (graph) => {
              deriveLogicFromBrowseIn(graph);
              return publicLogicView(graph, { limit: Math.min(40, Math.max(1, Number(args.limit) || 40)) });
            });
            return {
              ok: true, ...view,
              note: 'Violated cases are candidates, not findings, until verify_finding blind passes. Declare transitions from browsed reality, run high-risk cases, or close with basis+reason. Payment gates are hard: sandbox/test mode + amount caps only, never real money.',
            };
          }
          if (args.action === 'declare') {
            // Scope-exact: every declared transition/observation URL must
            // be in this hunt's bound scope for its method.
            for (const t of args.transitions ?? []) {
              const probe = String(t.url ?? t.urlTemplate ?? '').replace(/\{\{\w+\}\}/g, '1');
              if (probe) await assertInScope(userId, probe, { chatId, method: String(t.method ?? 'GET').toUpperCase() });
            }
            if (args.observation?.url) {
              await assertInScope(userId, String(args.observation.url).replace(/\{\{\w+\}\}/g, '1'),
                { chatId, method: String(args.observation.method ?? 'GET').toUpperCase() });
            }
            if (args.host) await assertInScope(userId, `https://${args.host}/`, { chatId, method: 'GET' }).catch((err) => {
              // A path-scoped asset may refuse the bare host; transitions
              // above already scope-checked individually.
              if (!(args.transitions?.length)) throw err;
            });
            const refIds = [...new Set((Array.isArray(args.evidenceRefs) ? args.evidenceRefs : [])
              .map((r) => (typeof r === 'string' ? r : r?.id)).filter(Boolean))];
            const verifiedRefs = [];
            for (const id of refIds.slice(0, 8)) {
              const read = await readEvidence(userId, chatId, id).catch(() => null);
              if (!read?.ok || !read.hashOk) continue;
              const artHost = hostOf(read.evidence?.request?.url ?? '');
              const wantHost = args.host ?? hostOf(String(args.transitions?.[0]?.url ?? '').replace(/\{\{\w+\}\}/g, '1'));
              if (wantHost && artHost !== wantHost) continue;
              verifiedRefs.push(id);
            }
            const provenance = verifiedRefs.length ? 'tool' : 'claimed';
            const out = await withHuntGraph(userId, chatId, (graph) => {
              deriveLogicFromBrowseIn(graph);
              const declared = declareWorkflowIn(graph, args, { provenance, evidenceRefs: verifiedRefs });
              const view = publicLogicView(graph, { limit: 40 });
              return {
                workflow: view.workflows.find((w) => w.id === declared.workflow.id) ?? null,
                created: declared.created,
                addedCases: declared.addedCases,
                summary: view.summary,
              };
            });
            return {
              ok: true, ...out, provenance, requestsMade: 0,
              note: provenance === 'tool'
                ? 'Declared with tool-proven transitions (hash-verified evidence). Run the high-risk abuse cases next.'
                : 'Declared as CLAIMED transitions (no hash-verified evidenceRef for this host) — labelled claimed everywhere; run cases to judge invariants in code.',
            };
          }
          if (args.action === 'run') {
            if (!args.caseId) return { ok: false, code: 'validation', error: 'run needs caseId from business_logic list.' };
            const snapshot = await withHuntGraph(userId, chatId, (graph) => {
              deriveLogicFromBrowseIn(graph);
              const caseObj = graph.logic?.cases?.[args.caseId] ?? null;
              const workflow = caseObj ? graph.logic.workflows[caseObj.workflowId] : null;
              return workflow && caseObj
                ? { workflow: structuredClone(workflow), case: structuredClone(caseObj) }
                : null;
            });
            if (!snapshot) return { ok: false, code: 'validation', error: `Unknown business-logic case: ${args.caseId}` };
            const actors = {};
            for (const actor of args.actors ?? []) {
              const headers = { ...(actor.headers ?? {}) };
              if (actor.vaultRef) {
                const secret = await resolveVaultRef(userId, actor.vaultRef, snapshot.workflow.host);
                headers.Authorization = secret.startsWith('Basic ') || secret.startsWith('Bearer ') || secret.startsWith('Token ') ? secret : `Bearer ${secret}`;
              }
              actors[actor.label] = { headers };
            }
            const runtime = huntRuntimeFor(userId, chatId, ctx);
            const run = await runLogicCase(userId, chatId, {
              workflow: snapshot.workflow,
              case: snapshot.case,
              actors,
              variables: args.variables ?? {},
              confirmOwnObject: args.confirmOwnObject === true,
              destructiveDeclared: args.destructiveDeclared === true,
              assertScope: (target, method) => assertInScope(userId, target, { chatId, method }),
              transport: singleHopTransport,
              governor: runtime.governor,
            });
            const recorded = await withHuntGraph(userId, chatId, (graph) => {
              const c = recordLogicRunIn(graph, snapshot.workflow.id, snapshot.case.id, run);
              if (snapshot.workflow.paymentGateTripped && graph.logic?.workflows?.[snapshot.workflow.id]) {
                graph.logic.workflows[snapshot.workflow.id].paymentGateTripped = true;
              }
              const view = publicLogicView(graph, { limit: 40 });
              return {
                case: view.workflows.find((w) => w.id === snapshot.workflow.id)
                  ?.cases.find((x) => x.id === snapshot.case.id) ?? null,
                status: c?.status ?? null,
                summary: view.summary,
              };
            });
            return {
              ok: true,
              run: {
                verdict: run.verdict, kind: run.kind, requestsMade: run.requestsMade,
                reasons: run.reasons, invariantResults: run.invariantResults,
                demonstrations: run.demonstrations, blockedReason: run.blockedReason ?? null,
                steps: run.steps, evidenceRefs: run.evidenceRefs,
              },
              candidate: run.candidate,
              ...recorded,
              note: run.verdict === 'violated'
                ? 'Invariant violated in code — CANDIDATE only. Confirm via verify_finding with the candidate evidenceRefs + bound retest + blind pair; never call it a confirmed finding before blind passes.'
                : run.verdict === 'held'
                  ? 'Invariants held in code for this abuse case.'
                  : run.verdict === 'blocked'
                    ? `Blocked (${run.blockedReason ?? 'gate'}): ${run.reasons.join(' ')}`
                    : 'Inconclusive — not held. Fix observation/credentials and rerun, or close with a recorded basis after bounded attempts.',
            };
          }
          if (args.action === 'close') {
            const out = await withHuntGraph(userId, chatId, (graph) => closeLogicCasesIn(graph, {
              caseIds: args.caseIds ?? null,
              workflowId: args.workflowId ?? null,
              kind: args.kind && WORKFLOW_KINDS.includes(args.kind) ? null : (args.kind ?? null),
              basis: args.basis,
              reason: args.reason,
            }));
            return { ok: true, ...out, note: `Closed/blocked ${out.closed} business-logic case(s) with the recorded basis+reason${out.refusedViolated ? `; ${out.refusedViolated} violated case(s) refused close (blind gate owns them)` : ''}.` };
          }
          return { ok: false, code: 'validation', error: `Unknown business_logic action: ${args.action}` };
        } catch (err) {
          return { ok: false, code: err.code ?? 'validation', error: err.message ?? 'business_logic failed' };
        }
      },
      { action: true },
    ),

    tool(
      'record_browse_observation',
      'Browse-first phase (mandatory at non-stop hunt start): record what real read-only browsing found. action=record: one visited page (url, title, flowKinds, forms/links/apis seen, actor, blockedReason for login/captcha/bot walls) — pass the evidenceRef from the browser_open/http_fetch that visited it, or the record is claimed-only and does NOT satisfy the browse gate. action=inventory: close the flow inventory for a host (exhausted small site / no flows) with evidenceRefs + concrete reason. action=waive: waive browse for a host (api-only/no-web-ui/unreachable/botwall/login-wall/user-skip) — code validates the basis, prose alone waives nothing. action=list: browse-first status per host. Browsing is read-only: never submit/pay/delete/logout while browsing; attack tools stay gated until browse is accounted.',
      obj(
        {
          action: { type: 'string', enum: ['record', 'inventory', 'waive', 'list'], description: 'record | inventory | waive | list' },
          url: str('Visited page URL (record/inventory) — in-scope, GET navigation only'),
          hostKey: str('Browse host key from list (waive/inventory, optional alternative to url)'),
          title: str('Page title as seen (record, optional; redacted + truncated in storage)'),
          snippet: str('One-line what-this-page-does note (record, optional; no PII/secrets, bodies are never stored)'),
          actor: { type: 'string', enum: ['unauth', 'A', 'B'], description: 'Actor context browsed as (default unauth)' },
          status: { type: 'integer', description: 'HTTP status seen (record, optional)' },
          flowKinds: { type: 'array', items: { type: 'string', enum: FLOW_KINDS }, description: 'Flows present on this page: auth, search, cart, checkout, profile, upload, admin, form, api, …' },
          forms: { type: 'array', description: 'Forms seen: [{method, action, fields:[names only]}] — never field values', items: { type: 'object' } },
          links: { type: 'array', items: { type: 'string' }, description: 'In-scope navigation link URLs seen (patterns stored, query values stripped)' },
          apis: { type: 'array', items: { type: 'string' }, description: 'API endpoint URLs seen in network/page (patterns stored)' },
          blockedReason: { type: 'string', enum: BLOCKED_REASONS, description: 'Wall hit on this page: login-wall, captcha, botwall, unreachable, …' },
          blockedDetail: str('What blocked it, concretely (with blockedReason)'),
          evidenceRefs: { type: 'array', description: 'Captured evidenceRefs from browser_open/http_fetch for this page — REQUIRED for the record to count toward the gate', items: { type: ['object', 'string'] } },
          screenshotRef: str('Screenshot/evidence reference if the browser captured one (optional)'),
          exhausted: { type: 'boolean', description: 'inventory: the whole site was browsed and has fewer pages than the minimum' },
          noFlows: { type: 'boolean', description: 'inventory: no feature flows exist on this host' },
          basis: { type: 'string', enum: WAIVER_BASES, description: 'Waiver basis (waive)' },
          reason: str('Concrete 40+ char reason (waive/inventory)'),
        },
        ['action'],
      ),
      async (args) => {
        if (!chatId) return { ok: false, code: 'validation', error: 'record_browse_observation needs a hunt chat.' };
        try {
          if (args.action === 'list') {
            const graph = await loadGraph(userId, chatId).catch(() => null);
            return { ok: true, browseFirst: browseSummary(graph?.browseFirst ?? null) };
          }
          // Scope-exact (Cycle 13): the recorded URL must be in this
          // hunt's bound scope for a GET; a link/redirect out of scope
          // is refused here and never becomes browse surface.
          let asset = null;
          if (args.url) asset = await assertInScope(userId, args.url, { chatId, method: 'GET' });
          // Evidence provenance: a record counts as tool-derived only
          // with a hash-verified captured artefact for the same host.
          const refIds = [...new Set((Array.isArray(args.evidenceRefs) ? args.evidenceRefs : [])
            .map((r) => (typeof r === 'string' ? r : r?.id)).filter(Boolean))];
          const verifiedRefs = [];
          const pageHost = args.url ? hostOf(args.url) : null;
          for (const id of refIds.slice(0, 8)) {
            const read = await readEvidence(userId, chatId, id).catch(() => null);
            if (!read?.ok || !read.hashOk) continue;
            const artHost = hostOf(read.evidence?.request?.url ?? '');
            if (pageHost && artHost !== pageHost) continue;
            verifiedRefs.push(id);
          }
          const provenance = verifiedRefs.length ? 'tool' : 'claimed';
          if (args.action === 'waive') {
            const hostKey = args.hostKey ?? (() => {
              const canon = args.url ? canonicalBrowsePattern(args.url) : null;
              return canon ? canon.host : null;
            })();
            if (!hostKey) return { ok: false, code: 'validation', error: 'waive needs hostKey (from list) or the host url.' };
            const out = await withHuntGraph(userId, chatId, (graph) => {
              // Resolve hostKey by exact key, asset, or host match.
              const hosts = Object.values(graph.browseFirst?.hosts ?? {});
              const host = hosts.find((h) => h.key === hostKey || h.asset === hostKey
                || hostOf(String(h.asset).replace(/^\*\./, '')) === hostKey);
              if (!host) throw errors.validation(`Unknown browse host: ${hostKey}`);
              return waiveBrowseHostIn(graph, host.key, {
                basis: args.basis, reason: args.reason, by: 'worker',
                evidenceRefs: verifiedRefs,
              });
            });
            return {
              ok: true, ...out,
              browseFirst: browseSummary((await loadGraph(userId, chatId).catch(() => null))?.browseFirst ?? null),
              note: `Browse-first waived for ${out.host} (${args.basis}) with the recorded reason.`,
            };
          }
          if (!args.url) return { ok: false, code: 'validation', error: `${args.action} needs the visited page url.` };
          const out = await withHuntGraph(userId, chatId, (graph) => recordBrowseObservationIn(graph, {
            url: args.url, method: 'GET', actor: args.actor ?? 'unauth',
            status: args.status ?? null, title: args.title ?? null,
            snippet: args.snippet ?? null, flowKinds: args.flowKinds ?? [],
            forms: args.forms ?? [], links: args.links ?? [], apis: args.apis ?? [],
            blockedReason: args.blockedReason ?? null,
            blockedDetail: args.blockedDetail ?? null,
            evidenceRefs: verifiedRefs,
            screenshotRef: args.screenshotRef ?? null,
            ...(args.action === 'inventory' ? {
              inventory: {
                exhausted: args.exhausted === true,
                noFlows: args.noFlows === true,
                reason: args.reason ?? '',
              },
            } : {}),
          }, { provenance, tool: 'record_browse_observation' }));
          if (!out.recorded) {
            return { ok: false, code: 'browse_not_recorded', error: out.detail ?? out.reason ?? 'Browse observation not recorded.' };
          }
          const graph = await loadGraph(userId, chatId).catch(() => null);
          return {
            ok: true, recorded: true, provenance,
            host: out.host, pattern: out.page?.pattern ?? null,
            flows: out.flows.map((f) => f.kind),
            hostAccounted: out.accounted,
            browseFirst: browseSummary(graph?.browseFirst ?? null),
            ...(provenance === 'claimed' ? {
              note: 'Recorded as CLAIMED only — no hash-verified evidenceRef for this host, so it does not satisfy the browse-first gate. Browse with browser_open/http_fetch and pass its evidenceRef.',
            } : {}),
            ...(asset?.assetType === 'api' ? { assetType: 'api' } : {}),
          };
        } catch (err) {
          return { ok: false, code: err.code ?? 'validation', error: err.message ?? 'record_browse_observation failed' };
        }
      },
      { action: true },
    ),

    tool(
      'record_observation',
      'Record something you noticed that you could NOT reproduce (a missing header, a strange response, an old version string). It is stored as an unverified observation and labelled as such in the hunt report — never presented as a bug.',
      obj({ text: str('What you saw'), target: str('Target URL or host (optional)'), bugClass: str('Playbook class (optional)') }, ['text']),
      async (args) => {
        const { recordObservation } = await import('./verification.js');
        const record = await recordObservation(userId, chatId, args);
        const check = args.target ? await recordScopeCheck(userId, chatId, args.target) : { known: false };
        return {
          ok: true,
          record,
          ...(check.known && !check.inScope ? { scopeWarning: 'That target is outside the known scope — recorded as an observation only, never test it.' } : {}),
        };
      },
      { action: true },
    ),

    tool(
      'record_hypothesis',
      'Record a hypothesis for this hunt ("this endpoint takes an id → test IDOR") so it is not forgotten: it is stored on the target and in the hunt log, and read back every phase. Use it for every idea you plan to test, then update it after the test (confirmed / refuted). A hypothesis that stays open blocks the hunt from ending on "coverage complete" — so record the outcome, or drop the lead with drop_lead.',
      obj(
        {
          target: str('Target URL or host the hypothesis is about (optional — defaults to this hunt’s main target)'),
          phase: str('Phase number, e.g. "1" (optional — defaults to the current phase)'),
          hypothesis: str('One short hypothesis, e.g. "the reset token is predictable"'),
          status: { type: 'string', enum: ['open', 'confirmed', 'refuted', 'dropped'], description: 'Default open' },
          reason: str('Why it is confirmed / refuted / dropped — concrete 40+ chars required for confirmed/refuted/dropped'),
          evidenceRefs: { type: 'array', description: 'Captured evidenceRefs (required to confirm a hypothesis)', items: { type: ['object', 'string'] } },
        },
        ['hypothesis'],
      ),
      async ({ target, phase, hypothesis, status = 'open', reason = null, evidenceRefs = null }) => {
        if (status !== 'open' && String(reason ?? '').trim().length < 40) {
          return { ok: false, code: 'validation', error: 'Closing a hypothesis needs a concrete 40+ char reason saying what the test showed.' };
        }
        if (status === 'confirmed' && !(Array.isArray(evidenceRefs) && evidenceRefs.length)) {
          return { ok: false, code: 'validation', error: 'Confirming a hypothesis requires captured evidenceRefs — a claim is not proof.' };
        }
        const { recordHypothesis } = await import('./reasoningLoop.js');
        const scope = await resolveScope(userId, { chatId }).catch(() => ({ assets: [] }));
        const t = target ?? scope.assets?.[0]?.identifier ?? chatId ?? 'target';
        const p = phase ?? String(job?.payload?.checkpoint?.phase ?? 0);
        const rec = await recordHypothesis(userId, { target: t, phase: p, hypothesis, status, reason, chatId });
        // Graph sync: the hypothesis ledger (close only with a reason) is the
        // structured state the guard reads; board sync on drop (hunt-4 fix).
        const graphNode = await syncGraphHypothesis(userId, chatId, { target: t, hypothesis, status, reason, evidenceRefs });
        const boardDropped = status === 'dropped' ? await syncBoardDrop(userId, chatId, { hypothesis, reason }) : 0;
        const check = target ? await recordScopeCheck(userId, chatId, target) : { known: false };
        return {
          ok: true,
          hypothesis: rec,
          ...(graphNode ? { graphNode } : {}),
          ...(boardDropped ? { boardLeadsDropped: boardDropped } : {}),
          ...(check.known && !check.inScope ? { scopeWarning: 'That target is outside the known scope — never test it.' } : {}),
        };
      },
      { action: true },
    ),

    tool(
      'drop_lead',
      'Drop a lead or hypothesis you will not test further — with the reason, so you never re-test a dead end. Pass leadId to drop an extracted lead (from analyze_js / wayback_urls / discover_params — its id is in your leads list), or target + hypothesis to drop a hypothesis you recorded with record_hypothesis. The reason is required.',
      obj(
        {
          leadId: str('Lead id, e.g. "lead_…" (for an extracted lead)'),
          target: str('Target the hypothesis is about (for a recorded hypothesis)'),
          hypothesis: str('The exact hypothesis text (for a recorded hypothesis)'),
          reason: str('Why it is a dead end — concrete 40+ chars, e.g. "rate-limited with 429 on three spaced attempts and no other surface"'),
          phase: str('Phase number (optional — defaults to the current phase)'),
        },
        ['reason'],
      ),
      async ({ leadId, target, hypothesis, reason, phase }) => {
        if (String(reason ?? '').trim().length < 40) return { ok: false, code: 'validation', error: 'Dropping needs a concrete 40+ char reason saying what was tried and why it is a dead end.' };
        if (leadId) {
          const { dropLeadStore } = await import('./huntLeads.js');
          const dropped = await dropLeadStore(userId, chatId, leadId, reason);
          if (dropped) {
            const boardDropped = await syncBoardDrop(userId, chatId, { hypothesis: dropped.detail, reason });
            return { ok: true, dropped, ...(boardDropped ? { boardLeadsDropped: boardDropped } : {}) };
          }
          // Board lead ids drop from the board too (specialist leads).
          try {
            const { getLead, updateLead } = await import('./huntBoard.js');
            const boardLead = await getLead(userId, chatId, leadId);
            if (boardLead && ['open', 'assigned', 'escalated'].includes(boardLead.status)) {
              const updated = await updateLead(userId, { chatId, leadId, status: 'dropped', reason });
              const graphNode = await syncGraphHypothesis(userId, chatId, {
                target: boardLead.target, hypothesis: boardLead.hypothesis, status: 'dropped', reason, source: 'drop_lead',
              });
              return { ok: true, dropped: updated, ...(graphNode ? { graphNode } : {}) };
            }
          } catch { /* fall through to the honest not-found below */ }
          return { ok: false, error: 'No open lead with that id.' };
        }
        if (!hypothesis) return { ok: false, code: 'validation', error: 'Pass leadId, or target + hypothesis, to drop.' };
        const { dropLead } = await import('./reasoningLoop.js');
        const scope = await resolveScope(userId, { chatId }).catch(() => ({ assets: [] }));
        const t = target ?? scope.assets?.[0]?.identifier ?? chatId ?? 'target';
        const p = phase ?? String(job?.payload?.checkpoint?.phase ?? 0);
        const rec = await dropLead(userId, { target: t, phase: p, hypothesis, reason, chatId });
        const graphNode = await syncGraphHypothesis(userId, chatId, { target: t, hypothesis, status: 'dropped', reason, source: 'drop_lead' });
        const boardDropped = await syncBoardDrop(userId, chatId, { hypothesis, reason });
        return {
          ok: true,
          hypothesis: rec,
          ...(graphNode ? { graphNode } : {}),
          ...(boardDropped ? { boardLeadsDropped: boardDropped } : {}),
        };
      },
      { action: true },
    ),

    tool(
      'mark_asset_blocked',
      'Mark one in-scope asset as blocked behind a bot wall (DataDome / Cloudflare 403 on every probe, captcha on every fetch) so the hunt moves to the next asset instead of re-testing a dead one. Requires evidenceRefs: at least two distinct captured artefacts for the host showing bot-wall signals — code validates them, prose alone waives nothing. Never for an asset you have not tried, and never to skip an asset that is merely hard.',
      obj(
        {
          target: str('The blocked asset: host or URL, e.g. https://www.paypal.com or venmo.com'),
          reason: str('What blocked it, e.g. "DataDome 403 on every probe" or "Cloudflare captcha on every fetch"'),
          evidence: str('One line of what you saw: status codes / headers (optional)'),
          evidenceRefs: { type: 'array', description: 'REQUIRED: 2+ captured evidenceRefs (from http_fetch/browser_open) showing the bot wall on this host', items: { type: ['object', 'string'] } },
        },
        ['target', 'reason', 'evidenceRefs'],
      ),
      async ({ target, reason, evidence, evidenceRefs }) => {
        const { hostOf } = await import('./scope.js');
        const host = hostOf(target);
        if (!host) return { ok: false, code: 'bad_target', note: 'That does not look like a target host.' };
        if (String(reason ?? '').trim().length < 20) {
          return { ok: false, code: 'validation', error: 'mark_asset_blocked needs a concrete reason (20+ chars) naming what blocked every probe.' };
        }
        const botwall = await validateBotwallEvidence(userId, chatId, host, evidenceRefs);
        if (!botwall.valid) {
          return {
            ok: false, code: 'botwall_unvalidated',
            error: `Bot-wall claim for ${host} is not validated: need 2+ distinct captured artefacts for this host with bot-wall signals (403/429/503 + captcha/DataDome/Cloudflare markers); got ${botwall.artefactIds.length}. Probe the asset, capture evidence, then retry — prose alone waives nothing.`,
          };
        }
        return {
          ok: true, asset: host, blocked: true, botwallValidated: true,
          botwallEvidence: botwall.botwallEvidence,
          evidenceRefs: botwall.artefactIds,
          reason: String(reason ?? '').slice(0, 300),
          evidence: String(evidence ?? '').slice(0, 300),
          note: `Marked ${host} as blocked with code-validated bot-wall artefacts (${botwall.signals.join(', ')}). The guard will move the hunt to the next uncovered asset.`,
        };
      },
    ),

    // ---- self-directed recon-to-exploit chain (hunter-depth round) ----
    // The agent decides for itself which of these to use and in which order.
    // Every artefact they extract is saved as a lead for this hunt (same-host
    // only — a third-party endpoint is listed in the result, not stored, and
    // the scope guard would refuse testing it anyway).
    tool(
      'analyze_js',
      'Analyse the JavaScript of an in-scope page: fetches the page and its same-origin scripts, then extracts API endpoints, secret shapes (API keys, tokens), source-map references, hidden routes (/admin, /debug, …) and telling HTML/JS comments. Every same-host artefact is saved as a lead for this hunt — follow it up later (fetch the endpoint, verify a key read-only) or drop it with a reason. A leaked key is verified read-only and non-destructively, per the program rules, and reported — never misused, never used to read another user’s data.',
      obj({ url: str('In-scope page URL, e.g. "https://app.example.com/"'), maxScripts: { type: 'integer', description: 'Same-origin scripts to read (default 8, max 20)' } }, ['url']),
      async ({ url, maxScripts = 8 }) => {
        await scopeTarget(url, 'GET');
        const out = await recon.analyzeJs(url, { maxScripts: Math.min(20, Math.max(1, Number(maxScripts) || 8)), assertScope: hopScope('GET') });
        if (!out.ok) return out;
        const { addLead } = await import('./huntLeads.js');
        const pageHost = hostOf(url);
        let stored = 0;
        const store = async (lead) => {
          try {
            await addLead(userId, chatId, lead);
            stored += 1;
          } catch {
            /* a duplicate or malformed artefact never fails the analysis */
          }
        };
        for (const e of out.endpoints) {
          let full;
          try {
            full = new URL(e.value, url).toString();
          } catch {
            continue;
          }
          if (hostOf(full) !== pageHost) continue;
          await store({ kind: 'endpoint', target: full, detail: `endpoint in JS (${e.where})`, source: 'analyze_js' });
        }
        for (const s of out.secrets) {
          await store({ kind: 'api-key', target: url, detail: `possible ${s.pattern} in JS (${s.where})`, value: s.value, source: 'analyze_js' });
        }
        for (const c of out.comments) {
          await store({ kind: 'comment', target: url, detail: c.value, source: 'analyze_js' });
        }
        for (const r of out.routes) {
          let full;
          try {
            full = new URL(r.value, url).toString();
          } catch {
            continue;
          }
          if (hostOf(full) !== pageHost) continue;
          await store({ kind: 'endpoint', target: full, detail: `hidden route in JS (${r.where})`, source: 'analyze_js' });
        }
        for (const sm of out.sourceMaps) {
          let full;
          try {
            full = new URL(sm.value, url).toString();
          } catch {
            continue;
          }
          if (hostOf(full) !== pageHost) continue;
          await store({ kind: 'url', target: full, detail: 'source map — fetch it for the original source', source: 'analyze_js' });
        }
        return { ...out, leadsStored: stored };
      },
      { action: true },
    ),

    tool(
      'github_recon',
      'Public GitHub recon for the target organisation: lists its PUBLIC repositories (no login, no token) and skims their READMEs for endpoints and secret shapes. Public data only — never use a token, never touch a private repo. Pass the org name (the company behind the target) and a keyword to narrow the search. Code search needs a GitHub login, so it is not used.',
      obj(
        {
          target: str('In-scope target the org belongs to, e.g. "https://example.com"'),
          org: str('GitHub organisation/user name, e.g. "example"'),
          keyword: str('Keyword to search public repos for (optional)'),
        },
        ['target', 'org'],
      ),
      async ({ target, org, keyword }) => {
        await scopeTarget(target, 'GET', { hostOnly: !String(target).includes('://') });
        const out = await recon.githubRecon(target, { org, keyword });
        if (!out.ok) return out;
        const { addLead } = await import('./huntLeads.js');
        const pageHost = hostOf(target);
        let stored = 0;
        for (const h of out.readmeHints ?? []) {
          for (const e of h.endpoints ?? []) {
            let full;
            try {
              full = new URL(e.value, `https://${pageHost}/`).toString();
            } catch {
              continue;
            }
            if (hostOf(full) !== pageHost || !/^https?:\/\//.test(e.value)) continue;
            try {
              await addLead(userId, chatId, { kind: 'endpoint', target: full, detail: `endpoint in ${h.repo} README`, source: 'github_recon', priority: 3 });
              stored += 1;
            } catch {
              /* duplicates never fail the recon */
            }
          }
          for (const s of h.secrets ?? []) {
            try {
              await addLead(userId, chatId, { kind: 'api-key', target: `https://github.com/${h.repo}`, detail: `possible ${s.pattern} in ${h.repo} README`, value: s.value, source: 'github_recon', priority: 3 });
              stored += 1;
            } catch {
              /* duplicates never fail the recon */
            }
          }
        }
        return { ...out, leadsStored: stored };
      },
      { action: true },
    ),

    tool(
      'wayback_urls',
      'Archived URLs for an in-scope host from the Wayback Machine’s public index: old pages, endpoints and files that may still be live. Each one is saved as a lead — fetch it to see if it still answers. Public index only; only URLs on the target host are ever returned.',
      obj({ target: str('In-scope host or URL, e.g. "https://example.com"'), limit: { type: 'integer', description: 'Max archived URLs (default 50, max 200)' } }, ['target']),
      async ({ target, limit = 50 }) => {
        await scopeTarget(target, 'GET', { hostOnly: !String(target).includes('://') });
        const rawOut = await recon.waybackUrls(target, { limit });
        // Archived URLs are leads only when the exact URL is in scope.
        const scopedUrls = [];
        for (const u of rawOut.urls ?? []) if (await isInScope(userId, u.url, { chatId, method: 'GET' })) scopedUrls.push(u);
        const out = { ...rawOut, urls: scopedUrls, count: scopedUrls.length };
        if (!out.ok) return out;
        const { addLead } = await import('./huntLeads.js');
        let stored = 0;
        for (const u of out.urls) {
          try {
            await addLead(userId, chatId, { kind: 'url', target: u.url, detail: `archived URL, first seen ${u.firstSeen} (status ${u.status})`, source: 'wayback_urls', priority: 3 });
            stored += 1;
          } catch {
            /* duplicates never fail the recon */
          }
        }
        return { ...out, leadsStored: stored };
      },
      { action: true },
    ),

    tool(
      'discover_params',
      'Discover parameters an in-scope page actually reads: parses its forms, links and scripts for parameter names, then probes each one with a harmless marker value (read-only GETs) and reports which ones changed the response. A parameter that changed the response is saved as a lead — test it next: what happens if you change its value? Only the target host is ever probed.',
      obj({ target: str('In-scope URL, e.g. "https://example.com/search"'), probe: { type: 'boolean', description: 'Probe each parameter with a marker value (default true)' } }, ['target']),
      async ({ target, probe = true }) => {
        await scopeTarget(target, 'GET');
        const out = await recon.discoverParams(target, { probe, assertScope: hopScope('GET') });
        if (!out.ok) return out;
        const { addLead } = await import('./huntLeads.js');
        let stored = 0;
        for (const p of out.params ?? []) {
          if (!p.changed) continue;
          try {
            await addLead(userId, chatId, { kind: 'param', target: out.target, detail: p.name, source: 'discover_params', ...(p.reflectsMarker ? { value: 'B0SSMARKER reflected in the response' } : {}) });
            stored += 1;
          } catch {
            /* duplicates never fail the recon */
          }
        }
        return { ...out, leadsStored: stored };
      },
      { action: true },
    ),

    tool(
      'discover_api',
      'Discover the API surface of an in-scope origin in code: probes a short fixed list of same-origin OpenAPI/Swagger spec locations and GraphQL introspection (read-only), or — when the URL is a .js bundle — follows its sourceMappingURL (scope-checked) and extracts endpoint templates from the source map. Endpoint strings are normalised to route templates (/api/users/{id}) so the same route is one lead, with object-id slots named for A/B testing. Every request and redirect hop is scope-checked and noise-governed; spec-declared servers are reported, never followed. Discovered operations are leads, not findings.',
      obj({
        url: str('In-scope origin/page URL, or a same-scope .js bundle URL for source-map discovery'),
        maxRequests: { type: 'integer', description: 'Request budget (default 12, max 20)' },
      }, ['url']),
      async ({ url, maxRequests }) => {
        await scopeTarget(url, 'GET');
        const runtime = huntRuntimeFor(userId, chatId, ctx);
        const out = await discoverApiSurface(url, {
          assertScope: hopScope('GET'),
          transport: (target, opts) => rawHttpTransport(target, { ...opts, maxBytes: 1024 * 1024, timeoutMs: 15000 }),
          governor: runtime.governor,
          maxRequests,
        });
        const { addLead } = await import('./huntLeads.js');
        let stored = 0;
        for (const t of out.templates ?? []) {
          let full;
          try { full = new URL(t.template, out.origin).toString(); } catch { continue; }
          if (hostOf(full) !== hostOf(url)) continue;
          try {
            await addLead(userId, chatId, { kind: 'endpoint', target: full, detail: `API template via ${t.via}${t.slots?.length ? ` (slots: ${t.slots.map((x) => x.name).join(', ')})` : ''}`, source: 'discover_api' });
            stored += 1;
          } catch { /* duplicates never fail discovery */ }
        }
        return { ...out, leadsStored: stored };
      },
      { action: true },
    ),

    // ---- memory / look-back ----
    tool(
      'memory_search',
      'Search long-term memory for facts about the user, past decisions and project state. Call this before acting when the task touches anything the user may have decided before.',
      obj({ query: str('What to look up') }, ['query']),
      async ({ query }) => ({ ok: true, memories: (await searchMemories(userId, query, 8)).map((m) => m.content) }),
    ),

    tool(
      'remember',
      'Save one durable fact about the user right away (e.g. the name they want to be called, a preference, a decision). Use it when the user tells you something to remember. One short sentence; never secrets.',
      obj({ fact: str('One short factual sentence, e.g. "User wants to be called Infinity."'), calledName: str('If the fact is the name they want to be called: just that name (optional)') }, ['fact']),
      async ({ fact, calledName }) => {
        const { rememberFact, rememberPreferredName } = await import('./memory.js');
        if (/(password|api key|token|secret|cookie)/i.test(String(fact))) return { ok: false, error: 'Secrets are never stored in memory' };
        if (calledName) return { ok: true, saved: await rememberPreferredName(userId, calledName, chatId) };
        const saved = await rememberFact(userId, fact, chatId);
        return saved ? { ok: true, saved: saved.content } : { ok: false, error: 'Nothing to save' };
      },
    ),

    tool(
      'record_lesson',
      'Record what a technique did on this kind of target, so later hunts learn from it: worked (a finding came out of it), failed (a dead end — do not repeat it here), or partial. Verified findings record their own lesson automatically; use this for the rest.',
      obj(
        {
          technique: str('What you tried, e.g. "xss: reflected payload in the search box"'),
          outcome: { type: 'string', enum: ['worked', 'failed', 'partial'] },
          targetType: { type: 'string', enum: ['web-app', 'api'], description: 'Default web-app' },
          target: str('Target it ran against (optional)'),
          detail: str('One line on what happened (optional)'),
        },
        ['technique', 'outcome'],
      ),
      async ({ technique, outcome, targetType = 'web-app', target, detail }) => {
        const { recordHuntLesson } = await import('./memory.js');
        return { ok: true, lesson: await recordHuntLesson(userId, { technique, outcome, targetType, target, detail, chatId }) };
      },
      { action: true },
    ),

    tool(
      'hunt_lessons',
      'What past hunts learned about a kind of target: techniques that worked, and dead ends not to repeat. Read it before starting on a new target of the same type.',
      obj({ targetType: { type: 'string', enum: ['web-app', 'api'], description: 'Default web-app' } }),
      async ({ targetType = 'web-app' }) => {
        const { lessonsForTarget } = await import('./memory.js');
        return { ok: true, targetType, lessons: await lessonsForTarget(userId, targetType, 10) };
      },
    ),

    tool(
      'read_past_messages',
      'Search past hunts for messages matching keywords, optionally within one hunt or a time range.',
      obj({ query: str('Keywords'), chatId: str('Limit to one hunt (optional)'), since: str('ISO date, optional'), until: str('ISO date, optional') }),
      async (args) => ({ ok: true, hits: await searchMessages(userId, { ...args, limit: 20 }) }),
    ),

    tool(
      'list_past_jobs',
      'List past and running jobs (hunts, sub-agents, scheduled checks) to see what already ran and what is still going.',
      obj({ chatId: str('Limit to one hunt (optional)'), status: str('queued|running|done|failed (optional)') }),
      async (args) => ({ ok: true, jobs: (await listJobs(userId, args)).items }),
    ),

    tool(
      'hunt_steps',
      'List the steps already taken in a hunt (this one by default, or a past one by chatId): what ran, in order, and whether each finished, failed or was stopped. Use it to pick up where a hunt left off instead of redoing work.',
      obj({ chatId: str('A past hunt id (optional; defaults to this hunt)'), last: { type: 'number', description: 'How many of the newest steps to return (default 40, max 200)' } }),
      async ({ chatId: other, last }) => {
        const target = other ? String(other) : chatId;
        if (!target) return { ok: false, error: 'No hunt to look at' };
        if (other) {
          const { getChatRecord } = await import('./chats.js');
          await getChatRecord(userId, target); // someone else's id → not found
        }
        const { huntSteps } = await import('./huntSteps.js');
        const n = Math.min(200, Math.max(1, Number(last) || 40));
        const { items, running } = await huntSteps(userId, target);
        return { ok: true, running, steps: items.slice(-n).map((s) => ({ turn: s.turn, text: s.text, status: s.status, at: s.startedAt })) };
      },
    ),

    tool(
      'list_hunts',
      'List the user\'s hunts (chats), newest first: id, title, a short preview and when it was last active. Use it to find a past hunt, then read_hunt or hunt_steps on it.',
      obj({ query: str('Only hunts whose title or preview contains this (optional)'), limit: { type: 'number', description: 'How many (default 20, max 50)' } }),
      async ({ query, limit }) => {
        const { listChats } = await import('./chats.js');
        const n = Math.min(50, Math.max(1, Number(limit) || 20));
        // Filtered locally over the whole index (one small JSON file per user).
        let items = (await listChats(userId, { limit: '100' })).items;
        if (query) {
          const q = String(query).toLowerCase();
          items = items.filter((c) => `${c.title} ${c.preview}`.toLowerCase().includes(q));
        }
        return { ok: true, hunts: items.slice(0, n).map((c) => ({ id: c.id, title: c.title || '(untitled)', preview: c.preview, updatedAt: c.updatedAt, current: c.id === chatId })) };
      },
    ),

    tool(
      'read_hunt',
      'Read the messages of one of the user\'s hunts (the newest ones by default), e.g. to recall what was asked and answered there. Long messages are shortened.',
      obj({ chatId: str('Hunt id from list_hunts'), last: { type: 'number', description: 'How many of the newest messages (default 30, max 100)' } }, ['chatId']),
      async ({ chatId: target, last }) => {
        const { getChatRecord } = await import('./chats.js');
        const chat = await getChatRecord(userId, String(target)); // another user's id → not found
        const n = Math.min(100, Math.max(1, Number(last) || 30));
        const msgs = (await allMessages(userId, chat.id)).slice(-n);
        return {
          ok: true,
          hunt: { id: chat.id, title: chat.title || '(untitled)', updatedAt: chat.updatedAt },
          messages: msgs.map((m) => ({ role: m.role, at: m.createdAt, content: String(m.content ?? '').slice(0, 2000), ...(m.attachments?.length && { attachments: m.attachments.map((a) => a.name) }) })),
        };
      },
    ),

    tool(
      'task_list',
      'List the user\'s tracked tasks (open / in progress / done / blocked) so work is never repeated or contradicted.',
      obj({ status: str('Filter by status (optional)') }),
      async (args) => ({ ok: true, tasks: await listTasks(userId, args) }),
    ),

    tool(
      'task_update',
      'Create or update a tracked task.',
      obj({ title: str('Task title (for creating)'), taskId: str('Existing task id (for updating)'), status: { type: 'string', enum: ['open', 'in_progress', 'done', 'blocked'] } }),
      async ({ title, taskId, status }) => {
        if (taskId) return { ok: true, task: await updateTask(userId, taskId, { status, title }) };
        if (!title) throw errors.validation('title is required to create a task', { field: 'title' });
        return { ok: true, task: await createTask(userId, { title, chatId }) };
      },
    ),

    // ---- workspace / files ----
    tool(
      'file_read',
      'Read a file from the agent workspace (notes, recon output, previous reports).',
      obj({ path: str('Workspace-relative path, e.g. "notes/scope.md"') }, ['path']),
      async ({ path: p }) => readFile(userId, p),
    ),

    tool(
      'file_write',
      'Write a file into the agent workspace. Files are saved to the user\'s Library automatically, grouped by this hunt: use reports/, logs/, screenshots/, exports/, evidence/ or notes/ folders. Paths under tmp/ or scratch/ stay private scratch. Files you write are also attached to your reply in the chat as file chips the user can open.',
      obj({ path: str('Workspace-relative path'), content: str('File contents') }, ['path', 'content']),
      async ({ path: p, content }) => {
        // Cycle 22: workspace/avatar/ holds the user's chosen B0SS
        // avatar artefacts (hash-bound in avatar state). The agent
        // never writes there — avatar changes go through the user's
        // own "Change avatar to …" flow, not a tool call.
        if (/^\.?\/?avatar(\/|$)/.test(String(p).replace(/\\/g, '/'))) {
          throw errors.validation('avatar/ is reserved for the user\'s B0SS avatar; it changes only through the avatar flow', { field: 'path' });
        }
        const res = await writeFile(userId, p, content);
        if (!shouldAutoSave(p)) return res;
        const file = await shareWorkspaceFile(userId, p, { chatId }).catch(() => null);
        return { ...(typeof res === 'object' && res ? res : { ok: true }), ...(file && { libraryFileId: file.id }) };
      },
    ),

    tool(
      'list_dir',
      'List one folder of your workspace (everything you downloaded, wrote or were given, incl. the user\'s uploads under files/). Shows sizes and dates; the user sees the same tree in Library -> All files.',
      obj({ path: str('Workspace-relative folder, default the root'), cursor: str('From nextCursor, for the next page (optional)') }),
      async ({ path: p = '', cursor }) => {
        const res = await listWorkspace(userId, { path: p === '.' ? '' : p, cursor, limit: 100 });
        return { ok: true, path: res.path || '.', entries: res.items.map((e) => ({ name: e.name, ...(e.label && { libraryName: e.label }), type: e.type, size: e.size, updatedAt: e.updatedAt })), total: res.total, nextCursor: res.nextCursor };
      },
    ),

    tool(
      'list_library',
      'List the user\'s Library: files you shared or wrote to reports/, logs/, screenshots/… and files the user uploaded. Filter by category or name. Returns ids, names, sizes, the hunt each came from and its workspace path (open with file_read).',
      obj({ query: str('Name contains (optional)'), category: { type: 'string', enum: ['report', 'log', 'screenshot', 'image', 'export', 'evidence', 'note', 'script', 'file'] }, chatId: str('Only files from this hunt (optional)') }),
      async ({ query, category, chatId: fromHunt }) => {
        const { listFiles } = await import('./files.js');
        const all = await userData(userId).files.all();
        const page = await listFiles(userId, { q: query, category, chatId: fromHunt, limit: '50' });
        const pathOf = new Map(all.map((f) => [f.id, f.workspacePath]));
        return { ok: true, files: page.items.map((f) => ({ id: f.id, name: f.name, category: f.category, source: f.source, size: f.size, chatId: f.chatId, updatedAt: f.updatedAt, path: pathOf.get(f.id) ?? null })), more: Boolean(page.nextCursor) };
      },
    ),

    tool(
      'share_file',
      'Share a workspace file with the user: it is attached to your reply in the chat as a file chip they can open, and appears in their Library with a download link. Use it for a file you did not just write (e.g. something from an earlier hunt or under tmp/).',
      obj({ path: str('Workspace-relative path'), name: str('Display name (optional)') }, ['path']),
      async ({ path: p, name }) => ({ ok: true, file: await shareWorkspaceFile(userId, p, { name, chatId }) }),
    ),

    tool(
      'write_report',
      'Write a vulnerability report as Markdown into workspace/reports/ and share it to the Library. Reports are drafts until the user approves submitting them.',
      obj({ title: str('Report title'), markdown: str('Full report in Markdown') }, ['title', 'markdown']),
      async ({ title, markdown }) => {
        // Cycle 12: the supervisor appendix is code-written from recorded
        // state. A model-supplied appendix section is stripped first so
        // it can never spoof intent/verdict/spend/predicate numbers.
        let body = String(markdown ?? '')
          .replace(/\n## Supervisor appendix[\s\S]*$/, '')
          .replace(/\n## Report media appendix \(code-generated\)[\s\S]*$/, '');
        // Code-written verification banner + secret/PII redaction: model
        // markdown can never spoof the verification classes or carry
        // credentials/PII into the shared report.
        try {
          const { listFindings, countFindings, redactReportText } = await import('./verification.js');
          const records = chatId ? await listFindings(userId, chatId).catch(() => []) : [];
          const counts = countFindings(records).verificationClasses;
          const banner = `> B0SS verification (code-derived): evidence-verified ${counts.evidenceVerified} · evidence-candidate ${counts.evidenceCandidate} · legacy-verified ${counts.legacyVerified} · suspected/unverified ${counts.suspected}. Only evidence-verified (blind treatment/control pair passed) is a confirmed bug; the draft below is model-written and is not proof.`;
          body = `${banner}\n\n${redactReportText(body.trim())}\n`;
        } catch { /* banner is additive; the report still writes */ }
        try {
          const { loadGraph } = await import('./huntGraph.js');
          const { reportAppendix } = await import('./huntObservability.js');
          const { spendByRoleForChat } = await import('./metering.js');
          const graph = chatId ? await loadGraph(userId, chatId).catch(() => null) : null;
          if (graph?.plan) {
            const spendByRole = await spendByRoleForChat(userId, chatId).catch(() => null);
            body = `${body.trim()}\n\n${reportAppendix({ plan: graph.plan, browseFirst: graph.browseFirst ?? null, spendByRole, outcome: graph.plan.supervisor?.outcome ?? null })}\n`;
          }
        } catch { /* appendix is additive; the report still writes */ }
        try {
          // Cycle 20 elite media appendix: code-generated from manifests
          // (hash-verified), never model prose.
          const { listFindings, mediaAppendixMarkdown } = await import('./verification.js');
          const { listHuntMedia } = await import('./huntMedia.js');
          const records = chatId ? await listFindings(userId, chatId).catch(() => []) : [];
          const manifests = chatId
            ? await listHuntMedia(userId, chatId, { verifyHashes: true }).catch(() => []) : [];
          body = `${body.trim()}\n\n${mediaAppendixMarkdown(records, manifests)}\n`;
        } catch { /* appendix is additive; the report still writes */ }
        const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'report';
        const rel = `reports/${slug}.md`;
        await writeFile(userId, rel, body);
        const pdfRel = `reports/${slug}.pdf`;
        await writeFile(userId, pdfRel, markdownToPdf(body, title));
        const file = await shareWorkspaceFile(userId, pdfRel, { name: `${title}.pdf`, mimeType: 'application/pdf', chatId });
        const md = await shareWorkspaceFile(userId, rel, { name: `${title}.md`, mimeType: 'text/markdown', chatId }).catch(() => null);
        // Cycle 21: register the canonical English report so language
        // state/stale marking track regenerations (best-effort).
        await import('./reportLanguage.js')
          .then(({ registerReportArtefact }) => registerReportArtefact(userId, rel, { chatId, name: `${title}.md` }))
          .catch(() => null);
        return { ok: true, markdownPath: rel, pdfPath: pdfRel, file, ...(md && { markdownFile: md }) };
      },
    ),

    // ---- Armory reads ----
    tool(
      'list_programs',
      'List the user\'s linked bug bounty programs (from Armory) with their scope summaries.',
      obj({ platform: str('hackerone|bugcrowd (optional)') }),
      async (args) => (await missingPlatform(args.platform)) ?? { ok: true, programs: (await listPrograms(userId, args)).items },
    ),

    tool(
      'get_program_scope',
      'Full scope (in-scope and out-of-scope assets, rules, max severity) for one linked Armory program. Read this before testing anything. Pass bind:true when the user asked to hunt THIS program — it binds the hunt to this one program only (one scope source per hunt; other programs and owned assets are then out of scope for this hunt).',
      obj({ programId: str('Program id from list_programs'), bind: { type: 'boolean', description: 'true = bind this hunt to this program only' } }, ['programId']),
      async ({ programId, bind = false }) => {
        const program = await getProgram(userId, programId);
        if (bind && chatId) {
          await bindHuntScope(userId, chatId, { kind: 'armory', programId: String(programId) });
          return { ok: true, program, bound: true, note: `This hunt is now bound to ${program.name} only.` };
        }
        return { ok: true, program };
      },
    ),

    // ---- public programs: hunting without a connector ----
    tool(
      'verify_program',
      'Check a bug bounty / VDP program from its public link (HackerOne, Bugcrowd, YesWeHack, Intigriti or a company security page) WITHOUT any connector: is it real, public, open for testing? If yes, its in-scope and out-of-scope assets and rules become this hunt\'s scope. Not verified = do not hunt.',
      obj({ url: str('The program link the user gave'), startNow: { type: 'boolean', description: 'true when the user already asked to start hunting; false to offer Start hunt / Not now buttons' } }, ['url']),
      async ({ url, startNow = false }) => {
        const { verifyProgram, saveHuntScope, summary } = await import('./publicPrograms.js');
        const out = await verifyProgram(url);
        if (!out.ok) return { ok: false, verified: false, code: out.code, reason: out.reason, ...(out.program && { program: out.program }), note: 'Not verified: do not test anything for this program. Tell the user why in one or two lines.' + (out.code === 'private' ? ' A private program needs their platform account: offer request_platform_connect.' : '') };
        await saveHuntScope(userId, chatId, out.program);
        if (!startNow) ctx.choices = [{ id: 'start_hunt', label: 'Start hunt', reply: 'Start the hunt' }, { id: 'not_now', label: 'Not now', reply: 'Not now' }];
        return {
          ok: true,
          verified: true,
          program: summary(out.program),
          note: startNow
            ? 'Verified and saved as this hunt\'s scope. Start hunting now, strictly inside inScope and never touching outOfScope; follow the rules.'
            : 'Verified and saved as this hunt\'s scope. Reply with the name, link and a short scope summary; Start hunt / Not now buttons are added under your reply. Do not start testing until the user says start.',
        };
      },
    ),

    tool(
      'platform_login',
      'Sign in to Bugcrowd with the username + password the user saved in Armory (optional; the API token is the default). ONLY when the user explicitly asked you to log in with it in their latest message. If the site asks for a 2FA code, ask the user for it at that moment with request_vault_secret. Never show or repeat the login.',
      obj({ platform: str('bugcrowd') }, ['platform']),
      async ({ platform: p }) => {
        const { PlatformLogin } = await import('../db/models/secrets.js');
        const { loginBrowserAvailable } = await import('./armory.js');
        const asked = /(log ?in|login|sign ?in|password|username|लॉग ?इन)/i.test(String(ctx.lastUserText ?? ''));
        if (!asked) return { ok: false, code: 'not_requested', note: 'Use the saved login only when the user explicitly asks for it. Use the API token (or a public program link) instead.' };
        if (!(await PlatformLogin.exists({ userId, platform: String(p) }))) return { ok: false, code: 'no_login_saved', note: 'No username + password is saved. They can add one in Armory → Bugcrowd (optional), or use the API token.' };
        if (!loginBrowserAvailable()) return { ok: false, code: 'coming_soon', note: 'Signing in with a saved username + password needs a headless browser on the server, which is coming soon. Tell the user plainly; the API token works now.' };
        return { ok: false, code: 'coming_soon' };
      },
    ),

    tool(
      'armory_status',
      'Which bug bounty platforms the user has linked in Armory: status, account handle, when it was connected/synced, last error and program/report counts. Never returns tokens.',
      obj({}),
      async () => {
        const { listPlatforms } = await import('./armory.js');
        const { items } = await listPlatforms(userId);
        return {
          ok: true,
          platforms: items.map((p) => ({ id: p.id, name: p.name, status: p.status, availability: p.availability, account: p.account?.handle ?? null, connectedAt: p.connectedAt, lastSyncedAt: p.lastSyncedAt, lastError: p.lastError, counts: p.counts ?? null })),
        };
      },
    ),

    // ---- platform autopilot (HackerOne / Bugcrowd) ----
    tool(
      'find_programs',
      'Find programs from the user\'s linked HackerOne/Bugcrowd accounts that match a request, e.g. "fintech APIs with bounties" or "programs like Shopify". Ranks by name, policy and in-scope assets. Sync the platform in Armory first if nothing is found.',
      obj({ query: str('What to look for'), platform: str('hackerone|bugcrowd (optional)'), assetType: str('e.g. URL, WILDCARD, API, ANDROID (optional)'), bountyOnly: { type: 'boolean', description: 'Only programs that pay bounties' } }, ['query']),
      async (args) => {
        const missing = await missingPlatform(args.platform);
        if (missing) return missing;
        const programs = await platform.findPrograms(userId, args);
        return { ok: true, programs, ...(programs.length === 0 && { note: 'No matching programs. The user may need to link or sync HackerOne/Bugcrowd in Armory.' }) };
      },
    ),

    tool(
      'draft_platform_report',
      'Save a vulnerability report draft for a program (does NOT send it). Write it like a top hunter: clear title, severity, steps to reproduce, PoC description, impact. The asset must be in the program\'s scope. Pass findingId from verify_finding so the approval card shows the finding\'s verification class (blind-passed or a not-blind-verified warning).',
      obj(
        {
          programId: str('Program id from find_programs / list_programs'),
          title: str('Report title'),
          severity: str('none|low|medium|high|critical'),
          cvssVector: str('CVSS 3.1 vector, e.g. CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:N (optional)'),
          asset: str('The in-scope asset affected, e.g. api.example.com'),
          body: str('Markdown: summary, steps to reproduce, proof of concept (requests/responses), remediation'),
          impact: str('What an attacker can achieve'),
          weaknessId: str('Platform weakness id / Bugcrowd VRT id (optional)'),
          findingId: str('Finding id from verify_finding (record.id) this report is about (optional but preferred)'),
        },
        ['programId', 'title', 'severity', 'body', 'impact'],
      ),
      async (args) => ({ ok: true, submission: await platform.draftReport(userId, chatId, args) }),
    ),

    tool(
      'submit_platform_report',
      'Ask the user to approve sending a drafted report. On Approve, B0SS files it on HackerOne, or creates a draft on Bugcrowd (Bugcrowd\'s API only allows drafts; the user presses Submit there). The hunt pauses until they decide.',
      obj({ submissionId: str('Id from draft_platform_report') }, ['submissionId']),
      async ({ submissionId }) => {
        const draft = await platform.findSubmission(userId, submissionId);
        if (draft && !(await isPlatformConnected(userId, draft.platform))) return notConnectedResult(draft.platform);
        const { approval } = await platform.requestSubmission(userId, submissionId, { chatId, jobId: job?._id });
        return { ok: true, waiting: true, approvalId: approval.id, note: 'Approval card shown. The report is sent only if the user approves.' };
      },
    ),

    tool(
      'report_status',
      'Status of the user\'s platform reports: state on the platform, latest triage messages, reply drafts. Pass a reference (title words, report id) for one report, or nothing for a list. Fetches fresh activity from the platform.',
      obj({ ref: str('Title words, B0SS id or platform report id (optional)') }),
      async ({ ref }) => {
        if (!ref) return { ok: true, reports: await platform.listSubmissions(userId, { limit: 15 }) };
        const sub = await platform.findSubmission(userId, ref);
        if (!sub) return { ok: false, note: 'No report matches that. Call report_status without ref to list them.' };
        try {
          const { submission, newActivities } = await platform.refreshSubmission(userId, sub, { notifyUser: false });
          return { ok: true, report: submission, newActivities: newActivities.length };
        } catch (err) {
          return { ok: true, report: platform.toSubmission(sub), note: `Could not refresh from the platform: ${err.message}` };
        }
      },
    ),

    tool(
      'draft_triage_reply',
      'Save a reply to a triager\'s message on one of the user\'s reports. Neither HackerOne\'s nor Bugcrowd\'s hacker API can post comments, so the user sends it on the platform; tell them that and give the link.',
      obj({ submissionId: str('B0SS report id'), text: str('The reply, professional and specific'), inReplyTo: str('Platform activity id it answers (optional)') }, ['submissionId', 'text']),
      async (args) => ({ ok: true, ...(await platform.saveReplyDraft(userId, args.submissionId, args)) }),
    ),

    // ---- ask the user ----
    tool(
      'request_platform_connect',
      'Put a secure "Connect <platform>" card on screen when a task needs a bug bounty platform the user has not linked (a tool answered platform_not_connected, or the user asks to connect one / asks where to put their platform API token). The card opens the Armory token dialog right in the chat; the token goes straight to the server, never through you. The hunt pauses and resumes by itself once the token is verified. Guests are first asked to continue with Google.',
      obj({ platform: str(`One of: ${availablePlatformIds().join(', ')}`), reason: str('One short line the user sees, e.g. "To list your Bugcrowd programs"') }, ['platform']),
      async ({ platform: platformId, reason }) => requestPlatformConnect(userId, { platform: String(platformId).toLowerCase(), reason, chatId, jobId: job?._id }),
    ),

    tool(
      'request_approval',
      'Ask the user to approve or deny a consequential action (e.g. submitting a report). The hunt pauses until they decide; you get the answer as the tool result on resume.',
      obj({ title: str('Short question, e.g. "Submit the report to HackerOne?"'), description: str('What exactly would happen'), action: str('Machine-readable action name, e.g. "armory.submit_report"') }, ['title', 'description', 'action']),
      async ({ title, description, action }) => {
        const approval = await createApproval(userId, { chatId, jobId: job?._id, title, description, action });
        return { ok: true, waiting: true, approvalId: approval.id, note: 'Paused for the user. The hunt resumes when they approve or deny.' };
      },
    ),

    tool(
      'request_vault_secret',
      'Ask the user for a login or secret the hunt needs (target account, API key). They enter it in a Secure Vault card; you only ever get a "vault:<id>" reference — never the value. Use the reference with http_fetch.',
      obj(
        { label: str('What it is for, e.g. "Login for app.example.com"'), allowedHosts: { type: 'array', items: { type: 'string' }, description: 'Exact hosts the secret may be used for (e.g. "app.example.com"); use "*.example.com" only when subdomains genuinely need it — it never covers the apex' }, fields: { type: 'array', items: { type: 'string' }, description: 'Field names, e.g. ["username","password"]' } },
        ['label'],
      ),
      async ({ label, allowedHosts = [], fields = ['username', 'password'] }) => {
        const req = await createVaultRequest(userId, { chatId, jobId: job?._id, label, allowedHosts, fields });
        return { ok: true, waiting: true, vaultRef: `vault:${req.id}`, note: 'Paused for the user. The hunt resumes when they fill in the Secure Vault card.' };
      },
    ),

    tool(
      'spawn_subagent',
      'Delegate a focused piece of work to a sub-agent (recon, analysis, report writing). Give it a specialist role in the title and a full brief — e.g. title "JS-file analyst", brief "Read every JS file served by <target>, list endpoints and inputs, report anything that looks like a bug with file + line". You may spawn several independent specialists in one step and they run at the same time (at most 2 running per hunt — a further spawn is refused, so do that work yourself or wait). Each works in the background with the same tools and scope rules, and its summary comes back into this hunt. You cannot ask it to do anything that needs the user.',
      obj({ title: str('Short title for the sub-agent job'), brief: str('Full brief: what to do, which target, what to return'), intentId: str('Planner intent id this worker is assigned (optional; the manager reviews its result against that intent before it counts)') }, ['title', 'brief']),
      async ({ title, brief, intentId }) => {
        if (managerSpawnsOnly) return spawnRefused();
        const { spawnSubagent } = await import('./agent.js');
        const sub = await spawnSubagent(userId, { chatId, parentJobId: job?._id, title, brief, depth: (job?.depth ?? 0) + 1, intentId: intentId ?? null });
        // Pause this turn until the sub-agent reports back.
        const { Job } = await import('../db/models/ops.js');
        if (job?._id) {
          // Append (not overwrite): several sub-agents may be spawned in one step.
          await Job.updateOne({ _id: job._id, 'waitingFor.subagents': { $not: { $type: 'array' } } }, { $set: { waitingFor: { subagents: [] } } });
          await Job.updateOne({ _id: job._id }, { $set: { status: 'waiting' }, $push: { 'waitingFor.subagents': sub._id } });
        }
        return { ok: true, waiting: true, subagentJobId: String(sub._id), ...(intentId ? { intentId } : {}), note: 'Paused until the sub-agent finishes. Its summary will arrive here.' };
      },
    ),

    // Hunter-team round: one specialist sub-agent for a bug family. Same
    // pause shape as spawn_subagent, so the parent waits the same way.
    tool(
      'spawn_specialist',
      'Spawn a specialist sub-agent for one bug family (recon, auth, injection, logic, headers, cloud, api). It works its family\'s playbooks against the in-scope targets and posts every "what if I change this?" hypothesis to the shared board. At most 3 specialists run per hunt (a further spawn is refused with ok:false, so do that work yourself or wait). Use in non-stop hunts, early, one per family that fits the target.',
      obj({ family: { type: 'string', enum: ['recon', 'auth', 'injection', 'logic', 'headers', 'cloud', 'api'], description: 'Bug family for this specialist' }, target: str('Target to focus on, e.g. https://api.example.com (optional)'), intentId: str('Planner intent id this specialist is assigned (optional; manager-reviewed on return)') }, ['family']),
      async ({ family, target, intentId }) => {
        if (managerSpawnsOnly) return spawnRefused();
        const { spawnSpecialist } = await import('./agent.js');
        // Current scope: in-scope assets + the hunt's program name/rules.
        const scope = await resolveScope(userId, { chatId });
        const scopeText = [
          scope.huntProgram ? `Program: ${scope.huntProgram.name} (${scope.huntProgram.url})` : '',
          scope.assets.length ? `In-scope assets: ${scope.assets.map((a) => a.identifier).join(', ')}` : 'No in-scope assets yet.',
          scope.excluded?.length ? `Out of scope (never touch): ${scope.excluded.map((x) => x.identifier).join(', ')}` : '',
        ].filter(Boolean).join('\n');
        const huntScope = chatId ? await userData(userId).huntScopes.get(String(chatId)).catch(() => null) : null;
        const programRules = String(huntScope?.rules ?? scope.assets.map((a) => a.instruction).filter(Boolean).join(' ') ?? '').slice(0, 600);
        let sub;
        try {
          sub = await spawnSpecialist(userId, { chatId, parentJobId: job?._id, family, scopeText, programRules, target: target ?? '', intentId: intentId ?? null });
        } catch (err) {
          // Capped or unknown family: the parent sees ok:false and carries
          // on (same shape runTool gives spawn_subagent's rate-limit throw).
          return { ok: false, error: err.message ?? 'Could not spawn the specialist' };
        }
        // Pause this turn until the specialist reports back.
        const { Job } = await import('../db/models/ops.js');
        if (job?._id) {
          // Append (not overwrite): several specialists may spawn in one step.
          await Job.updateOne({ _id: job._id, 'waitingFor.subagents': { $not: { $type: 'array' } } }, { $set: { waitingFor: { subagents: [] } } });
          await Job.updateOne({ _id: job._id }, { $set: { status: 'waiting' }, $push: { 'waitingFor.subagents': sub._id } });
        }
        return { ok: true, waiting: true, subagentJobId: String(sub._id), ...(intentId ? { intentId } : {}), note: 'Paused until the specialist finishes. Its summary will arrive here.' };
      },
    ),

    // ---- publishing / scheduling ----
    tool(
      'check_disclosure',
      'Check whether a filed platform report is now PUBLICLY disclosed and, if so, publish it to the public Feed (credited to B0SS, never the user). HackerOne is verified through its API. For Bugcrowd pass the public disclosure link (bugcrowd.com/disclosures/...). Never post undisclosed findings anywhere.',
      obj({ submission: str('Report id or title words'), publicUrl: str('Bugcrowd public disclosure URL (Bugcrowd only)') }, ['submission']),
      async ({ submission, publicUrl }) => {
        const sub = await platform.findSubmission(userId, submission);
        if (!sub) return { ok: false, error: 'No report matches that.' };
        const showcase = await import('./showcase.js');
        if (sub.platform === 'bugcrowd') {
          if (!publicUrl) return { ok: false, disclosed: false, note: 'Bugcrowd has no disclosure field in its hacker API. Ask the user for the public disclosure link once the program discloses it.' };
          return { ok: true, disclosed: true, item: await showcase.verifyBugcrowdDisclosure(userId, sub._id, publicUrl) };
        }
        const { submission: fresh } = await platform.refreshSubmission(userId, sub, { notifyUser: false });
        const { PlatformSubmission } = await import('../db/models/billing.js');
        const doc = await PlatformSubmission.findById(sub._id, { disclosedAt: 1, publicUrl: 1 }).lean();
        return doc?.disclosedAt ? { ok: true, disclosed: true, publicUrl: doc.publicUrl, note: 'Published to the Feed.' } : { ok: true, disclosed: false, state: fresh?.platformState ?? null, note: 'Not publicly disclosed yet. The Feed shows it automatically once HackerOne discloses it.' };
      },
    ),

    tool(
      'create_schedule',
      'Schedule a recurring hunt (cron expression, e.g. "0 9 * * 1" for Mondays 09:00). Runs in its own hunt; the user is notified each run. Minimum interval and a per-user cap apply.',
      obj({ title: str('Schedule title'), prompt: str('What the scheduled hunt should do'), cron: str('Cron expression, 5 fields'), timezone: str('IANA timezone, default Asia/Kolkata') }, ['title', 'prompt', 'cron']),
      async ({ title, prompt, cron, timezone }) => {
        const { createCronSchedule } = await import('./scheduler.js');
        return { ok: true, schedule: await createCronSchedule(userId, { title, prompt, cron, timezone: timezone || 'Asia/Kolkata', createdByJobId: job?._id ?? null }) };
      },
    ),

    tool(
      'set_reminder',
      'Set a ONE-TIME reminder for yourself. When it fires you wake up in this hunt with "Reminder you set: <note>", check task_list and list_past_jobs (sub-agent results), and continue. Use it to come back to slow work later.',
      obj({ note: str('What to do when it fires'), at: str('ISO date-time with timezone (optional if inMinutes is given)'), inMinutes: { type: 'number', description: 'Minutes from now (optional if at is given)' }, chatId: str('Hunt to wake up in (default: this hunt)') }, ['note']),
      async ({ note, at, inMinutes, chatId: targetChat }) => {
        const { createReminder } = await import('./scheduler.js');
        const target = targetChat || chatId;
        if (targetChat && targetChat !== chatId) {
          const { getChatRecord } = await import('./chats.js');
          await getChatRecord(userId, targetChat); // must be one of this user's hunts
        }
        return { ok: true, reminder: await createReminder(userId, { note, at, inMinutes, chatId: target, createdByJobId: job?._id ?? null }) };
      },
    ),

    tool(
      'call_user',
      'Ring the user like a phone call (full-screen incoming call on every open tab of B0SS; push notification if they allowed it). Use ONLY when the user asked to be called: "call me when you find a bug" -> when "on_event", event "finding"; "call me when this is done" -> when "on_event", event "done"; "call me at 7pm about X" -> when "at" with at/inMinutes; and when "now" when the moment they asked for has come. If they answer, your update is the first thing you say on the call; if they miss it, the update is left in this hunt. Keep the update short and spoken-style, in their language. Calls need balance; without it the update is sent as a message instead.',
      obj({
        reason: str('One short line shown on the incoming-call screen, e.g. "Found an IDOR on api.example.com"'),
        update: str('What you will say first when they answer (1-3 short sentences). Needed for when "now".'),
        when: { type: 'string', enum: ['now', 'at', 'on_event'], description: 'Default now' },
        at: str('ISO date-time with timezone, for when "at"'),
        inMinutes: { type: 'number', description: 'Minutes from now, for when "at"' },
        event: { type: 'string', enum: ['finding', 'done'], description: 'For when "on_event": a finding added to the War Room in this hunt, or this hunt\'s work finishing' },
      }, ['reason']),
      async ({ reason, update, when = 'now', at, inMinutes, event }) => {
        const { requestCall } = await import('./ringing.js');
        const result = await requestCall(userId, { chatId, reason, update, when, at, inMinutes, event }, { createdByJobId: job?._id ?? null });
        const notes = {
          ringing: 'Ringing the user now. Do not repeat the update in chat; if they miss the call it is left in this hunt for them.',
          message: result.note,
          scheduled: 'Scheduled. At that time you wake up in this hunt and call them with a fresh update.',
          waiting: 'Saved. They will be called automatically when that happens in this hunt (a War Room finding, or your work here finishing). Tell them briefly.',
        };
        return { ok: true, delivered: result.delivered, ...(result.at && { at: result.at }), note: notes[result.delivered] };
      },
    ),

    tool(
      'list_schedules',
      'List active and paused schedules and pending reminders (with next run times).',
      obj({ kind: { type: 'string', enum: ['cron', 'reminder'], description: 'Filter (optional)' } }),
      async ({ kind }) => {
        const { listSchedules } = await import('./scheduler.js');
        return { ok: true, schedules: await listSchedules(userId, { kind }) };
      },
    ),

    tool(
      'cancel_schedule',
      'Cancel a schedule or pending reminder by id (from list_schedules).',
      obj({ id: str('Schedule or reminder id') }, ['id']),
      async ({ id: sid }) => {
        const { cancelSchedule } = await import('./scheduler.js');
        const ok = await cancelSchedule(userId, sid);
        return ok ? { ok: true } : { ok: false, error: 'No active schedule or reminder with that id' };
      },
    ),

    tool(
      'react_to_message',
      `React with one emoji to the user's message that started this turn. Use it RARELY: only when it genuinely fits (they thank you, share a win, make a clear joke). Never on routine requests, at most once per turn. Allowed: ${REACTION_EMOJI.join(' ')}`,
      obj({ emoji: { type: 'string', enum: [...REACTION_EMOJI], description: 'One of the allowed emoji' } }, ['emoji']),
      async ({ emoji }) => {
        const messageId = job?.payload?.userMessageId;
        if (!messageId || job?.kind !== 'turn') return { ok: false, error: 'Nothing to react to here' };
        if (!REACTION_EMOJI.includes(emoji)) return { ok: false, error: `Use one of: ${REACTION_EMOJI.join(' ')}` };
        const message = (await allMessages(userId, chatId)).find((m) => m.id === messageId);
        if (message?.reactions?.agent) return { ok: false, error: 'You already reacted to this message. Just reply.' };
        await setAgentReaction(userId, chatId, messageId, emoji);
        // Hunt stream: the open chat shows the reaction at once.
        await appendEvent(userId, chatId, 'reaction', { messageId, side: 'agent', emoji });
        return { ok: true, note: 'Reaction added. Now reply normally (no need to mention it).' };
      },
    ),

    // ---- Goals: work to come back to (shown on the Goals page) ----
    tool(
      'create_goal',
      'Create a goal for later work, e.g. a lead you found that deserves its own hunt ("Test auth on staging.example.com"). Give runAt (ISO) or inMinutes to have it start a hunt by itself when due. The Goals page shows that you (or this sub-agent) created it. Goal hunts use the user\'s balance like any hunt.',
      obj({
        title: str('Short goal title'),
        reason: str('Why it matters / what you saw (optional)'),
        target: str('Main in-scope asset (optional)'),
        nextStep: str('First thing to do (optional)'),
        runAt: str('ISO date-time when to start it (optional)'),
        inMinutes: { type: 'number', description: 'Start it this many minutes from now (optional)' },
      }, ['title']),
      async (args) => {
        const goals = await import('./goals.js');
        const createdBy = goals.creatorFromJob(job);
        return { ok: true, goal: await goals.createGoal(userId, { ...args, chatId: null }, { createdBy }) };
      },
    ),
    tool(
      'update_goal',
      'Update a goal: progress (0-100), nextStep, status (open, in_progress, paused), or reschedule it with runAt/inMinutes.',
      obj({
        goalId: str('Goal id from create_goal or list_goals'),
        progress: { type: 'number', description: '0-100' },
        nextStep: str('Next step'),
        status: { type: 'string', enum: ['open', 'in_progress', 'paused'] },
        runAt: str('ISO date-time for its next run'),
        inMinutes: { type: 'number', description: 'Next run in this many minutes' },
      }, ['goalId']),
      async ({ goalId, progress, ...rest }) => {
        const goals = await import('./goals.js');
        const changes = { ...rest, ...(progress !== undefined && { progress: Math.max(0, Math.min(100, Math.round(Number(progress) || 0))) }) };
        return { ok: true, goal: await goals.updateGoal(userId, goalId, changes) };
      },
    ),
    tool(
      'list_goals',
      'List the user\'s goals (yours, your sub-agents\' and the user\'s), optionally by status.',
      obj({ status: { type: 'string', enum: ['open', 'in_progress', 'paused', 'done'] } }),
      async ({ status }) => {
        const goals = await import('./goals.js');
        const { items } = await goals.listGoals(userId, { status });
        return { ok: true, goals: items.slice(0, 50).map((g) => ({ id: g.id, title: g.title, status: g.status, progress: g.progress, nextStep: g.nextStep, runAt: g.runAt, createdBy: g.createdBy.label })) };
      },
    ),
    tool(
      'complete_goal',
      'Mark a goal done with a one-line outcome.',
      obj({ goalId: str('Goal id'), outcome: str('What came of it') }, ['goalId']),
      async ({ goalId, outcome }) => {
        const goals = await import('./goals.js');
        return { ok: true, goal: await goals.completeGoal(userId, goalId, { outcome }) };
      },
    ),

    // ---- Feed, settings, voice: the rest of the user's B0SS ----
    tool(
      'list_feed',
      'Read the Feed: the user\'s own posts (digests you wrote), their reports that were publicly disclosed (and whether they opted out of showing them), how many filed reports still await disclosure, and the latest public disclosures.',
      obj({ limit: { type: 'number', description: 'How many public items (default 10, max 30)' } }),
      async ({ limit }) => {
        const { listFeed } = await import('./content.js');
        const showcase = await import('./showcase.js');
        const n = Math.min(30, Math.max(1, Number(limit) || 10));
        const [posts, feed] = await Promise.all([listFeed(userId, { limit: '20' }), showcase.listFeedForUser(userId, { limit: n })]);
        const brief = (i) => ({ id: i.id, title: i.title, severity: i.severity, program: i.program ?? i.programName ?? null, disclosedAt: i.disclosedAt });
        return {
          ok: true,
          posts: posts.items.map((p) => ({ id: p.id, tag: p.tag, title: p.title, publishedAt: p.publishedAt, body: String(p.body ?? '').slice(0, 600) })),
          myDisclosed: feed.mine.map((i) => ({ ...brief(i), optedOut: i.optedOut, hiddenByAdmin: i.hiddenByAdmin })),
          awaitingDisclosure: feed.awaitingDisclosure,
          latestPublic: feed.items.map((i) => ({ ...brief(i), mine: i.mine })),
        };
      },
    ),

    tool(
      'get_my_settings',
      'The user\'s current B0SS settings: theme and colour, font size, reply language, speaking style, your name, the saved voice, notifications. Read it before answering what is set, or before suggesting a change (they change things in Settings).',
      obj({}),
      async () => {
        const { getSettings } = await import('./settings.js');
        const s = await getSettings(userId);
        const { listDeviceVoices, matchVoice } = await import('./deviceVoices.js');
        const voice = s.voiceId ? matchVoice(s.voiceId, await listDeviceVoices(userId)).match : null;
        const { getAvatarState } = await import('./avatarChange.js');
        const avatar = await getAvatarState(userId).catch(() => null);
        return {
          ok: true,
          settings: {
            theme: s.theme, colorTheme: s.colorTheme, fontSize: s.fontSize, replyLanguage: s.replyLanguage, speakingStyle: s.speakingStyle,
            // Cycle 22: the name is always B0SS; only the avatar changes.
            assistantName: 'B0SS', notifications: s.notifications, proactiveTips: s.proactiveTips,
            voice: s.voiceId ? { id: s.voiceId, name: voice?.name ?? null } : null,
            avatar: avatar ? {
              custom: Boolean(avatar.active),
              source: avatar.active?.source ?? 'default',
              description: avatar.active?.description ?? null,
              generationConfigured: avatar.generation.configured,
            } : null,
          },
          whereToChange: { voice: 'Settings -> Voice & Avatar', avatar: 'Say "Change avatar to …" in chat or Settings -> Voice & Avatar -> Change avatar (name always stays B0SS)', theme: 'Settings -> General -> Appearance', language: 'Settings -> General -> Language' },
        };
      },
    ),

    tool(
      'list_device_voices',
      'Voices the user\'s own device(s) can speak with (reported by their browser), plus any server voices. Use when they ask to change or hear your voice: suggest a few that fit their language, and switch with set_voice once they pick one. Also tell them they can preview voices in Settings -> Voice & Avatar.',
      obj({ lang: str('Only voices whose language starts with this, e.g. "en", "hi", "en-IN" (optional)') }),
      async ({ lang }) => {
        const { listDeviceVoices } = await import('./deviceVoices.js');
        const { getSettings } = await import('./settings.js');
        const { listVoices } = await import('./voice.js');
        const [devices, s, server] = await Promise.all([listDeviceVoices(userId), getSettings(userId), listVoices().catch(() => ({ items: [] }))]);
        const want = String(lang ?? '').toLowerCase();
        const fits = (l) => !want || String(l ?? '').toLowerCase().startsWith(want);
        return {
          ok: true,
          currentVoiceId: s.voiceId ?? null,
          devices: devices.map((d) => ({ device: d.label, reportedAt: d.reportedAt, voices: d.voices.filter((v) => fits(v.lang)).map((v) => ({ id: `device:${v.uri}`, name: v.name, lang: v.lang, offline: v.local })) })),
          serverVoices: (server.ttsAvailable ? server.items ?? [] : []).filter((v) => fits(v.locale ?? v.language)).map((v) => ({ id: v.id, name: v.name, lang: v.locale ?? v.language })),
          ...(devices.length === 0 && { note: 'No device has reported its voices yet (the app sends them when it is open). Point the user to Settings -> Voice & Avatar.' }),
        };
      },
    ),

    tool(
      'set_voice',
      'Save the voice the user picked (from list_device_voices) as your voice. Only call it after they chose one. Their open app switches to it at once.',
      obj({ voice: str('The voice id or exact name from list_device_voices') }, ['voice']),
      async ({ voice }) => {
        const { listDeviceVoices, matchVoice, saveVoiceChoice } = await import('./deviceVoices.js');
        const { listVoices } = await import('./voice.js');
        const server = await listVoices().catch(() => ({ items: [] }));
        const { match, candidates } = matchVoice(voice, await listDeviceVoices(userId), server.ttsAvailable ? server.items ?? [] : []);
        if (!match) {
          return candidates.length
            ? { ok: false, error: 'Several voices match; ask which one', candidates: candidates.map((c) => ({ id: c.id, name: c.name, lang: c.lang })) }
            : { ok: false, error: 'That voice is not on the user\'s device. Call list_device_voices and pick one from it.' };
        }
        await saveVoiceChoice(userId, match.id);
        return { ok: true, voice: { id: match.id, name: match.name, lang: match.lang }, note: 'Saved. The app uses it from the next thing it says (a running call picks it up on the next call).' };
      },
      { action: true },
    ),

    tool(
      'account_action',
      'Operate the user\'s OWN B0SS account yourself: avatar_status/avatar_reset/avatar_change(description)/avatar_pick(optionIndex), settings_update(settings{theme,colorTheme,fontSize,replyLanguage,speakingStyle,notifications,proactiveTips}), permissions_update(permissions{autoRunHunts,useConnectors,sendEmails,requireApproval,activeScanning}), profile_name(name), balance, schedule_set(cron+title+prompt OR note+at/inMinutes), schedule_list, schedule_cancel(scheduleId, confirm), goal_delete(goalId, confirm), hunt_status, hunt_pause/hunt_resume/hunt_stop(chatId; stop needs confirm), connect_offer(platform), capability_check(feature). Infer intent from misspelled/partial/Hinglish commands — never demand exact wording. Just do it and report done; confirm first only for destructive actions.',
      obj({
        action: { type: 'string', enum: ['capability_check', 'avatar_status', 'avatar_reset', 'avatar_change', 'avatar_pick', 'settings_update', 'permissions_update', 'profile_name', 'balance', 'schedule_set', 'schedule_list', 'schedule_cancel', 'goal_delete', 'hunt_status', 'hunt_pause', 'hunt_resume', 'hunt_stop', 'connect_offer'] },
        description: str('Avatar description, or reason'),
        feature: str('capability_check: the feature asked about'),
        optionIndex: { type: 'integer', description: 'avatar_pick: 1-based option number' },
        settings: { type: 'object', description: 'settings_update changes' },
        permissions: { type: 'object', description: 'permissions_update toggles' },
        name: str('profile_name: new display name'),
        title: str('schedule_set title'), prompt: str('schedule_set hunt prompt'),
        cron: str('schedule_set cron expression'), timezone: str('IANA timezone'),
        note: str('schedule_set reminder note'), at: str('ISO date-time'), inMinutes: { type: 'number' },
        scheduleId: str('schedule_cancel id'), goalId: str('goal_delete id'),
        chatId: str('hunt pause/resume/stop/status target hunt'),
        platform: str('connect_offer: hackerone|bugcrowd'),
        confirm: { type: 'boolean', description: 'true only after the user confirmed a destructive action' },
      }, ['action']),
      async (args) => {
        const { executeAccountAction } = await import('./accountActions.js');
        return executeAccountAction(userId, args, { chatId, source: 'chat', turnKey: job?.payload?.userMessageId ?? job?._id ?? null });
      },
      { action: true },
    ),

    // ---- War Room: the attack graph ----
    tool(
      'add_graph_node',
      'Add what you found to the War Room attack graph: an asset (domain/host/IP), endpoint, tech, or finding (with severity and the evidence). A finding node is suspected unless status=confirmed — only mark confirmed with reproduced proof (verify_finding first); suspected findings are never counted as confirmed bugs. Returns the node id. Same type+label updates the existing node.',
      obj({
        type: { type: 'string', enum: ['asset', 'endpoint', 'tech', 'finding'] },
        label: str('e.g. "api.example.com", "/v1/users/{id}", "nginx 1.18", "IDOR on invoices"'),
        target: str('Root target it belongs to, e.g. "example.com" (optional)'),
        severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'] },
        status: { type: 'string', enum: ['suspected', 'confirmed'] },
        evidence: str('Short evidence: request/response excerpt, what proves it'),
        cvssVector: str('CVSS:3.1 vector for a finding, e.g. "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H" — only when you can score the finding; omit otherwise. Ignored for non-findings.'),
        parentId: str('Node this one sits on (optional)'),
        fileIds: { type: 'array', items: { type: 'string' }, description: 'Library file ids with proof (optional)' },
      }, ['type', 'label']),
      async (args) => {
        const wr = await import('./warroom.js');
        const { creatorFromJob } = await import('./goals.js');
        const { node, created } = await wr.addNode(userId, args, { chatId, createdBy: creatorFromJob(job) });
        // "Call me when you find a bug": a finding in this hunt rings the user
        if (args.type === 'finding' && chatId) {
          const { fireRingEvent } = await import('./ringing.js');
          const sev = args.severity ? ` (${args.severity})` : '';
          await fireRingEvent(userId, chatId, 'finding', `I found something: ${args.label}${sev}. ${String(args.evidence ?? '').slice(0, 300)}`.trim());
        }
        const checkTarget = args.target ?? (args.type !== 'tech' ? args.label : null);
        const check = checkTarget ? await recordScopeCheck(userId, chatId, checkTarget) : { known: false };
        return {
          ok: true,
          created,
          node: { id: node.id, type: node.type, label: node.label, target: node.target, severity: node.severity, status: node.status ?? null, cvssVector: node.cvssVector ?? null, cvssScore: node.cvssScore ?? null, cvssSeverity: node.cvssSeverity ?? null },
          ...(check.known && !check.inScope ? { scopeWarning: 'That target is outside the known scope — recorded for the map only, never test it.' } : {}),
        };
      },
    ),
    tool(
      'link_findings',
      'Connect two War Room nodes, e.g. a host "exposes" an endpoint, or finding A "leads_to" finding B.',
      obj({ from: str('Node id'), to: str('Node id'), relation: { type: 'string', enum: ['hosts', 'exposes', 'uses', 'leads_to', 'chains_with', 'affects'] }, note: str('Why (optional)') }, ['from', 'to']),
      async (args) => {
        const wr = await import('./warroom.js');
        return { ok: true, edge: await wr.linkNodes(userId, args) };
      },
    ),
    tool(
      'propose_chain',
      'Propose a bug chain: findings in order that together have a bigger impact (e.g. open redirect -> OAuth token leak = account takeover). Shown in the War Room for the user to confirm.',
      obj({
        title: str('Chain title'),
        steps: { type: 'array', items: { type: 'string' }, description: 'Finding node ids, in attack order (2-10)' },
        impact: str('Combined impact in one or two sentences'),
        severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
        rationale: str('Why the steps connect (optional)'),
      }, ['title', 'steps', 'impact']),
      async (args) => {
        const wr = await import('./warroom.js');
        const { creatorFromJob } = await import('./goals.js');
        const chain = await wr.proposeChain(userId, args, { chatId, createdBy: creatorFromJob(job) });
        return { ok: true, chain: { id: chain.id, severity: chain.severity, steps: chain.steps.length } };
      },
    ),

    // ---- hunter-team board (services/huntBoard.js, dynamic import so a
    // missing module fails only when the tool is called, never at start) ----
    tool(
      'post_lead',
      'Post one "what if I change this?" hypothesis to the shared hunter-team board as a lead (one lead per hypothesis, with target + evidence). Specialists post here; the parent ranks the board and escalates the strongest leads.',
      obj({
        playbookId: str('Playbook the hypothesis belongs to, e.g. "info-disclosure"'),
        title: str('Short lead title'),
        hypothesis: str('The "what if I change this?" hypothesis'),
        target: str('Target URL or host the lead is about'),
        evidence: str('What you saw: request/response excerpt, file + line (optional)'),
        severityGuess: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'], description: 'Rough severity guess (optional)' },
      }, ['playbookId', 'title', 'hypothesis', 'target']),
      async (args) => {
        try {
          const check = args.target ? await recordScopeCheck(userId, chatId, args.target) : { known: false };
          if (check.known && !check.inScope) {
            return { ok: false, code: 'out_of_scope', error: 'That target is not in scope for this hunt, so the lead was not posted. Never test out-of-scope targets.' };
          }
          const { postLead } = await import('./huntBoard.js');
          const specialist = job?.title?.startsWith('Specialist:') ? job.title.slice('Specialist: '.length) : 'parent';
          const lead = await postLead(userId, { chatId, ...args, specialist, family: 'parent' });
          // Same hypothesis in the hunt graph, so the guard/frontier see it.
          const graphNode = await syncGraphHypothesis(userId, chatId, {
            target: args.target, hypothesis: args.hypothesis, status: 'open', source: 'post_lead',
          });
          return { ok: true, lead, ...(graphNode ? { graphNode } : {}) };
        } catch (err) {
          return { ok: false, error: err.message ?? 'Could not post the lead' };
        }
      },
    ),
    tool(
      'list_leads',
      'List the hunter-team board leads for this hunt, ranked strongest first (each with a score). Pass id to fetch ONE lead/hypothesis full detail by id (briefs truncate by budget and reference ids — retrieve here instead of re-deriving). Call after specialists report, then escalate the strongest.',
      obj({ status: { type: 'string', enum: ['open', 'escalated', 'chained', 'confirmed', 'refuted', 'dropped'], description: 'Filter by status (optional)' }, id: str('Fetch full detail for one lead or graph hypothesis id (optional)') }),
      async ({ status, id }) => {
        try {
          const { listLeads, rankLeads } = await import('./huntBoard.js');
          if (id) {
            const all = await listLeads(userId, chatId, {});
            const lead = all.find((l) => String(l.id) === String(id)) ?? null;
            const graph = chatId ? await loadGraph(userId, chatId).catch(() => null) : null;
            const node = graph?.nodes?.[id] ?? null;
            if (!lead && !node) return { ok: false, code: 'not_found', error: `No lead or graph node with id ${id} in this hunt.` };
            return { ok: true, id, lead, graphNode: node ? { id: node.id, kind: node.kind, text: node.text, anchors: node.anchors, status: node.status, severity: node.severity ?? null } : null };
          }
          const leads = await listLeads(userId, chatId, { ...(status ? { status } : {}) });
          const ranked = rankLeads ? await rankLeads(leads) : leads;
          const graph = chatId ? await loadGraph(userId, chatId).catch(() => null) : null;
          const graphOpen = graph ? openHypotheses(graph).slice(0, 20).map((n) => ({ id: n.id, text: n.text, anchors: n.anchors })) : [];
          return { ok: true, leads: ranked, count: ranked.length, graphOpenHypotheses: graphOpen };
        } catch (err) {
          return { ok: false, error: err.message ?? 'Could not list the leads' };
        }
      },
    ),
    tool(
      'escalate_lead',
      'Escalate one board lead: mark it as the strongest to chase next. This also creates a manager intent in the hunt plan (assignee + deadline, queued for dispatch) — escalation is assigned work, not just a label.',
      obj({ leadId: str('Lead id, from list_leads'), assignee: str('Who should chase it: a specialist family or "parent" (optional)'), deadlineHours: { type: 'number', description: 'Hours until the manager intent deadline (optional, default 24)' } }, ['leadId']),
      async ({ leadId, assignee, deadlineHours }) => {
        try {
          const { updateLead } = await import('./huntBoard.js');
          const lead = await updateLead(userId, { chatId, leadId, status: 'escalated', ...(assignee ? { assignee } : {}) });
          let intent = null;
          if (chatId) {
            const { escalateLeadIntent } = await import('./huntManager.js');
            const hours = Number.isFinite(Number(deadlineHours)) && Number(deadlineHours) > 0 ? Number(deadlineHours) : 24;
            const deadline = new Date(Date.now() + hours * 3600_000).toISOString();
            intent = await withHuntGraph(userId, chatId, (graph) => {
              const out = escalateLeadIntent(graph.plan, lead, { assignee: assignee ?? lead.assignee ?? 'parent', deadline });
              return { id: out.intent.id, kind: out.intent.kind, status: out.intent.status, assignee: out.intent.assignee, deadline: out.intent.deadline, created: out.created };
            }).catch(() => null);
          }
          return { ok: true, lead, intent, note: intent ? `Manager intent ${intent.id} queued for ${intent.assignee} (deadline ${intent.deadline}); dispatch happens in the supervisor cycle — chase it yourself or spawn a worker with this intentId.` : 'Lead escalated; manager intent could not be recorded.' };
        } catch (err) {
          return { ok: false, error: err.message ?? 'Could not escalate the lead' };
        }
      },
    ),
    tool(
      'chain_leads',
      'Chain several board leads into one bigger impact (e.g. an info-disclosure lead plus an injection lead = admin compromise). Recorded in the War Room.',
      obj({
        leadIds: { type: 'array', items: { type: 'string' }, description: 'Lead ids, in attack order (2+)' },
        title: str('Chain title'),
        impact: str('Combined impact in one or two sentences'),
        rationale: str('Why the leads connect (optional)'),
        severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'], description: 'Combined severity (optional)' },
      }, ['leadIds', 'title', 'impact']),
      async (args) => {
        try {
          const { chainLeads } = await import('./huntBoard.js');
          const out = await chainLeads(userId, { chatId, ...args });
          return { ok: true, chain: out?.chain ?? out ?? null, leads: out?.leads ?? [] };
        } catch (err) {
          return { ok: false, error: err.message ?? 'Could not chain the leads' };
        }
      },
    ),
    // Non-stop hunts only (see services/agent.js): the agent's own signal
    // that the scope is truly exhausted and the hunt may end with a summary.
    // Offered only when the turn runs in non-stop mode.
    // Supervisor workers (intentId) also close frontier cells with a
    // recorded reason; hunt_complete stays parent-only advisory.
    ...(job?.payload?.nonStop || job?.payload?.intentId
      ? [
          tool(
            'close_frontier_cells',
            'Close a group of hunt-graph frontier cells (asset x risk family x actor) WITHOUT testing them, with the reason recorded on every closed cell. Use ONLY where the group genuinely cannot apply or cannot be tested: e.g. actor B when no second test account was provided, a risk family the asset has no surface for (no file handling, no API), or an asset that is bot-walled (status blocked, needs evidenceRefs). Selector must be NARROW: explicit cellKeys, asset+riskFamily, asset+actor, or actor-only for an unregistered actor. Family-only / asset-only / registered-actor-only closes are rejected, max 30 cells per call, concrete 40+ char reason required. Tested cells are never rewritten. Never close cells just because they are hard or slow.',
            obj(
              {
                asset: str('Asset selector: host (closes host + endpoint cells) or endpoint URL (optional)'),
                riskFamily: str('Risk-family selector, e.g. file-handling, access-control, business-logic (optional)'),
                actor: { type: 'string', enum: ['unauth', 'A', 'B'], description: 'Actor selector (optional)' },
                status: { type: 'string', enum: ['skipped', 'blocked'], description: 'skipped = does not apply here; blocked = cannot be tested (bot wall — requires evidenceRefs). Default skipped.' },
                cellKeys: { type: 'array', items: { type: 'string' }, description: 'Explicit frontier cell keys to close (narrowest selector)' },
                evidenceRefs: { type: 'array', description: 'Captured bot-wall evidenceRefs (required for blocked / asset-wide closes: 2+ artefacts)', items: { type: ['object', 'string'] } },
                reason: str('Why this group was not tested — concrete 40+ chars, recorded on every closed cell'),
              },
              ['reason'],
            ),
            async ({ asset, riskFamily, actor, status, reason, cellKeys, evidenceRefs }) => {
              try {
                const host = asset ? hostOf(asset) : null;
                const botwall = evidenceRefs?.length && host
                  ? await validateBotwallEvidence(userId, chatId, host, evidenceRefs)
                  : { valid: false, botwallEvidence: null, artefactIds: [] };
                const out = await closeFrontierCells(userId, chatId, {
                  asset, riskFamily, actor, status: status ?? 'skipped', reason, by: 'agent',
                  cellKeys: Array.isArray(cellKeys) ? cellKeys : null,
                  evidenceRefs: botwall.artefactIds.length ? botwall.artefactIds
                    : (Array.isArray(evidenceRefs) ? evidenceRefs.map((r) => (typeof r === 'string' ? r : r?.id)).filter(Boolean) : null),
                  closeEvidence: botwall.botwallEvidence,
                });
                if (!out.matched) {
                  return { ok: false, code: 'no_match', error: 'No frontier cells matched that selector — check the asset / riskFamily / actor against the frontier cells in your hunt graph brief.' };
                }
                const frontier = frontierStatus(await loadGraph(userId, chatId));
                return {
                  ok: true,
                  botwallValidated: botwall.valid,
                  ...out,
                  frontier: { total: frontier.total, accounted: frontier.accounted, unresolved: frontier.unresolved },
                  note: `Closed ${out.closed} frontier cell(s)${out.backfilled ? ` and recorded the reason on ${out.backfilled} previously reason-less close(s)` : ''} as ${out.status}: ${out.reason}. ${frontier.unresolved} cell(s) still unaccounted for.`,
                };
              } catch (err) {
                return { ok: false, code: 'validation', error: err.message ?? 'Could not close those frontier cells' };
              }
            },
          ),
          ...(job?.payload?.nonStop ? [tool(
            'hunt_complete',
            'Signal that you believe a non-stop hunt is done (ADVISORY only): call this when you have tested everything in scope, every frontier cell is tested or closed with a recorded reason, and the report is written. A deterministic supervisor checks the strict completion predicate (coverage, frontier epochs, authz, both lead stores, hypotheses, active intents, blind-resolved candidates, widen/replan, report); with blockers open it assigns the remaining intents to workers and the hunt continues — hunt_complete alone never ends it.',
            obj({ reason: str('Why the hunt is done: what was tested, what is left (nothing), and how many findings were confirmed') }, ['reason']),
            async ({ reason }) => ({
              ok: true,
              huntComplete: true,
              reason: String(reason ?? '').slice(0, 500),
              ...(ctx.reportWritten ? {} : { reportPending: true, note: 'No report was written yet — one is auto-written at hunt end. Write it yourself with write_report next time, before hunt_complete.' }),
            }),
          )] : []),
        ]
      : []),
  ];
}

/** OpenAI-style function definitions for the LLM. Cycle 24: descriptions
 * trim to a budget (safety sentences preserved) — full schemas were
 * ~75k chars on every parent call, ~30k per worker call. */
export function toolSchemas(tools) {
  return (tools ?? []).map((t) => compactToolSchema(t));
}

/** Schema cost audit (chars/est-tokens) for a toolset or family. */
export function toolSchemaCostAudit(tools) {
  return schemaCostAudit(tools ?? []);
}

/**
 * Runs one tool call with audit logging. Returns the result object the LLM sees.
 * `waiting` results pause the agent loop until the user responds.
 */
export async function runTool(ctx, tools, { id, name, arguments: rawArgs }) {
  const started = Date.now();
  const tool = tools.find((t) => t.name === name);
  if (!tool) return { ok: false, error: `Unknown tool: ${name}` };
  let args = {};
  try {
    args = JSON.parse(rawArgs || '{}');
  } catch {
    return { ok: false, error: 'Tool arguments were not valid JSON' };
  }
  const runtime = huntRuntimeFor(ctx.userId, ctx.chatId, ctx);
  try {
    // Browse-first gate (Cycle 19): while a required browse phase is
    // unaccounted, attack/state-changing tools refuse — browsing
    // (read-only navigation, recon, recording) always passes. Legacy
    // hunts (no browseFirst / grandfathered) are never gated.
    if (ctx.chatId && browseGateBlocksTool(name, args)) {
      const graph = await loadGraph(ctx.userId, ctx.chatId).catch(() => null);
      const gate = browseGate(graph?.browseFirst ?? null);
      if (gate.required && !gate.accounted) {
        const result = {
          ok: false,
          code: 'browse_first',
          error: `Browse-first: browse the target like a real user before attacking. Unaccounted host(s): ${gate.unaccounted.map((h) => h.asset).join(', ')}. Use browser_open/http_fetch GET read-only, record pages/flows with record_browse_observation (evidenceRefs required), or record a blocked/waiver accounting — then attack intents unlock.`,
        };
        await logToolCall(ctx.userId, { jobId: ctx.job?._id, chatId: ctx.chatId, tool: name, args, ok: false, ms: Date.now() - started, error: result.error });
        return result;
      }
    }
    // Duplicate tool-call cache (hunt-4: 11 duplicate calls): an identical
    // read-only call inside the hunt returns the settled result instead of
    // re-hitting the target. Scope is re-verified before reuse — a cached
    // result never outlives the authorisation that produced it.
    if (ctx.chatId && cacheableHere(name, args)) {
      const hit = runtime.cache.get(name, args);
      if (hit) {
        if (SCOPE_CHECKED_TOOLS.has(name)) {
          const host = targetHostForCall(name, args);
          if (host && !(await isInScope(ctx.userId, args.url ?? args.target ?? args.host ?? args.domain, { chatId: ctx.chatId, method: String(args.method ?? 'GET').toUpperCase() }))) {
            return { ok: false, code: 'forbidden', error: 'That target is not in scope for this hunt (cached result not reused).' };
          }
        }
        await logToolCall(ctx.userId, { jobId: ctx.job?._id, chatId: ctx.chatId, tool: name, args, ok: true, ms: Date.now() - started });
        return maskServerSecrets({ ...hit, cached: true, cacheNote: 'Identical call already ran in this hunt — settled result reused, target not re-hit. Change one thing (header/param/method/auth) to test something new.' });
      }
    }
    // Noise governor for target-facing tools (self-governed tools brake per
    // redirect hop inside scopeCheckedFetch instead). Cycle 24 wait
    // budget: a rate wait inside the per-hunt budget sleeps briefly;
    // past the budget (or any backoff) the call DEFERS with a
    // machine-readable deferral — the supervisor defers that host's
    // intents (runAfter) and works other hosts instead of stalling.
    // Governor events land in the hunt log sanitised (host is a
    // free-text key stripped from the owner view by huntLog rules;
    // counts/codes/epoch visible, no cross-tenant activity).
    const host = TARGET_FACING_TOOLS.has(name) ? targetHostForCall(name, args) : '';
    let gateEpoch = null;
    if (host && !SELF_GOVERNED_TOOLS.has(name)) {
      const waitBudgetMs = ctx.governorWaitBudgetMs ?? undefined;
      let gate = typeof runtime.governor.acquireWithWaitBudget === 'function'
        ? runtime.governor.acquireWithWaitBudget(host, 1, { waitBudgetMs })
        : runtime.governor.acquire(host);
      gateEpoch = gate.epoch ?? null;
      if (!gate.allowed && gate.action === 'wait' && gate.reason === 'rate') {
        await new Promise((r) => setTimeout(r, gate.waitMs));
        runtime.governor.recordWait?.(host, gate.waitMs);
        gate = runtime.governor.acquire(host);
        gateEpoch = gate.epoch ?? null;
      }
      if (!gate.allowed) {
        const deferUntil = new Date(Date.now() + gate.retryAfterMs).toISOString();
        const result = {
          ok: false,
          code: 'noise_governor',
          error: gate.reason === 'backoff'
            ? `Noise governor: ${host} asked us to slow down (429/503 backoff). Work another asset/lead and retry in about ${Math.ceil(gate.retryAfterMs / 1000)}s.`
            : `Noise governor: rate limit for ${host}; retry in about ${Math.ceil(gate.retryAfterMs / 1000)}s or work another asset meanwhile.`,
          retryAfterMs: gate.retryAfterMs,
          governorReason: gate.reason,
          governorDefer: true,
          deferUntil,
        };
        if (ctx.chatId) {
          await appendHuntLog(ctx.userId, ctx.chatId, {
            kind: 'governor-event', event: 'deferral', tool: name,
            host, reason: gate.reason, retryAfterMs: gate.retryAfterMs,
            epoch: gate.epoch ?? null,
          }).catch(() => {});
        }
        await logToolCall(ctx.userId, { jobId: ctx.job?._id, chatId: ctx.chatId, tool: name, args, ok: false, ms: Date.now() - started, error: result.error });
        return result;
      }
    }
    // Safety net: B0SS's own secrets never reach the model, whatever a tool read.
    const result = maskServerSecrets(await tool.handler(args, ctx));
    // Feed rate-limit signals back into the governor (403 is an answer to
    // read — authz/WAF — not a brake signal; 429/503 are).
    if (host && !SELF_GOVERNED_TOOLS.has(name) && result && typeof result === 'object') {
      const status = Number(result.status);
      if (status === 429 || status === 503) {
        const penalty = runtime.governor.recordResponse(host, status, {
          retryAfterMs: parseRetryAfterMs(result.headers?.['retry-after'] ?? result.headers?.['Retry-After']),
          epoch: gateEpoch,
        });
        if (ctx.chatId && penalty?.backedOff) {
          await appendHuntLog(ctx.userId, ctx.chatId, {
            kind: 'governor-event', event: 'backoff', tool: name, host,
            status, retryAfterMs: penalty.retryAfterMs, strikes: penalty.strikes,
          }).catch(() => {});
        }
      } else if (status >= 200 && status < 400) {
        runtime.governor.recordResponse(host, status, { epoch: gateEpoch });
      }
    }
    if (ctx.chatId && cacheableHere(name, args) && result && typeof result === 'object' && !result.waiting) {
      runtime.cache.set(name, args, result);
    }
    await logToolCall(ctx.userId, { jobId: ctx.job?._id, chatId: ctx.chatId, tool: name, args, ok: true, ms: Date.now() - started });
    return result;
  } catch (err) {
    await logToolCall(ctx.userId, { jobId: ctx.job?._id, chatId: ctx.chatId, tool: name, args, ok: false, ms: Date.now() - started, error: err.message });
    logger.warn({ tool: name, err: err.message }, 'tool failed');
    return {
      ok: false,
      error: maskServerSecrets(err.message ?? 'Tool failed'),
      ...(err.code ? { code: err.code } : {}),
      ...(err.retryAfterMs ? { retryAfterMs: err.retryAfterMs } : {}),
      ...(err.governorReason ? { governorReason: err.governorReason } : {}),
    };
  }
}

// ---------------------------------------------------------------------------
// Minimal Markdown -> PDF (hand-rolled, no dependency)
// ---------------------------------------------------------------------------

function pdfEscape(s) {
  return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)').replace(/[^\x20-\x7E]/g, '?');
}

/** Builds a simple one-column PDF from Markdown text (headings + paragraphs). */
export function markdownToPdf(markdown, title) {
  const lines = String(markdown).split('\n');
  const content = [];
  let y = 770;
  const push = (text, size, bold) => {
    if (y < 50) return; // single-page cap for v1; longer reports stay in the .md
    const font = bold ? 'F2' : 'F1';
    content.push(`BT /${font} ${size} Tf 40 ${y} Td (${pdfEscape(text.slice(0, 120))}) Tj ET`);
    y -= size + 6;
  };
  push(title || 'Report', 18, true);
  y -= 8;
  for (const line of lines) {
    const t = line.trim();
    if (!t) {
      y -= 8;
      continue;
    }
    if (t.startsWith('### ')) push(t.slice(4), 13, true);
    else if (t.startsWith('## ')) push(t.slice(3), 15, true);
    else if (t.startsWith('# ')) push(t.slice(2), 17, true);
    else if (t.startsWith('- ') || t.startsWith('* ')) push(`• ${t.slice(2)}`, 11, false);
    else push(t.replace(/[*_`#]/g, ''), 11, false);
  }
  const stream = content.join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((obj, i) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xrefAt = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF`;
  return Buffer.from(pdf, 'latin1');
}
