/*
  huntSteps.js
  ---------------------------------------------------------------------------
  The avatar panel's step cards ("Recon on example.com", "Scanning ports" …),
  folded from the hunt's events. Pure, unit-tested (test/huntSteps.test.mjs).

  The server keeps every step in the hunt's own event log and rebuilds the
  list with exactly these rules (backend/src/services/huntSteps.js,
  GET /chats/:id/steps), so a reload shows the same history; live `status`
  events then extend it here.

    a labelled, non-idle `status` starts a step; the one before it is done
    the same label twice in a row is one step
    "Queued — position N" (action `queue`) rewrites the open queue card in
    place, so waiting in line is one card whose number counts down
    the first reply text of a turn adds "Writing the reply"
    `done` settles the open step as done, `error` as error (cancel: stopped)
    a message typed while B0SS replies (`folded`) joins the running turn
    `waiting` (paused on a card in the chat) ends the turn like `done`
    a step repeating an earlier finished one moves to the end (no duplicates)
*/

/**
 * Should the step list scroll to follow a new step? Never on load /
 * refresh / return (the restored history must leave the panel fixed at
 * the top — Bhavesh, 2026-12-17), never on a status change alone, and
 * never while the user is reading higher up. Only a genuinely new step
 * while the user is already near the bottom is followed.
 */
export function shouldFollowSteps() {
  // The panel never scrolls by itself — not on load, refresh, return, a
  // restored batch, or a live step (Bhavesh, 2026-12-17, after the
  // near-bottom follow still moved it on hard refresh: a short restored
  // list measured "near the bottom" after render and got followed).
  // Avatar, Call and Schedule stay put; the user scrolls when they want.
  return false;
}

export const REPLY_STEP = 'Writing the reply';
export const MAX_STEPS = 200;

export const emptySteps = (chatId = null) => ({ chatId, items: [], turn: 0, turnEnded: true, wroteReply: false, seq: 0 });

let localSeq = 0;

/** Server steps → model (after a reload). */
export function stepsFromServer(chatId, { items = [], running = false } = {}, lastSeq = 0) {
  const list = items.map((s) => ({ id: s.id, seq: s.seq ?? 0, turn: s.turn ?? 0, text: s.text, state: s.state, status: s.status, action: s.action ?? null, queue: s.queue ?? null }));
  const last = list.at(-1);
  return {
    chatId,
    items: list,
    turn: last?.turn ?? 0,
    turnEnded: !(running && last?.status === 'active'),
    wroteReply: last?.text === REPLY_STEP,
    seq: Math.max(lastSeq, ...list.map((s) => s.seq)),
  };
}

const settleOpen = (items, status) => {
  const last = items.at(-1);
  if (!last || last.status !== 'active') return items;
  return [...items.slice(0, -1), { ...last, status }];
};

/**
 * Applies one hunt event. Returns the same object when nothing changed.
 * Events with a `seq` at or below what is already folded are ignored, so a
 * replay after a reload never duplicates steps.
 */
export function reduceSteps(model, event) {
  if (!event?.type) return model;
  if (typeof event.seq === 'number') {
    if (event.seq <= model.seq) return model;
  }
  const seq = typeof event.seq === 'number' ? event.seq : model.seq;
  const at = { ...model, seq };

  const start = (text, state, action = null, queue = null) => {
    let next = at;
    if (next.turnEnded) next = { ...next, turn: next.turn + 1, turnEnded: false, wroteReply: false };
    const last = next.items.at(-1);
    if (last && last.status === 'active' && last.text === text) return next;
    if (last && last.status === 'active' && last.action === 'queue' && action === 'queue') {
      // The line moved: same card, new position
      return { ...next, items: [...next.items.slice(0, -1), { ...last, text, queue }] };
    }
    // A repeat of an earlier finished/stopped/failed step moves to the end (one card, never four)
    const items = settleOpen(next.items, 'done').filter((s) => !(s.text === text && s.status !== 'active'));
    const id = typeof event.seq === 'number' ? `s${event.seq}` : `l${++localSeq}`;
    const added = [...items, { id, seq: event.seq ?? 0, turn: next.turn, text, state: state ?? 'thinking', status: 'active', action, queue }];
    return { ...next, items: added.length > MAX_STEPS ? added.slice(-MAX_STEPS) : added };
  };

  switch (event.type) {
    case 'user_message':
      if (event.folded && !at.turnEnded) return at;
      return { ...at, items: settleOpen(at.items, 'done'), turn: at.turn + 1, turnEnded: false, wroteReply: false };
    case 'status': {
      const text = typeof event.label === 'string' ? event.label.replace(/\s+/g, ' ').trim() : '';
      if (!text || !event.state || event.state === 'idle') return at === model ? model : at;
      return start(text, event.state, event.action ?? null, event.action === 'queue' ? event.queue ?? null : null);
    }
    case 'delta':
      if (at.wroteReply || at.turnEnded) return at;
      return { ...start(REPLY_STEP, 'writing'), wroteReply: true };
    case 'done':
    case 'waiting':
      return { ...at, items: settleOpen(at.items, 'done'), turnEnded: true };
    case 'error':
      return { ...at, items: settleOpen(at.items, event.error?.code === 'cancelled' ? 'stopped' : 'error'), turnEnded: true };
    default:
      return model;
  }
}

/** The stream ended without a done/error event (network, local abort). */
export function settleSteps(model, failed = false) {
  if (model.turnEnded) return model;
  return { ...model, items: settleOpen(model.items, failed ? 'error' : 'done'), turnEnded: true };
}

/**
 * What the panel shows: only the latest turn of THIS hunt (the newest thing
 * B0SS did), and each step once. Older turns stay in the log (the agent can
 * read them with hunt_steps) but no longer pile up beside the avatar.
 */
export function visibleSteps(items = []) {
  if (!items.length) return items;
  const latest = items.at(-1).turn;
  const mine = items.filter((s) => s.turn === latest);
  const seen = new Set();
  const out = [];
  for (let i = mine.length - 1; i >= 0; i -= 1) {
    const key = mine[i].text;
    if (seen.has(key)) continue; // keep the newest copy of a repeated step
    seen.add(key);
    out.unshift(mine[i]);
  }
  return out;
}
