/**
 * Capability registry — B0SS's self-knowledge (Bhavesh, 2026-12-18).
 *
 * "Uske paas poora access, poori jaankari honi chahiye infinity level:
 * schedule set kar de bole to khud soche — ye option mere paas hai to
 * laga dun, nahi hai to saaf bole abhi ye nahi hai."
 *
 * One registry, injected into the chat agent prompt AND the voice-call
 * prompt, so B0SS always knows what it can actually do to the user's
 * own account and never demands exact wording. Each entry names the
 * real tool/action that performs it; a test cross-checks every named
 * agent tool against buildTools() so this list cannot silently drift
 * from the code. Unknown feature => honest "not available" + closest.
 */

export const CAPABILITIES = Object.freeze([
  { id: 'avatar', label: 'Change / reset my avatar (describe it, upload an image, pick an option, back to default)', via: 'account_action avatar_reset/avatar_change/avatar_pick', keywords: ['avatar', 'avtar', 'dp', 'photo', 'picture', 'face', 'look', 'अवतार'] },
  { id: 'voice', label: 'Change my speaking voice (list device/server voices, save a pick)', via: 'list_device_voices + set_voice', keywords: ['voice', 'awaaz', 'awaz', 'sound', 'bolna'] },
  { id: 'settings', label: 'Change settings: theme/colour, font size, reply language, speaking style, notifications, proactive tips, sidebar', via: 'account_action settings_update', keywords: ['setting', 'settings', 'theme', 'dark', 'light', 'colour', 'color', 'font', 'language', 'bhasha', 'notification', 'style'] },
  { id: 'permissions', label: 'Change permission toggles: auto-run hunts, connectors, emails, require approval, active scanning', via: 'account_action permissions_update', keywords: ['permission', 'approval', 'scanning', 'toggle', 'allow'] },
  { id: 'profile', label: "Change the user's display name on their account", via: 'account_action profile_name', keywords: ['name', 'naam', 'profile'] },
  { id: 'schedule', label: 'Set/list/cancel schedules (recurring cron hunts) and one-time reminders', via: 'account_action schedule_set/schedule_list/schedule_cancel, create_schedule, set_reminder', keywords: ['schedule', 'reminder', 'remind', 'yaad', 'cron', 'daily', 'roz', 'time par'] },
  { id: 'goals', label: 'Create/list/update/complete/delete goals, optionally auto-starting a hunt when due', via: 'create_goal, list_goals, update_goal, complete_goal, account_action goal_delete', keywords: ['goal', 'target goal', 'lakshya'] },
  { id: 'hunts', label: 'Start a hunt from a program link, check hunt status, pause/resume/stop a hunt, read past hunts', via: 'verify_program, account_action hunt_status/hunt_stop/hunt_pause/hunt_resume, list_hunts, read_hunt', keywords: ['hunt', 'hack', 'scan', 'program', 'target', 'stop', 'pause', 'status'] },
  { id: 'armory', label: 'Armory: list programs, read scope, connect HackerOne/Bugcrowd via secure card, draft/submit reports (submission always needs user approval)', via: 'armory_status, list_programs, get_program_scope, request_platform_connect, draft_platform_report, submit_platform_report', keywords: ['armory', 'hackerone', 'bugcrowd', 'connect', 'program list', 'report submit'] },
  { id: 'library', label: 'Library/files: list, read, write, share workspace files and reports', via: 'list_library, list_dir, file_read, file_write, share_file, write_report', keywords: ['library', 'file', 'files', 'report file', 'download'] },
  { id: 'feed', label: 'Read the Feed (own posts, disclosed reports, public disclosures)', via: 'list_feed, check_disclosure', keywords: ['feed', 'disclosed', 'public report'] },
  { id: 'warroom', label: 'War Room attack graph: add nodes, link findings, propose chains', via: 'add_graph_node, link_findings, propose_chain', keywords: ['war room', 'graph', 'chain'] },
  { id: 'balance', label: 'Check token balance / free messages / access mode', via: 'account_action balance', keywords: ['balance', 'token', 'tokens', 'credits', 'kitna bacha', 'recharge'] },
  { id: 'memory', label: 'Remember/recall things about the user and past hunts', via: 'memory_search, remember, read_past_messages', keywords: ['remember', 'yaad rakh', 'memory', 'bhool'] },
  { id: 'internet', label: 'Search the public web and fetch in-scope pages/APIs; run sandboxed commands/scripts for hunting', via: 'web_search, http_fetch, browser_open, run_command, run_script', keywords: ['internet', 'web', 'search', 'google', 'online', 'website khol'] },
  { id: 'call', label: 'Ring the user (now, at a time, or on a finding/done event)', via: 'call_user', keywords: ['call me', 'call kar', 'phone kar', 'ring'] },
  { id: 'vault', label: 'Ask for logins/keys through a Secure Vault card (never in chat/voice)', via: 'request_vault_secret', keywords: ['password', 'api key', 'login', 'secret', 'vault', 'token de'] },
]);

/** Things B0SS honestly cannot do (yet) — say so, offer the closest. */
export const NOT_AVAILABLE = Object.freeze([
  { id: 'rename', label: 'Renaming B0SS — the name is always B0SS; only the avatar changes', keywords: ['rename', 'naam badal', 'name change', 'your name'], closest: 'avatar' },
  { id: 'delete-account', label: 'Deleting the account from chat/call (no self-serve delete yet)', keywords: ['delete account', 'account delete', 'account hata'], closest: 'settings' },
  { id: 'change-email', label: 'Changing the login email by voice/chat (needs password/Google in Settings)', keywords: ['email change', 'email badal'], closest: 'profile' },
  { id: 'phone-others', label: 'Phoning other people/businesses', keywords: ['call him', 'call her', 'usko call', 'phone number par call'], closest: 'call' },
  { id: 'pay', label: 'Paying/buying things or topping up balance itself (top-up is manual UPI in the app)', keywords: ['pay kar', 'payment kar', 'buy', 'kharid', 'top up kar de'], closest: 'balance' },
]);

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9\u0900-\u097F ]+/g, ' ').replace(/\s+/g, ' ').trim();

function score(query, entry) {
  const q = norm(query);
  if (!q) return 0;
  let best = 0;
  for (const kw of entry.keywords) {
    const k = norm(kw);
    if (q.includes(k)) best = Math.max(best, k.length + 10);
    else if (k.includes(q) && q.length >= 3) best = Math.max(best, q.length);
    else {
      // Misspellings: shared prefix of 4+ chars counts (avtar~avatar).
      for (const w of q.split(' ')) {
        let i = 0;
        while (i < Math.min(w.length, k.length) && w[i] === k[i]) i += 1;
        if (i >= 4) best = Math.max(best, i);
      }
    }
  }
  return best;
}

/**
 * Is this feature something B0SS can do? Fuzzy (misspellings, Hinglish).
 * Returns { available, capability, closest, note } — unknown means
 * honestly not available, with the nearest real options to offer.
 */
export function checkCapability(query) {
  const ranked = CAPABILITIES.map((c) => ({ c, s: score(query, c) })).sort((a, b) => b.s - a.s);
  const denied = NOT_AVAILABLE.map((c) => ({ c, s: score(query, c) })).sort((a, b) => b.s - a.s)[0];
  if (denied && denied.s >= 14 && denied.s >= (ranked[0]?.s ?? 0)) {
    const closest = CAPABILITIES.find((c) => c.id === denied.c.closest) ?? null;
    return { available: false, capability: null, closest: closest ? [closest] : [], note: denied.c.label };
  }
  if (ranked[0] && ranked[0].s >= 5) {
    return { available: true, capability: ranked[0].c, closest: ranked.slice(1, 3).filter((r) => r.s >= 5).map((r) => r.c), note: null };
  }
  return {
    available: false,
    capability: null,
    closest: ranked.slice(0, 3).filter((r) => r.s > 0).map((r) => r.c),
    note: 'No such feature in B0SS right now.',
  };
}

/** Prompt block: self-knowledge + fuzzy-intent + honesty rules. */
export function capabilityPromptBlock({ voice = false } = {}) {
  if (voice) {
    // Compact on calls: every prompt token is first-audio latency.
    return `FULL ACCOUNT ACCESS: you can act on the caller's own B0SS account yourself via account_action — avatar reset/change/pick, settings, permissions, profile name, balance, schedule/reminder set/list/cancel, goal delete, hunt status/pause/resume/stop, connect card, capability_check. Also: start hunts from program links, Armory/Library/Feed/War Room/goals/memory/web search exist in chat. Infer intent from misheard/misspelled Hinglish ("reset avtar kar de", "mera schedule set kar de") and just do it, then say done. Confirm only destructive things. Not available: renaming B0SS (avatar only), deleting account, changing login email, phoning others, paying/topping up — say so plainly and offer the closest. Unknown feature: capability_check, never pretend.`;
  }
  const lines = CAPABILITIES.map((c) => `- ${c.label} [${c.via}]`).join('\n');
  return [
    `YOUR FULL ACCESS + SELF-KNOWLEDGE: you have full access to THIS user's own B0SS account and can change things yourself — never tell them to go tap through Settings for something listed here, and never demand exact wording. Commands may be misspelled, half-said, Hinglish or Hindi ("reset avtar kar de", "mera schedule set kar de"): infer the intent and just do it with the tool, then report done in one line. Confirm first ONLY for destructive/irreversible things (deleting, stopping a running hunt, submitting a report). If they ask for something NOT in this list, think: is it here under another name? If truly not, say plainly it is not available in B0SS yet and offer the closest thing you CAN do — never pretend, never fake a result.`,
    `What you can do:\n${lines}`,
    `Not available: ${NOT_AVAILABLE.map((n) => n.label).join('; ')}.`,
    voice
      ? `On this call use the account_action tool for account changes (avatar reset/change, schedule/reminder, settings, balance, hunt stop/status). It acts on the caller's own account only.`
      : `Use the account_action tool for account changes (avatar, settings, permissions, profile name, schedule/reminder, balance, hunt pause/resume/stop/status). It acts on this user's own account only.`,
  ].join('\n');
}
