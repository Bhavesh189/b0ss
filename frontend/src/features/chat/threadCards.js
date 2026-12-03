/*
  Connect <platform> / Secure Vault cards.
  - Waiting for the user (pending): docked ABOVE the input box, exactly one
    per platform (or per vault secret), with Connect / Ignore. Never copies.
  - Answered (connected / ignored / saved): ONE small line of history per
    platform (the newest answer), where it happened; none while the same
    platform is asked again in the dock.
  The server keeps one open card per platform per hunt and tells the agent
  which cards are on screen; splitCards is the client-side safety net.
  Pure helpers so they can be unit-tested without React.
*/

/** Kinds drawn in the thread; plain Approve/Deny cards stay above the composer. */
export const THREAD_CARD_KINDS = new Set(['connect', 'vault']);

/**
 * The cards to show in a hunt: connect/vault cards in any state except
 * `superseded` (a duplicate B0SS cleaned up), one per id, oldest first.
 */
export function threadCards(approvals = []) {
  const byId = new Map();
  for (const approval of approvals) {
    if (!approval?.id || !THREAD_CARD_KINDS.has(approval.kind)) continue;
    byId.set(approval.id, { ...byId.get(approval.id), ...approval });
  }
  return [...byId.values()]
    .filter((card) => card.status !== 'superseded')
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

/**
 * Puts each card row right after the last message written before the card
 * (by time). Rows are the output of groupMessages: { type: 'day' | 'message' }.
 * Cards older than every message go first; newer ones go last.
 */
export function placeCards(rows, cards) {
  if (!cards.length) return rows;
  const out = [...rows];
  for (const card of cards) {
    const at = Date.parse(card.createdAt) || 0;
    let insertAfter = -1;
    out.forEach((row, index) => {
      if (row.type === 'message' && (Date.parse(row.message.createdAt) || 0) <= at) insertAfter = index;
      if (row.type === 'card' && (Date.parse(row.card.createdAt) || 0) <= at) insertAfter = index;
    });
    out.splice(insertAfter + 1, 0, { type: 'card', key: `card-${card.id}`, card });
  }
  return out;
}

/** One key per thing a card asks for: a platform to connect, or one vault secret. */
const cardKey = (card) => `${card.kind}:${String(card.platform ?? card.secretName ?? card.name ?? card.id).toLowerCase()}`;

/**
 * Splits thread cards into { docked, inThread }: open cards above the input
 * (newest one per platform wins, so a duplicate can never show twice) and
 * answered ones in the history.
 */
export function splitCards(cards = []) {
  const open = new Map();
  const answered = new Map();
  for (const card of cards) {
    if ((card.status ?? 'pending') === 'pending') open.set(cardKey(card), card); // later (newer) replaces older
    else answered.set(cardKey(card), card); // only the newest answer per platform stays in history
  }
  // A platform asked again (open card in the dock) shows no older "Ignored" line too
  const inThread = [...answered.entries()].filter(([key]) => !open.has(key)).map(([, card]) => card);
  inThread.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  return { docked: [...open.values()], inThread };
}
