/*
  liveTurn.js — the user's own words, live, as a chat bubble on the call.
  ---------------------------------------------------------------------------
  Bhavesh, 2026-12-03: while you speak, what you are saying shows as YOUR
  message (your bubble, your icon), faded, growing from the first word to the
  current one. When the turn ends the same bubble turns solid like a sent
  message, and once the hunt has saved that message the saved one simply
  takes its place (no second bubble, no jump).

  State: null, or { text, status: 'listening' | 'speaking' | 'sent', at, seq? }
    seq is the call-wide order of this turn (shared with B0SS's spoken
    lines, assigned by useCallSession): the live area draws the user's
    bubble and B0SS's line in seq order, so a new utterance after B0SS
    replied lands BELOW that reply, never above it (Bhavesh, 2026-12-17:
    his new message appeared above B0SS's previous reply because the live
    area always drew the user bubble first while the finished line was
    still in its end-grace hold).
    listening  the mic hears you but no words are written yet ("…")
    speaking   live words (browser recogniser, or Whisper's text just before
               it is sent)
    sent       the turn ended (server confirmed it); waiting for the saved copy
  Pure functions (tested in test/liveTurn.test.mjs).
*/

export const LISTENING = '…';
/** A "listening…" bubble that never gets words (noise, a cough) goes away. */
export const LISTENING_TIMEOUT_MS = 12000;
/** A sent bubble whose saved copy never shows up (no hunt) goes away. */
export const SENT_TIMEOUT_MS = 15000;
/**
 * A new turn's first words arrive at least a silence gap after the previous
 * turn's last words (the server's final caption for the old turn is still on
 * its way: STT runs after end-of-turn). Interims inside one turn arrive in
 * quick succession, so a shorter guess arriving after this gap is a NEW
 * turn, not a revision of the old one - the old words must not linger.
 * (Live call, 2026-12-07: the bubble kept showing the previous utterance.)
 */
export const NEW_TURN_GAP_MS = 2000;

/**
 * Next state for one user caption from the call.
 * @param {object|null} state
 * @param {{ text?: string, final?: boolean }} caption
 * @param {number} now
 */
export function nextLiveTurn(state, caption, now, seq = null) {
  const text = String(caption?.text ?? '').trim();
  // seq of the turn this caption belongs to: a caption that continues the
  // turn on screen keeps its seq; one that starts a new turn takes the
  // caller's next seq. Only carried when a seq was supplied, so older
  // callers/tests see the exact same state shape as before.
  const withSeq = (next, isNewTurn) => {
    const value = isNewTurn ? seq : (state?.seq ?? seq);
    return value == null ? next : { ...next, seq: value };
  };
  if (caption?.final === false) {
    if (!text) return state?.status === 'sent' ? state : null; // heard nothing usable
    // A new turn after a pause: the previous turn's words are done, even
    // though its final caption has not arrived yet. Within one turn the
    // recogniser's updates arrive in quick succession (see NEW_TURN_GAP_MS).
    // A turn already sent is finished: any interim after it is a new turn,
    // however soon it comes (he answers B0SS the moment it stops talking).
    const freshTurn = !state || state.status === 'sent' || now - state.at > NEW_TURN_GAP_MS;
    if (text === LISTENING) {
      // Words already on screen stay; a new turn starts as "listening…"
      if (state?.status === 'speaking' && !freshTurn) return state;
      if (state?.status === 'listening' && !freshTurn) return state;
      return withSeq({ text: LISTENING, status: 'listening', at: now }, true);
    }
    // Live words. A recogniser may revise its guess, but never drop to fewer
    // words than an earlier, longer guess that it simply extends - within
    // the same turn. A shorter guess after a pause is the next turn's first
    // words, not a revision: show them, not the previous utterance.
    const previous = state?.status === 'speaking' && !freshTurn ? state.text : '';
    const grown = previous && text.length < previous.length && previous.startsWith(text) ? previous : text;
    return withSeq({ text: grown, status: 'speaking', at: now }, freshTurn);
  }
  if (!text) return null;
  // A final caption for the turn on screen keeps its seq; a final that
  // arrives with no live turn (or after a different sent turn) is a new one.
  const isNewTurn = !state || (state.status === 'sent' && state.text !== text);
  return withSeq({ text, status: 'sent', at: now }, isNewTurn);
}

/**
 * Display order of the two live lines (the user's bubble, B0SS's spoken
 * line), oldest first: ['turn', 'speech'] or ['speech', 'turn'].
 * Seq decides when both carry one. Without seqs, a sent bubble is the
 * turn B0SS is answering (above its reply), while a listening/speaking
 * bubble next to a spoken line is the user talking again (below it).
 */
export function liveLineOrder(turn, speech) {
  if (!turn) return speech ? ['speech'] : [];
  if (!speech) return ['turn'];
  if (Number.isFinite(turn.seq) && Number.isFinite(speech.seq)) {
    return turn.seq <= speech.seq ? ['turn', 'speech'] : ['speech', 'turn'];
  }
  return turn.status === 'sent' ? ['turn', 'speech'] : ['speech', 'turn'];
}

/** Drops bubbles that timed out. */
export function expireLiveTurn(state, now) {
  if (!state) return null;
  if (state.status === 'listening' && now - state.at > LISTENING_TIMEOUT_MS) return null;
  if (state.status === 'sent' && now - state.at > SENT_TIMEOUT_MS) return null;
  return state;
}

/**
 * Should the live bubble still be drawn, given the messages already shown?
 * A sent bubble hides once the last user message shown is its saved copy.
 * The copy may be worded differently than the live bubble (Whisper's final
 * text vs the browser recogniser's live words), so exact wording is not the
 * test: a user message created at/after the bubble went sent IS the copy,
 * whatever it says. An older message with the same words ("haan" said twice)
 * is not the copy.
 * @param {object|null} state
 * @param {{ role: string, content?: string, text?: string }[]} shown
 */
export function showLiveTurn(state, shown = []) {
  if (!state) return false;
  if (state.status !== 'sent') return true;
  const lastUser = [...shown].reverse().find((m) => m.role === 'user');
  const words = (m) => String(m?.content ?? m?.text ?? '').trim();
  const at = Date.parse(lastUser?.createdAt ?? '');
  const isRecent = Number.isNaN(at) || at >= state.at - 20000;
  if (lastUser && isRecent && words(lastUser) === state.text) return false;
  // The saved copy, created when (or just after) the bubble went sent: hide
  // even when Whisper worded it differently than the live bubble showed.
  if (lastUser && !Number.isNaN(at) && at >= state.at - 1000) return false;
  return true;
}
