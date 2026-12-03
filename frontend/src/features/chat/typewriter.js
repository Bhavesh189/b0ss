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
  return { pos: next, shown: cut };
}

/** True when the user prefers reduced motion (no typing animation at all). */
export function prefersReducedMotion() {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

/**
 * @param {string} text the reply (grows while streaming)
 * @param {boolean} animate type it out (live reply) or show it at once (history)
 * @returns {{ text: string, isTyping: boolean }}
 */
export function useTypewriter(text, animate) {
  const full = String(text ?? '');
  // Decided once per bubble: a message from history never starts typing later
  const animated = useRef(null);
  if (animated.current === null) animated.current = Boolean(animate) && !prefersReducedMotion();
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
  }, [full]);

  const visible = Math.min(shown, full.length);
  return { text: visible >= full.length ? full : full.slice(0, visible), isTyping: visible < full.length };
}
