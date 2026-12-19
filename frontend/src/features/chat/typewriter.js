/*
  typewriter.js
  ---------------------------------------------------------------------------
  B0SS's replies type themselves out (like ChatGPT / Muse) instead of the
  whole text popping in at once.

  - revealStep(): pure maths (unit-tested in test/typewriter.test.mjs). Given
    how much is shown, the full text so far and the frame time, it returns the
    new number of characters to show. Speed adapts to what is left, so a
    short reply types at a natural pace and a long one still finishes within
    ~2.5 s. The cut is moved to the end of the current word, so half-words
    never flash on screen.
  - useTypewriter(): the React hook (requestAnimationFrame). It animates only
    replies that are written right now (streaming, or arrived live); messages
    loaded from history or after a reload show at once, and so does everything
    for users who asked their system for reduced motion.
*/
import { useEffect, useRef, useState } from 'react';
import { graphemeCut } from '../../utils/format.js';

export const MIN_CHARS_PER_SEC = 70; // natural typing pace for short replies
export const FINISH_WITHIN_MS = 2200; // a long reply is fully shown in ~2.2 s
const WORD_LOOKBACK = 16; // a word longer than this may be cut mid-way

/**
 * One animation frame. `pos` is the exact (fractional) reveal position, the
 * returned `shown` is that position moved back to the end of the last whole
 * word, so half-words never flash on screen.
 * Speed is based on the whole reply (it grows while streaming): short replies
 * type at a natural pace, long ones still finish in ~FINISH_WITHIN_MS.
 * @param {number} pos reveal position so far (from the previous frame)
 * @param {string} text the reply so far
 * @param {number} dtMs time since the last frame
 * @returns {{ pos: number, shown: number }}
 */
export function revealStep(pos, text, dtMs) {
  const full = String(text ?? '');
  const total = full.length;
  if (pos >= total) return { pos: total, shown: total };
  const perSec = Math.max(MIN_CHARS_PER_SEC, (total * 1000) / FINISH_WITHIN_MS);
  const dt = Math.min(Math.max(Number(dtMs) || 0, 0), 100); // a background tab must not dump the rest at once
  const next = Math.min(total, pos + (perSec * dt) / 1000);
  if (next >= total) return { pos: total, shown: total };
  let cut = Math.floor(next);
  // Back up to the last space / new line (keep the cut if the word is very long)
  const back = full.slice(Math.max(0, cut - WORD_LOOKBACK), cut + 1);
  const gap = Math.max(back.lastIndexOf(' '), back.lastIndexOf('\n'), back.lastIndexOf('\t'));
  if (gap !== -1) cut = Math.max(0, cut - WORD_LOOKBACK) + gap;
  else if (cut <= WORD_LOOKBACK) cut = 0; // still inside the very first word
  // A word longer than the lookback is cut mid-way; that cut must still
  // land on a grapheme boundary, or a flag/family emoji flashes as a
  // lone surrogate and a Devanagari akshar loses its matra mid-typing.
  return { pos: next, shown: graphemeCut(full, cut) };
}

/** True when the user prefers reduced motion (no typing animation at all). */
export function prefersReducedMotion() {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

/*
  Already revealed: a message that finished typing once (here, or live on a
  call in step with B0SS's voice) never types again — not when its temp id is
  swapped for the saved one, not when a list re-mounts it, not when the saved
  copy arrives after the spoken line. Keys: the bubble's stable key
  (clientKey ?? id) and the text itself (the call's spoken line has no id).
*/
const revealedKeys = new Set();
const revealedTexts = new Set();
const MAX_REVEALED = 500;
const textKey = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const remember = (set, value) => {
  if (!value) return;
  set.add(value);
  if (set.size > MAX_REVEALED) set.delete(set.values().next().value);
};
export function markRevealed({ key = null, text = null } = {}) {
  remember(revealedKeys, key);
  remember(revealedTexts, textKey(text));
}
export function isRevealed({ key = null, text = null } = {}) {
  return Boolean((key && revealedKeys.has(key)) || (text && revealedTexts.has(textKey(text))));
}

/**
 * @param {string} text the reply (grows while streaming)
 * @param {boolean} animate type it out (live reply) or show it at once (history)
 * @param {string|null} key stable id of the bubble (survives temp -> saved id)
 * @returns {{ text: string, isTyping: boolean }}
 */
export function useTypewriter(text, animate, key = null) {
  const full = String(text ?? '');
  // Decided per render, not latched at mount: a message that becomes
  // revealed while it is still animating (its live-typed call line arrived,
  // or the same reply was already typed live) stops at once and shows the
  // full text — a latched decision kept typing a reply the user had
  // already heard, then the saved copy typed it a second time.
  const revealed = isRevealed({ key, text: full });
  const shouldAnimate = Boolean(animate) && !prefersReducedMotion() && !revealed;
  const animated = useRef(null);
  if (animated.current === null) animated.current = shouldAnimate;
  if (!shouldAnimate && animated.current) animated.current = false;
  if (shouldAnimate && !animated.current && !revealed) animated.current = true;
  const posRef = useRef(animated.current ? 0 : full.length);
  const [shown, setShown] = useState(posRef.current);

  useEffect(() => {
    if (!animated.current) {
      posRef.current = full.length;
      setShown(full.length);
      return undefined;
    }
    if (posRef.current > full.length) posRef.current = full.length; // text was replaced (edit / retry)
    if (posRef.current >= full.length) {
      setShown(full.length);
      return undefined;
    }
    let frame = 0;
    let last = performance.now();
    const tick = (now) => {
      const step = revealStep(posRef.current, full, now - last);
      last = now;
      posRef.current = step.pos;
      setShown(step.shown); // same number -> React skips the render
      if (step.pos < full.length) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [full, shouldAnimate]);

  const visible = Math.min(shown, full.length);
  const done = visible >= full.length && full.length > 0;
  useEffect(() => {
    if (done) markRevealed({ key, text: full });
  }, [done, key, full]);
  return { text: visible >= full.length ? full : full.slice(0, visible), isTyping: visible < full.length };
}
