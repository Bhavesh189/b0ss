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

/** Asset types the playbooks can test (web targets). Others never enter the list. */
export const COVERAGE_ASSET_TYPES = ['url', 'wildcard', 'api'];

/** Tools of one playbook that can count as testing it (web_search has no target host, so it cannot be attributed to an asset). */
export function playbookTools(playbook) {
  return [...new Set((playbook?.checks ?? []).flatMap((c) => c.tools ?? []))].filter((t) => t !== 'web_search');
}

/**
 * The checklist for a hunt's scope. Assets beyond the cap and non-web assets
 * are reported as skipped, so the end reason can say what the list did not cover.
 */
export function buildCoverageChecklist(scope, { maxAssets = config.COVERAGE_MAX_ASSETS } = {}) {
  const assets = (scope?.assets ?? []).filter((a) => COVERAGE_ASSET_TYPES.includes(a.assetType ?? 'url'));
  const skippedNonWeb = (scope?.assets ?? []).length - assets.length;
  const listed = assets.slice(0, maxAssets);
  const items = [];
  for (const asset of listed) {
    for (const playbook of PLAYBOOKS) {
      items.push({
        id: `${playbook.id}@${asset.identifier}`,
        playbookId: playbook.id,
        playbookName: playbook.name,
        asset: asset.identifier,
        checks: playbook.checks.length,
        checkTitles: playbook.checks.slice(0, 3).map((c) => c.title),
      });
    }
  }
  return { items, total: items.length, assets: listed.map((a) => a.identifier), skipped: { nonWeb: skippedNonWeb, overCap: assets.length - listed.length } };
}

/** The target host of a tool call, for the tools that test an asset. */
function targetHost(name, args) {
  switch (name) {
    case 'http_fetch':
    case 'browser_open':
      return hostOf(args?.url);
    case 'http_probe':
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
export function toolActivityFromCall(name, args) {
  switch (name) {
    case 'get_playbook':
      return { tool: name, playbookId: String(args?.bugClass ?? ''), host: targetHost(name, args) };
    case 'verify_finding':
      return { tool: name, playbookId: String(args?.bugClass ?? ''), host: targetHost(name, args), reproduced: args?.reproduced === true };
    case 'http_fetch':
    case 'http_probe':
    case 'dns_lookup':
    case 'subdomain_enum':
    case 'port_scan':
    case 'tls_check':
    case 'browser_open':
      return { tool: name, host: targetHost(name, args) };
    case 'run_command':
      return { tool: name, command: String(args?.command ?? ''), host: targetHost(name, args) };
    default:
      return null;
  }
}

/** Whether a recorded tool call tested a given asset (host match, scope rules). */
function testedAsset(activity, assetIdentifier) {
  return activity.host && assetMatches({ identifier: assetIdentifier }, activity.host);
}

/** Whether one checklist item is covered by the recorded activity. A test
 * counts for a playbook when it uses one of the playbook's tools — or one of
 * the universal recon tools (http_fetch / http_probe), which every playbook's
 * checks rely on for reading the target. Without the universal tools, a
 * playbook like subdomain-takeover (whose list has no http_fetch) could never
 * be covered by normal testing. */
export function isItemCovered(item, activity) {
  const playbook = PLAYBOOKS.find((p) => p.id === item.playbookId);
  if (!playbook) return false;
  const tools = new Set(playbookTools(playbook));
  const UNIVERSAL_TEST_TOOLS = new Set(['http_fetch', 'http_probe']);
  let consulted = false;
  let tested = false;
  for (const act of activity) {
    if (!testedAsset(act, item.asset)) continue;
    if (act.tool === 'verify_finding' && act.reproduced && act.playbookId === item.playbookId) return true;
    if (act.tool === 'get_playbook' && act.playbookId === item.playbookId) consulted = true;
    const toolName = act.tool === 'run_command' ? act.command : act.tool;
    if (tools.has(toolName) || UNIVERSAL_TEST_TOOLS.has(toolName)) tested = true;
  }
  return consulted && tested;
}

/** Coverage of a checklist from the recorded activity. */
export function coverageStatus(checklist, activity) {
  const items = (checklist?.items ?? []).map((item) => ({ ...item, covered: isItemCovered(item, activity ?? []) }));
  const covered = items.filter((i) => i.covered).length;
  const remaining = items.length - covered;
  return {
    total: items.length,
    covered,
    remaining,
    complete: remaining === 0,
    next: items.find((i) => !i.covered) ?? null,
    assets: checklist?.assets ?? [],
    skipped: checklist?.skipped ?? { nonWeb: 0, overCap: 0 },
    items,
  };
}

/** Fresh scope + checklist + status, for a guard decision mid-turn. */
export async function checkCoverage(userId, chatId, activity) {
  const scope = await resolveScope(userId, { chatId }).catch(() => ({ assets: [] }));
  return coverageStatus(buildCoverageChecklist(scope), activity ?? []);
}

/** The "continue" nudge: names the next uncovered playbook + asset concretely. */
export function coverageNudgeText(status, { huntCompleteCalled = false } = {}) {
  const next = status.next;
  const head = huntCompleteCalled
    ? `You called hunt_complete, but the coverage checklist is not complete yet — coverage ${status.covered}/${status.total}. Do not end the hunt here.`
    : `Keep hunting — this hunt is not done yet. Coverage so far: ${status.covered}/${status.total} checks.`;
  if (!next) return `${head} No uncovered check remains; call hunt_complete with the report written.`;
  return [
    `[system] ${head}`,
    `Next uncovered check: ${next.playbookId} on ${next.asset} — ${next.playbookName} (${next.checks} checks: ${next.checkTitles.join('; ')}).`,
    `Call get_playbook for that class and target, then run its checks against that asset with your tools. Do not call hunt_complete and do not end your reply here until the coverage list is empty or you have tested the remaining items. If a check genuinely cannot apply to this asset, say why in one line and move to the next uncovered check.`,
  ].join('\n');
}
