/**
 * Keep-hunting guard (Bhavesh, 2026-12-06 ~22:20 IST).
 *
 * A non-stop hunt ended on its own after ~15 s of recon ("nothing more to
 * add") with most of the balance untouched (Hunt 1 attempt 3): the old rule
 * ended the hunt after two final answers in a row, with no check of what had
 * actually been tested. This module is the explicit coverage checklist the
 * hunt is now held to:
 *
 *  - one item per (playbook, in-scope asset): every deep playbook from
 *    playbooks.js against every web-testable in-scope asset, capped at
 *    COVERAGE_MAX_ASSETS assets so the list stays bounded;
 *  - an item is covered only by real work: the agent consulted that playbook
 *    for that asset (get_playbook) AND ran a testing tool from the playbook
 *    against it (http_fetch / http_probe count for every playbook — every
 *    playbook's checks rely on reading the target; a reproduced
 *    verify_finding covers its item outright). Failed/refused tool calls
 *    never count: a probe that never reached the asset proved nothing;
 *  - coverage is computed from the recorded tool activity plus FRESH scope
 *    at decision time, so a program verified mid-turn (verify_program) is
 *    in the list by the time the agent tries to finish.
 *
 * When the model tries to finish early (a final answer, or hunt_complete)
 * with items still open, the agent is nudged back with the next uncovered
 * playbook + asset. The nudge count is bounded (KEEP_HUNTING_MAX_NUDGES
 * consecutive nudges with no tool work) so a model that refuses to test
 * ends the hunt instead of looping forever — with the reason logged.
 */
import { config } from '../config/env.js';
import { PLAYBOOKS } from './playbooks.js';
import { assetMatches, hostOf, resolveScope } from './scope.js';
import {
  buildPriorityContext, comparePriorityCandidates, interleaveByAsset,
  scoreCoverageItem, staticAssetPriority,
} from './huntPriority.js';

/** Asset types the playbooks can test (web targets). Others never enter the list. */
export const COVERAGE_ASSET_TYPES = ['url', 'wildcard', 'api'];

/** Tools of one playbook that can count as testing it (web_search has no target host, so it cannot be attributed to an asset). */
export function playbookTools(playbook) {
  return [...new Set((playbook?.checks ?? []).flatMap((c) => c.tools ?? []))].filter((t) => t !== 'web_search');
}

/**
 * The checklist for a hunt's scope. Assets beyond the cap and non-web assets
 * are reported as skipped, so the end reason can say what the list did not cover.
 *
 * Scope source (PayPal hunts, 2026-12-07): when the hunt has a verified
 * program, the checklist is built ONLY from that program's in-scope assets.
 * The old code took the first COVERAGE_MAX_ASSETS assets of the MERGED scope
 * (linked programs, then the account's OWNED assets, then the hunt program
 * last), so for a program hunt it nudged the agent to the account's own
 * api.hackwithai.xyz — out of scope for the program — and every correct
 * refusal burned a nudge until the hunt died at the cap. Owned assets are
 * the checklist only for own-site hunts (no verified program).
 */
export function buildCoverageChecklist(scope, { maxAssets = config.COVERAGE_MAX_ASSETS, priorityContext = null } = {}) {
  const all = scope?.assets ?? [];
  const huntProgram = scope?.huntProgram ?? null;
  const binding = scope?.binding ?? null;
  // Cycle 13: resolveScope already returns only the bound source; this
  // filter is defence-in-depth for synthetic/legacy scope shapes so
  // coverage can never list another program's or owned assets.
  let inProgram = huntProgram ? all.filter((a) => a.huntProgram) : all;
  if (!huntProgram && binding?.kind === 'owned' && all.some((a) => a.source)) {
    inProgram = all.filter((a) => a.source === 'owned');
  } else if (!huntProgram && binding?.kind === 'armory' && binding.programId) {
    inProgram = all.filter((a) => String(a.programId ?? '') === String(binding.programId));
  } else if (binding?.kind === 'unbound') {
    inProgram = [];
  }
  const assets = inProgram.filter((a) => COVERAGE_ASSET_TYPES.includes(a.assetType ?? 'url'));
  const skippedNonWeb = inProgram.length - assets.length;
  // Pre-freeze static asset selection (Cycle 4): membership under the cap is
  // decided by program economics + severity cap + asset type only
  // (staticAssetPriority) — dynamic signals never alter which assets enter
  // the checklist, so the frozen denominator cannot drift with hunt state.
  // Hunt-program scope ranks within the one program; account scope ranks
  // within each program/owned group, then round-robins the groups so one
  // large program cannot monopolise the cap.
  const ctx = priorityContext ?? buildPriorityContext({ scope });
  const ranked = assets.map((asset, index) => ({
    asset,
    index,
    staticPriority: staticAssetPriority(asset, ctx),
  }));
  const byStatic = (a, b) => b.staticPriority.score - a.staticPriority.score
    || String(a.asset.identifier).localeCompare(String(b.asset.identifier))
    || a.index - b.index;
  let ordered;
  if (huntProgram) {
    ordered = [...ranked].sort(byStatic);
  } else {
    const groups = new Map();
    for (const entry of ranked) {
      const a = entry.asset;
      const key = a.programId
        ? `program:${a.programId}`
        : a.platform || a.programHandle
          ? `program:${a.platform ?? ''}:${a.programHandle ?? ''}`
          : `owned:${a.programName ?? 'Your assets'}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(entry);
    }
    const queues = [...groups.entries()]
      .map(([key, entries]) => ({ key, entries: entries.sort(byStatic) }))
      .sort((a, b) => b.entries[0].staticPriority.score - a.entries[0].staticPriority.score
        || a.key.localeCompare(b.key))
      .map((g) => g.entries);
    ordered = [];
    let remaining = ranked.length;
    while (remaining > 0) {
      for (const queue of queues) {
        if (!queue.length) continue;
        ordered.push(queue.shift());
        remaining -= 1;
      }
    }
  }
  const listedEntries = ordered.slice(0, Math.max(0, maxAssets));
  const listed = listedEntries.map((e) => e.asset);
  // Bounded per-asset economics for ordering; no amounts, no instructions.
  const assetMeta = listedEntries.map(({ asset, staticPriority }) => ({
    identifier: asset.identifier,
    assetType: asset.assetType ?? 'url',
    programId: asset.programId ?? null,
    platform: asset.platform ?? null,
    programHandle: asset.programHandle ?? null,
    maxSeverity: asset.maxSeverity ?? null,
    eligibleForBounty: typeof asset.eligibleForBounty === 'boolean' ? asset.eligibleForBounty : null,
    offersBounties: typeof asset.offersBounties === 'boolean' ? asset.offersBounties : null,
    huntProgram: asset.huntProgram === true,
    staticScore: staticPriority.score,
    staticReasons: staticPriority.reasons,
  }));
  const items = [];
  listedEntries.forEach(({ asset }, i) => {
    for (const playbook of PLAYBOOKS) {
      items.push({
        id: `${playbook.id}@${asset.identifier}`,
        playbookId: playbook.id,
        playbookName: playbook.name,
        asset: asset.identifier,
        checks: playbook.checks.length,
        checkTitles: playbook.checks.slice(0, 3).map((c) => c.title),
        tools: playbookTools(playbook),
        assetMeta: assetMeta[i],
      });
    }
  });
  return {
    items,
    total: items.length,
    assets: listed.map((a) => a.identifier),
    assetMeta,
    scopeSource: huntProgram ? 'hunt-program' : (binding?.kind && binding.kind !== 'account' ? binding.kind : 'account'),
    huntProgram: huntProgram ? {
      name: huntProgram.name, url: huntProgram.url, platform: huntProgram.platform,
      handle: huntProgram.handle ?? null,
      offersBounties: typeof huntProgram.offersBounties === 'boolean' ? huntProgram.offersBounties : null,
    } : null,
    skipped: {
      nonWeb: skippedNonWeb,
      overCap: assets.length - listed.length,
      // Assets left out because this hunt is bound to one source.
      accountAssets: all.filter((a) => !inProgram.includes(a)).map((a) => a.identifier),
    },
  };
}

/**
 * Which playbooks a hunt actually consulted, in first-seen order: a
 * get_playbook activity (toolActivityFromCall shape {tool:'get_playbook',
 * playbookId}) OR a verify_finding activity with that playbookId. Pure
 * helper for the end-of-hunt recording (agent.js wires it from the hunt's
 * coverage activity); unknown playbook ids are ignored.
 */
export function consultedPlaybooks(activity) {
  const consulted = [];
  const seen = new Set();
  for (const act of activity ?? []) {
    if (act?.tool !== 'get_playbook' && act?.tool !== 'verify_finding') continue;
    const id = String(act.playbookId ?? '');
    if (!id || seen.has(id)) continue;
    if (!PLAYBOOKS.some((p) => p.id === id)) continue;
    seen.add(id);
    consulted.push(id);
  }
  return {
    consulted,
    count: consulted.length,
    total: PLAYBOOKS.length,
    missing: PLAYBOOKS.map((p) => p.id).filter((id) => !seen.has(id)),
  };
}

/** Whether a skipped (refused-out-of-scope / blocked) entry resolves an item's asset. */
function skippedAssetMatches(entry, assetIdentifier) {
  if (!entry?.asset || !assetIdentifier) return false;
  return assetMatches({ identifier: assetIdentifier }, entry.asset) || String(entry.asset).toLowerCase() === String(assetIdentifier).toLowerCase();
}

/** Whether a checklist item is resolved by a skip (its asset was refused as out-of-scope or marked bot-walled). */
export function skipForItem(item, skipped = []) {
  return (skipped ?? []).find((s) => skippedAssetMatches(s, item.asset)) ?? null;
}

/** The full target of a tool call (URL when named), for asset-exact coverage. */
function targetOf(name, args) {
  switch (name) {
    case 'http_fetch':
    case 'browser_open':
    case 'analyze_js':
    case 'differential_test':
      return args?.url ?? '';
    case 'http_probe':
    case 'github_recon':
    case 'wayback_urls':
    case 'discover_params':
    case 'get_playbook':
    case 'verify_finding':
    case 'record_observation':
    case 'record_hypothesis':
    case 'drop_lead':
      return args?.target ?? '';
    case 'dns_lookup':
    case 'port_scan':
    case 'tls_check':
      return args?.host ?? '';
    case 'subdomain_enum':
      return args?.domain ?? '';
    case 'run_command': {
      const target = (args?.args ?? []).find((a) => typeof a === 'string' && (a.includes('://') || a.includes('.')));
      return target ?? '';
    }
    default:
      return '';
  }
}

function targetOfSafe(name, args) {
  // Query/fragment never ride along (they can carry tokens); scheme,
  // host, port and path are what asset-exact coverage needs.
  return String(targetOf(name, args) ?? '').split(/[?#]/)[0];
}

/** The target host of a tool call, for the tools that test an asset. */
function targetHost(name, args) {
  switch (name) {
    case 'http_fetch':
    case 'browser_open':
    case 'analyze_js':
    case 'differential_test':
      return hostOf(args?.url);
    case 'http_probe':
    case 'github_recon':
    case 'wayback_urls':
    case 'discover_params':
      return hostOf(args?.target);
    case 'dns_lookup':
    case 'port_scan':
    case 'tls_check':
      return hostOf(args?.host);
    case 'subdomain_enum':
      return hostOf(args?.domain);
    case 'get_playbook':
    case 'verify_finding':
    case 'record_observation':
    case 'record_hypothesis':
    case 'drop_lead':
      return hostOf(args?.target);
    case 'run_command': {
      // The binary is the tool (nuclei, ffuf, dalfox…); the target hides in its args.
      const target = (args?.args ?? []).find((a) => typeof a === 'string' && (a.includes('://') || a.includes('.')));
      return hostOf(target);
    }
    default:
      return '';
  }
}

/**
 * What one settled tool call contributes to coverage, or null when the call
 * is not a testing step (memory, reports, goals, chat tools…). Only the
 * caller decides whether the call succeeded — a failed call proves nothing.
 */
export function toolActivityFromCall(name, args, result = null) {
  switch (name) {
    case 'get_playbook':
      return { tool: name, playbookId: String(args?.bugClass ?? ''), host: targetHost(name, args), target: targetOfSafe(name, args) };
    case 'verify_finding':
      return { tool: name, playbookId: String(args?.bugClass ?? ''), host: targetHost(name, args), target: targetOfSafe(name, args), reproduced: args?.reproduced === true || result?.record?.status === 'verified' || result?.verificationClass === 'evidence-candidate' };
    case 'http_fetch':
    case 'http_probe':
    case 'analyze_js':
    case 'discover_params':
    case 'dns_lookup':
    case 'subdomain_enum':
    case 'port_scan':
    case 'tls_check':
    case 'browser_open':
      return { tool: name, host: targetHost(name, args), target: targetOfSafe(name, args) };
    case 'differential_test':
      // Hint presence only (bounded count, no hint text) for priority ordering.
      return {
        tool: name, host: targetHost(name, args), target: targetOfSafe(name, args),
        riskFamily: typeof args?.riskFamily === 'string' ? args.riskFamily.slice(0, 64) : null,
        hintCount: Array.isArray(result?.hints) ? Math.min(10, result.hints.length) : 0,
      };
    case 'github_recon':
    case 'wayback_urls':
      // Public-index recon about the target (no live target interaction):
      // recorded as activity, but it never counts as testing the asset.
      return { tool: name, host: targetHost(name, args), target: targetOfSafe(name, args), reconOnly: true };
    case 'run_command':
      return { tool: name, command: String(args?.command ?? ''), host: targetHost(name, args), target: targetOfSafe(name, args) };
    default:
      return null;
  }
}

/** Whether a recorded tool call tested a given asset (host match, scope rules). */
function testedAsset(activity, assetIdentifier) {
  const target = activity.target ?? activity.host;
  return Boolean(target) && assetMatches({ identifier: assetIdentifier }, target);
}

/** Whether one checklist item is covered by the recorded activity. A test
 * counts for a playbook when it uses one of the playbook's tools — or one of
 * the universal recon tools (http_fetch / http_probe / analyze_js /
 * discover_params), which every playbook's checks rely on for reading the
 * target. Without the universal tools, a playbook like subdomain-takeover
 * (whose list has no http_fetch) could never be covered by normal testing.
 * Public-index recon (github_recon / wayback_urls) never counts: it reads an
 * index, not the live target. */
export function isItemCovered(item, activity) {
  const playbook = PLAYBOOKS.find((p) => p.id === item.playbookId);
  if (!playbook) return false;
  const tools = new Set(playbookTools(playbook));
  const UNIVERSAL_TEST_TOOLS = new Set(['http_fetch', 'http_probe', 'analyze_js', 'discover_params', 'differential_test']);
  let consulted = false;
  let tested = false;
  for (const act of activity) {
    if (!testedAsset(act, item.asset)) continue;
    if (act.tool === 'verify_finding' && act.reproduced && act.playbookId === item.playbookId) return true;
    if (act.tool === 'get_playbook' && act.playbookId === item.playbookId) consulted = true;
    if (act.reconOnly) continue;
    const toolName = act.tool === 'run_command' ? act.command : act.tool;
    if (tools.has(toolName) || UNIVERSAL_TEST_TOOLS.has(toolName)) tested = true;
  }
  return consulted && tested;
}

/**
 * Coverage of a checklist from the recorded activity, minus the assets the
 * hunt skipped on purpose: an asset the model refused as out-of-scope, or
 * one it marked blocked behind a bot wall, resolves its items (they are
 * counted as `blocked`/`refused`, never as `covered`) so the guard moves to
 * the next asset instead of nudging the same dead check forever. `complete`
 * means nothing is left to test: covered + blocked + refused == total.
 */
export function coverageStatus(checklist, activity, skipped = [], { priorityContext = null } = {}) {
  const items = (checklist?.items ?? []).map((item) => {
    const skip = skipForItem(item, skipped);
    return { ...item, covered: !skip && isItemCovered(item, activity ?? []), blocked: skip?.reason === 'blocked' ? true : false, refused: skip?.reason === 'out-of-scope' ? true : false, skipReason: skip?.reason ?? null };
  });
  const covered = items.filter((i) => i.covered).length;
  const blocked = items.filter((i) => i.blocked).length;
  const refused = items.filter((i) => i.refused).length;
  const remaining = items.length - covered - blocked - refused;
  // Rotation, not march (hunt-4 fix): the next check comes from the
  // LEAST-covered asset, so nudges spread across the scope instead of
  // marching one asset through all 42 playbooks. Ties keep checklist order,
  // so a fresh hunt still starts at the first item.
  const resolvedByAsset = new Map();
  const totalByAsset = new Map();
  for (const i of items) {
    totalByAsset.set(i.asset, (totalByAsset.get(i.asset) ?? 0) + 1);
    if (i.covered || i.blocked || i.refused) resolvedByAsset.set(i.asset, (resolvedByAsset.get(i.asset) ?? 0) + 1);
  }
  const unresolvedItems = items.filter((i) => !i.covered && !i.blocked && !i.refused);
  let rotation;
  if (priorityContext) {
    // Cycle 4 ordering: fairness tuple first (resolved-per-asset ascending,
    // so least-covered still leads and no asset monopolises), then priority
    // score. Denominator/accounting/completion are untouched — this only
    // orders the unresolved remainder. Candidates are interleaved by asset
    // before slicing so rotation can pick a different asset.
    for (const item of unresolvedItems) {
      const resolvedCount = resolvedByAsset.get(item.asset) ?? 0;
      const priority = scoreCoverageItem({
        ...item,
        unresolvedForAsset: (totalByAsset.get(item.asset) ?? 0) - resolvedCount,
        totalForAsset: totalByAsset.get(item.asset) ?? 0,
      }, priorityContext);
      item.priority = priority;
      item.priorityScore = priority.score;
      item.priorityReasons = priority.reasons;
      item.resolvedCount = resolvedCount;
    }
    rotation = interleaveByAsset(
      [...unresolvedItems].sort(comparePriorityCandidates),
      (i) => i.asset,
    );
  } else {
    const legacy = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => !item.covered && !item.blocked && !item.refused)
      .sort((a, b) => (resolvedByAsset.get(a.item.asset) ?? 0) - (resolvedByAsset.get(b.item.asset) ?? 0) || a.index - b.index)
      .map(({ item }) => item);
    // Candidates lead with one item per asset (rotation order) so nudge
    // rotation can actually pick a different asset, then the rest.
    const seenAssets = new Set();
    rotation = [
      ...legacy.filter((i) => (seenAssets.has(i.asset) ? false : (seenAssets.add(i.asset), true))),
      ...legacy.filter((i) => !seenAssets.has(i.asset) || legacy.find((r) => r.asset === i.asset) !== i),
    ];
  }
  const candidates = rotation;
  return {
    total: items.length,
    covered,
    blocked,
    refused,
    resolved: covered + blocked + refused,
    remaining,
    complete: remaining === 0,
    next: candidates[0] ?? null,
    candidates: candidates.slice(0, 8),
    assets: checklist?.assets ?? [],
    assetMeta: checklist?.assetMeta ?? [],
    scopeSource: checklist?.scopeSource ?? 'account',
    huntProgram: checklist?.huntProgram ?? null,
    skipped: checklist?.skipped ?? { nonWeb: 0, overCap: 0, accountAssets: [] },
    items,
  };
}

/** Fresh scope + checklist + status, for a guard decision mid-turn. */
export async function checkCoverage(userId, chatId, activity, skipped = [], { priorityContext = null } = {}) {
  const scope = await resolveScope(userId, { chatId }).catch(() => ({ assets: [] }));
  return coverageStatus(
    buildCoverageChecklist(scope, { priorityContext }),
    activity ?? [], skipped ?? [], { priorityContext },
  );
}

/**
 * Whether a final answer refuses the nudged asset as out-of-scope for this
 * hunt's program (PayPal hunt 2: "That api.hackwithai.xyz target is outside
 * the PayPal scope, so I'm skipping it"). The reply must name the asset's
 * host and use out-of-scope language — a vague "can't test this" is not a
 * refusal, so a lazy model cannot end a hunt by mumbling.
 */
const OUT_OF_SCOPE_RE = /out[- ]of[- ]scope|not in (the )?scope|outside (the )?.{0,40}scope/i;
export function isOutOfScopeRefusal(text, assetIdentifier) {
  const t = String(text ?? '');
  if (!OUT_OF_SCOPE_RE.test(t)) return false;
  const host = hostOf(assetIdentifier);
  if (!host) return false;
  return t.toLowerCase().includes(host) || t.toLowerCase().includes(String(assetIdentifier).toLowerCase());
}

/** The "continue" nudge: names the next uncovered playbook + asset concretely. */
export function coverageNudgeText(status, { huntCompleteCalled = false } = {}) {
  const next = status.next;
  const counts = [];
  if (status.blocked) counts.push(`${status.blocked} blocked behind a bot wall`);
  if (status.refused) counts.push(`${status.refused} refused as out-of-scope`);
  const head = huntCompleteCalled
    ? `You called hunt_complete, but the coverage checklist is not complete yet — coverage ${status.covered}/${status.total}${counts.length ? ` (${counts.join(', ')})` : ''}. Do not end the hunt here.`
    : `Keep hunting — this hunt is not done yet. Coverage so far: ${status.covered}/${status.total} checks${counts.length ? ` (${counts.join(', ')})` : ''}.`;
  if (!next) return `${head} No uncovered check remains; call hunt_complete with the report written.`;
  return [
    `[system] ${head}`,
    `Next uncovered check: ${next.playbookId} on ${next.asset} — ${next.playbookName} (${next.checks} checks: ${next.checkTitles.join('; ')})${Number.isFinite(next.priorityScore) ? ` (priority score ${next.priorityScore.toFixed(1)}; reasons: ${(next.priorityReasons ?? []).slice(0, 3).join(', ')})` : ''}.`,
    `Your next message MUST contain at least one tool call — a text-only reflection does not count as hunting. Call get_playbook for that class and target, then run its checks against that asset with your tools (http_fetch / differential_test / browser_open). Do not call hunt_complete and do not end your reply here until the coverage list is empty or you have tested the remaining items. If a check genuinely cannot apply to this asset, say why in one line and move to the next uncovered check. If an asset answers 403 / bot-wall (DataDome, Cloudflare) on every probe, call mark_asset_blocked for it instead of re-testing it. If an asset is outside this hunt's program scope, say so plainly with its name — the guard will drop it from the list instead of counting a nudge.`,
  ].join('\n');
}

/**
 * The deeper-pass nudge (hunter-depth round): the coverage checklist is
 * complete, but leads / hypotheses are still open — so the hunt is NOT done.
 * Names the most promising open lead concretely and tells the agent to form a
 * NEW hypothesis for it and test it, instead of ending on a finished checklist.
 * `open` is { leads, hypotheses, count } from huntLeads.openHuntItems;
 * `lead` is the top open lead (huntLeads.nextLead), or null when only
 * hypotheses are open.
 */
export function deeperPassNudgeText(coverage, open, lead) {
  const count = open.count;
  const head = coverage.complete
    ? `The coverage checklist is complete (${coverage.covered}/${coverage.total}), but the hunt is NOT done: ${count} lead${count === 1 ? '' : 's'} / ${count === 1 ? 'hypothesis is' : 'hypotheses are'} still open. Coverage complete never ends a hunt while leads are open — go deeper instead of stopping.`
    : `Keep hunting — coverage is ${coverage.covered}/${coverage.total}, and ${count} lead${count === 1 ? '' : 's'} / ${count === 1 ? 'hypothesis is' : 'hypotheses are'} still open. Work the most promising lead first, before the next checklist item.`;
  const lines = [`[system] ${head}`];
  if (lead) {
    lines.push(
      `Most promising open lead: (${lead.kind}) ${lead.target} — ${lead.detail}${lead.source ? ` (found by ${lead.source})` : ''}.`,
      `Your next message MUST contain at least one tool call — a text-only reflection does not count as hunting. Form a NEW hypothesis for this lead right now (record_hypothesis): what do you expect to happen if you change one thing about it — a parameter, a header, the method, the auth? Then test exactly that with your tools and record the outcome (update the hypothesis confirmed / refuted, or drop_lead with a reason if it is a dead end). Do not call hunt_complete and do not end your reply until every open lead is followed up or dropped with a reason.`,
    );
  } else {
    const first = (open.hypotheses ?? [])[0];
    lines.push(
      first ? `Most promising open hypothesis: ${first.hypothesis}${first.target ? ` (on ${first.target})` : ''}.` : 'Open hypotheses remain — work the most promising one next.',
      `Your next message MUST contain at least one tool call — a text-only reflection does not count as hunting. Test it with your tools now and record the outcome (record_hypothesis with status confirmed / refuted, or drop_lead with a reason). Do not call hunt_complete and do not end your reply until every open lead is followed up or dropped with a reason.`,
    );
  }
  if ((open.leads ?? []).length > 1) {
    lines.push(`Other open leads (${open.leads.length - 1} more): ${(open.leads ?? []).slice(1, 4).map((l) => `${l.kind} ${l.target}`).join('; ')}${open.leads.length > 4 ? '…' : ''}.`);
  }
  return lines.join('\n');
}
