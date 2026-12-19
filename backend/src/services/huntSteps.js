/**
 * The step list beside the avatar ("Recon on example.com" ✓, "Scanning ports" …).
 *
 * Nothing new is stored: every step the agent takes is already a `status`
 * event in the hunt's durable event log (hunts/<chatId>/events.jsonl). This
 * module folds that log into cards, so the list survives a reload, another
 * device, a server restart and the agent itself can look back at it
 * (the `hunt_steps` tool).
 *
 * Rules (the frontend store follows the same ones for live events):
 *  - a labelled, non-idle `status` event starts a step; the step before it
 *    in the same turn is then done
 *  - the same label twice in a row is one step
 *  - "Queued — position N" updates (action `queue`) rewrite the open queue
 *    card in place instead of stacking a card per position
 *  - the first reply text of a turn adds "Writing the reply"
 *  - `done` settles the turn's open step as done, `error` as error
 *    (a cancelled hunt counts as stopped)
 *  - a turn with no end event yet is still running: its last step is active
 *  - a message typed while B0SS was replying (`folded`) joins the running
 *    turn: no new turn, no second "Thinking…"
 *  - `waiting` (paused on a card in the chat) ends the turn like `done`
 *  - no duplicates: a step whose text repeats an earlier finished one moves
 *    to the end instead of stacking a second card (so two "hi"s don't show
 *    "Thinking… / Writing the reply / Needs HackerOne connected" twice)
 */
import { readEvents } from '../storage/eventLog.js';

export const REPLY_STEP = 'Writing the reply';
export const MAX_STEPS = 200;

const MAX_STEP_TEXT = 300;
const MAX_STEP_TAG = 64;
const tag = (value) => (typeof value === 'string' && value ? value.slice(0, MAX_STEP_TAG) : null);

/** Folds raw hunt events into step cards, oldest first. */
export function stepsFromEvents(events, { max = MAX_STEPS } = {}) {
  const limit = Number.isFinite(max) && max >= 0 ? Math.floor(max) : MAX_STEPS;
  const steps = [];
  // Dedupe by text through a map + tombstones: scanning and splicing the
  // whole list per new label made a long hunt (tens of thousands of
  // status events in the log) block the event loop for seconds.
  const byText = new Map();
  const removed = new Set();
  let turn = 0;
  let open = null; // the active step of the current turn
  let wroteReply = false;
  let turnEnded = true;

  const settle = (status, at) => {
    if (!open) return;
    open.status = status;
    open.endedAt = at ?? null;
    open = null;
  };
  const start = (event, text, state, action, queue = null) => {
    if (turnEnded) {
      // a status without a user_message before it (scheduled run, old log)
      turn += 1;
      turnEnded = false;
      wroteReply = false;
    }
    if (open && open.text === text) return;
    if (open && open.action === 'queue' && action === 'queue') {
      // the line moved: same card, new position — and if that text was an
      // earlier finished card, it is still one card, never two
      if (byText.get(open.text) === open) byText.delete(open.text);
      const earlier = byText.get(text);
      if (earlier && earlier !== open) removed.add(earlier);
      open.text = text;
      open.queue = queue;
      byText.set(text, open);
      return;
    }
    settle('done', event.at);
    // a repeat of an earlier finished / stopped / failed step: one card, moved to the end
    const earlier = byText.get(text);
    if (earlier) removed.add(earlier);
    open = { id: `s${event.seq}`, seq: event.seq, turn, text, state: tag(state) ?? 'thinking', action: tag(action), status: 'active', startedAt: event.at ?? null, endedAt: null, ...(queue ? { queue } : {}) };
    steps.push(open);
    byText.set(text, open);
  };

  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object') continue; // torn/junk log line
    const data = event.data && typeof event.data === 'object' ? event.data : {};
    switch (event.type) {
      case 'user_message':
        if (data.folded && !turnEnded) break;
        settle('done', event.at);
        turn += 1;
        turnEnded = false;
        wroteReply = false;
        break;
      case 'status': {
        const text = typeof data.label === 'string' ? data.label.replace(/\s+/g, ' ').trim().slice(0, MAX_STEP_TEXT) : '';
        if (!text || typeof data.state !== 'string' || !data.state || data.state === 'idle') break;
        start(event, text, data.state, data.action, data.action === 'queue' ? data.queue ?? null : null);
        break;
      }
      case 'delta':
        if (!wroteReply && !turnEnded) {
          wroteReply = true;
          start(event, REPLY_STEP, 'writing', 'reply');
        }
        break;
      case 'done':
      case 'waiting':
        settle('done', event.at);
        turnEnded = true;
        break;
      case 'error':
        settle(data.error?.code === 'cancelled' ? 'stopped' : 'error', event.at);
        turnEnded = true;
        break;
      default:
        break;
    }
  }

  const live = removed.size ? steps.filter((s) => !removed.has(s)) : steps;
  return { items: limit === 0 ? [] : live.length > limit ? live.slice(-limit) : live, running: !turnEnded && turn > 0 };
}

/** Steps of one hunt (caller checks the hunt belongs to the user). */
export async function huntSteps(userId, chatId, opts) {
  const events = await readEvents(userId, chatId, 0).catch(() => []);
  return stepsFromEvents(events, opts);
}
