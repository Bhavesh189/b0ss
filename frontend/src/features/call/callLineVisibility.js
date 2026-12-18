/*
  callLineVisibility.js
  ---------------------------------------------------------------------------
  Which saved/transcript lines stay visible while B0SS's current line types
  live on the call screen. Pure (unit-tested in test/callLineVisibility.test.mjs).

  Only the CURRENT line's own saved copy is hidden while it types — the live
  typed line at the end of the chat is showing it. Every earlier reply stays
  visible, even one that was live-typed earlier in the call and even one
  whose text happens to be identical to (or a prefix of) the current line:
  hiding those made previous replies vanish for the whole next turn
  (callfix-v2 regression). When the current line finishes, its saved copy
  reappears with animate:false (the caller stills live-typed messages), so
  it shows statically and never re-types.
*/

/** One text extends the other (first sentence vs the whole reply). */
const prefixRelated = (a, b) => {
  const x = String(a ?? '').trim();
  const y = String(b ?? '').trim();
  return Boolean(x && y && (x === y || x.startsWith(y) || y.startsWith(x)));
};

/**
 * The index of the ONE line that is the current live line's saved copy, or
 * -1. Matched by lineId when both sides have one; with no lineId to match
 * on, only the LATEST assistant line may be the current line's copy, and
 * only when its text is prefix-related to what is typing now — an identical
 * earlier reply is a different reply and stays.
 *
 * @param {Array<{role:string, content?:string, text?:string, lineId?:string|null}>} lines
 * @param {{text:string, lineId?:string|null}|null} current  the line typing now
 */
export function currentLineCopyIndex(lines, current) {
  if (!current?.text) return -1;
  const list = Array.isArray(lines) ? lines : [];
  if (current.lineId) {
    const byId = list.findIndex((m) => m.role === 'assistant' && m.lineId === current.lineId);
    if (byId !== -1) return byId;
    // No copy carries the id (an older caption without one): fall through
    // to the latest-line prefix check below.
  }
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (m.role !== 'assistant') continue;
    // The latest assistant line is the only candidate; if it carries a
    // lineId of its own it is some other (finished) line, not this copy.
    if (m.lineId) return -1;
    return prefixRelated(m.content ?? m.text, current.text) ? i : -1;
  }
  return -1;
}

/** Lines with only the current line's saved copy removed (see above). */
export function visibleCallLines(lines, current) {
  const hide = currentLineCopyIndex(lines, current);
  if (hide === -1) return lines;
  return lines.filter((_, i) => i !== hide);
}


/**
 * Where the live spoken line sits among the saved lines, chronologically.
 * The saved copy's position in the list is the reply's true slot: lines
 * before it go above the live line, lines after it (the user's next
 * message, saved while the reply is still in its end-grace hold) go
 * BELOW it. Rendering every saved line above the live area put that next
 * message above B0SS's previous reply (Bhavesh, 2026-12-17).
 * Returns { before, after } with the copy itself removed (the live line
 * is showing it); with no copy saved yet everything stays above.
 */
export function splitCallLines(lines, current) {
  const list = Array.isArray(lines) ? lines : [];
  const hide = currentLineCopyIndex(list, current);
  if (hide !== -1) return { before: list.slice(0, hide), after: list.slice(hide + 1) };
  // No saved copy yet (the reply is still being made/spoken and saves
  // only once its audio is sent): the live line's wall-clock start is
  // its slot. A user message saved after that moment is the NEXT turn
  // and goes below the live line — rendering it above was Bhavesh's
  // "mera message uske message ke upar send ho raha hai" (2026-12-18),
  // which happened exactly while a long reply's rest was still coming.
  const wallAt = Number(current?.wallAt);
  if (Number.isFinite(wallAt) && wallAt > 0) {
    const at = list.findIndex((m) => {
      const t = Date.parse(m?.createdAt ?? '');
      return m?.role === 'user' && Number.isFinite(t) && t > wallAt;
    });
    if (at !== -1) return { before: list.slice(0, at), after: list.slice(at) };
  }
  return { before: list, after: [] };
}
