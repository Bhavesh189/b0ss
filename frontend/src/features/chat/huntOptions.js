// Cycle 25 (held frontend): pure helpers for the hunt options panel.
// The server derives availableActions from recorded hunt state; the UI
// only renders them — it never invents an action or a completion claim.

export function groupActions(actions = []) {
  const available = [];
  const unavailable = [];
  for (const action of actions ?? []) {
    if (!action?.id || !action?.label) continue;
    (action.available ? available : unavailable).push(action);
  }
  return { available, unavailable };
}

// Actions the panel can run with one tap (no extra input needed).
// Returns the request body, or null when the action needs a form
// (lead reason, scope hosts, platform pick) handled elsewhere.
export function simpleActionBody(action) {
  switch (action?.id) {
    case 'pause-hunt':
    case 'resume-hunt':
    case 'stop-hunt':
    case 'retry-blocked':
    case 'export-report-bundle':
    case 'retranslate-stale':
    case 'report-language-reset':
    case 'apply-scope-next':
    case 'avatar-reset':
      return {};
    case 'reoffer-connect':
      return action.platforms?.length === 1 ? { platform: action.platforms[0] } : null;
    case 'reopen-vault':
      return {};
    default:
      return null;
  }
}

export function findingActions(action) {
  if (!['rerun-blind', 'rerecord-media'].includes(action?.id)) return [];
  return (action.findingIds ?? []).map((findingId) => ({ findingId, body: { findingId } }));
}

export function recoverySummary(recovery) {
  const items = recovery?.items ?? [];
  return {
    quarantined: recovery?.quarantined ?? items.length,
    restorable: items.filter((i) => i.restorable).length,
    needsDiscard: items.filter((i) => !i.restorable).length,
  };
}
