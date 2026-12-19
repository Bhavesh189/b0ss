/*
  avatarActions.js
  ---------------------------------------------------------------------------
  Turns "what the agent is doing" into "what the operator does".

  Every agent status / tool event resolves to a SCENE. A scene decides:
    - whether the computer is out (idle, listening and speaking stand free)
    - what plays on the computer screen
    - the operator's pose (hands on keys, hand to chin, palm up, key card…)
    - how fast he types

  Tool names come from the backend `status` events (`action` field). Unknown
  tools fall back to the coarse state (searching, recon, writing…), so a new
  backend tool never breaks the avatar.
*/

/** Scenes, keyed by name. `computer`: laptop out. `pose`: arm/hand set-up. */
export const SCENES = Object.assign(Object.create(null), {
  idle: { computer: false, pose: 'stand' },
  listening: { computer: false, pose: 'listen' },
  speaking: { computer: false, pose: 'talk' },
  think: { computer: true, pose: 'chin', typing: 0.35, rate: 6 },
  search: { computer: true, pose: 'type', typing: 0.9, rate: 12 },
  browse: { computer: true, pose: 'scroll', typing: 0.4, rate: 5 },
  recon: { computer: true, pose: 'type', typing: 0.8, rate: 10 },
  terminal: { computer: true, pose: 'type', typing: 1, rate: 19 },
  files: { computer: true, pose: 'type', typing: 0.6, rate: 9 },
  write: { computer: true, pose: 'type', typing: 0.95, rate: 14 },
  memory: { computer: true, pose: 'chin', typing: 0.3, rate: 5 },
  spawn: { computer: true, pose: 'type', typing: 0.7, rate: 11 },
  schedule: { computer: true, pose: 'type', typing: 0.5, rate: 8 },
  approval: { computer: true, pose: 'palm', typing: 0, rate: 0 },
  vault: { computer: true, pose: 'card', typing: 0, rate: 0 },
  // Outros: played once when work ends, then back to idle.
  done: { computer: true, pose: 'type', typing: 0, rate: 0 },
  error: { computer: true, pose: 'type', typing: 0, rate: 0 },
});

/** Backend tool name → scene. */
const TOOL_SCENES = Object.assign(Object.create(null), {
  web_search: 'search',
  http_fetch: 'browse',
  browser_open: 'browse',
  run_command: 'terminal',
  memory_search: 'memory',
  read_past_messages: 'memory',
  list_past_jobs: 'memory',
  task_list: 'think',
  task_update: 'think',
  file_read: 'files',
  file_write: 'files',
  list_dir: 'files',
  share_file: 'files',
  write_report: 'write',
  feed_post: 'write',
  reply: 'write',
  list_programs: 'recon',
  get_program_scope: 'recon',
  find_programs: 'recon',
  draft_platform_report: 'write',
  submit_platform_report: 'write',
  request_platform_connect: 'vault',
  request_approval: 'approval',
  request_vault_secret: 'vault',
  spawn_subagent: 'spawn',
  create_schedule: 'schedule',
  set_reminder: 'schedule',
  list_schedules: 'schedule',
  cancel_schedule: 'schedule',
  create_goal: 'schedule',
  done: 'done',
  error: 'error',
});

/** Coarse avatar state → scene (used when no tool name is known). */
const STATE_SCENES = Object.assign(Object.create(null), {
  idle: 'idle',
  listening: 'listening',
  speaking: 'speaking',
  thinking: 'think',
  searching: 'search',
  scanning: 'terminal',
  recon: 'recon',
  writing: 'write',
});

/** Resolve the scene name for a state + optional tool/action name. */
export function sceneFor(state, action) {
  const fromTool = action && TOOL_SCENES[action];
  // Talking and listening win over a stale tool name (calls).
  if (state === 'speaking' || state === 'listening') return state;
  if (fromTool && fromTool !== 'done' && fromTool !== 'error') return state === 'idle' ? 'idle' : fromTool;
  return STATE_SCENES[state] ?? 'idle';
}

/** Outro after work ends: 'done' (nod) or 'error' (head shake). */
export function outroFor(action) {
  return action === 'error' ? 'error' : 'done';
}

export const OUTRO_MS = Object.assign(Object.create(null), { done: 1300, error: 1700 });

/**
 * Tool steps that mean "a bug was found": the agent only writes a report or
 * a platform draft once it has a real finding. These trigger the avatar's
 * celebration (cap, gold chain, star-burst). `finding` is accepted too, so
 * the backend can send an explicit event later without a frontend change.
 */
const FINDING_ACTIONS = new Set(['finding', 'write_report', 'draft_platform_report', 'submit_platform_report']);

export function isFindingAction(action) {
  return Boolean(action) && FINDING_ACTIONS.has(action);
}
