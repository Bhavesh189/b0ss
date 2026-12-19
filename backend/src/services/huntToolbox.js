/**
 * Tool-smith lifecycle policy (Bhavesh, 2026-12-19): the team can search,
 * download, install, update, remove, and build its own tools — by itself.
 * This module is the policy brain; actual download/install stays in
 * installTool.js (allowlisted hosts, checksums, size caps, sandbox).
 * Policy: keep tools that prove useful, remove tools that misbehave or
 * sit unused, build a small original script only when no existing tool
 * fits. A tool's output is a lead, never proof.
 */

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Decide a tool's fate from recorded use: {name, uses, usefulResults,
 * failures, lastUsedAt, sizeBytes, builtByTeam}. Junk fails closed:
 * unknown usefulness does not earn a permanent place in the toolbox.
 */
export function toolFate(tool, { now = Date.now(), maxIdleMs = 30 * 24 * 3600_000 } = {}) {
  if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name) {
    return { action: 'remove', reason: 'not a recorded tool' };
  }
  const uses = num(tool.uses) ?? 0;
  const useful = num(tool.usefulResults) ?? 0;
  const failures = num(tool.failures) ?? 0;
  const last = num(tool.lastUsedAt);
  if (failures >= 3 && useful === 0) return { action: 'remove', reason: 'misbehaves: repeated failures, no useful result' };
  if (uses >= 5 && useful === 0) return { action: 'remove', reason: 'used repeatedly, never useful' };
  if (last !== null && Number.isFinite(now) && now - last > maxIdleMs && useful === 0) {
    return { action: 'remove', reason: 'idle and never proven useful' };
  }
  if (useful > 0) return { action: 'keep', reason: 'proven useful, stays in team toolbox' };
  return { action: 'watch', reason: 'not proven yet' };
}

/**
 * Build-vs-download decision: prefer an existing allowlisted tool; build a
 * small original script only when nothing fits and the need is concrete.
 * Never build/download for a vague need.
 */
export function toolAcquisition({ need, existingToolFits, allowlistedDownload } = {}) {
  const n = typeof need === 'string' ? need.trim() : '';
  if (n.length < 10) return { action: 'none', reason: 'need is not concrete yet' };
  if (existingToolFits === true) return { action: 'use-existing', reason: 'toolbox already covers this' };
  if (allowlistedDownload === true) return { action: 'download', reason: 'allowlisted source available (installTool policy applies)' };
  return { action: 'build', reason: 'no fitting tool: write a small original script, sandbox it, log it' };
}

/** Toolbox review: partition recorded tools into keep/watch/remove. */
export function reviewToolbox(tools = [], opts = {}) {
  const out = { keep: [], watch: [], remove: [] };
  for (const t of Array.isArray(tools) ? tools.slice(0, 500) : []) {
    const fate = toolFate(t, opts);
    out[fate.action].push({ name: typeof t?.name === 'string' ? t.name : 'unknown', reason: fate.reason });
  }
  return out;
}
