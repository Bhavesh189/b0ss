/*
  Reply to a message: pure helpers (no React, no DOM) so they can be tested
  with node:test.

  - quoteSnippet: the one-line text shown in a quote. The server stores its
    own snippet from the real message (it never trusts ours); this one is only
    for what is on screen before the server answers.
  - swipe helpers: on a phone, swiping a message to the right replies to it.
    The bubble follows the finger with some resistance and the reply fires
    once it was pulled past SWIPE_REPLY_PX.
*/

import { truncateText } from '../../utils/format.js';

/** Same limit as the server (REPLY_SNIPPET_CHARS). */
export const REPLY_SNIPPET_CHARS = 160;

/** Whitespace collapsed to one line, cut to `max` characters with an ellipsis. */
export function quoteSnippet(text, max = REPLY_SNIPPET_CHARS) {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  // Grapheme-safe: the cut must not split a flag emoji or a Devanagari
  // akshar and leave � / a matra-less letter in the quote.
  return truncateText(line, max);
}

/** The quote a new reply carries (shown above the composer, then on the sent message). */
export function quoteOf(message) {
  return { messageId: message.id, role: message.role, snippet: quoteSnippet(message.content) };
}

/** Only messages the server has saved can be quoted (temporary client ids cannot). */
export const canQuote = (message) => Boolean(message) && /^msg_/.test(String(message.id)) && !message.isStreaming && !message.error;

/** How far (px) the bubble must be pulled right before letting go replies. */
export const SWIPE_REPLY_PX = 64;
/** The bubble never moves further than this. */
export const SWIPE_MAX_PX = 88;
/** Movement before we decide the gesture is a swipe (and not a scroll). */
export const SWIPE_LOCK_PX = 10;

/**
 * Decides what a touch move is, from the distance since the finger went down.
 * 'swipe' = mostly to the right; 'scroll' = mostly vertical or to the left;
 * 'undecided' = too small to tell yet.
 */
export function swipeIntent(dx, dy) {
  if (Math.hypot(dx, dy) < SWIPE_LOCK_PX) return 'undecided';
  return dx > 0 && Math.abs(dx) > Math.abs(dy) * 1.5 ? 'swipe' : 'scroll';
}

/** Where the bubble sits for a finger `dx` px to the right (rubber-band past the threshold). */
export function swipeOffset(dx) {
  if (dx <= 0) return 0;
  if (dx <= SWIPE_REPLY_PX) return dx;
  return Math.min(SWIPE_MAX_PX, SWIPE_REPLY_PX + (dx - SWIPE_REPLY_PX) * 0.35);
}

/** Letting go at `dx` replies? */
export const isReplySwipe = (dx) => dx >= SWIPE_REPLY_PX;
