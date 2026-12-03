import { useEffect } from 'react';

/**
 * Locks the page itself while the app shell (sidebar + main + avatar panel)
 * is on screen: only inner lists (the chat, the step list, normal pages'
 * content area) may scroll.
 *
 * Why a hook and not CSS alone: `overflow: hidden` still lets the browser
 * scroll a box from code. Focusing the composer, "type anywhere", text
 * selection drags, find-in-page, scrollIntoView on a card and scroll
 * chaining from a list that hit its end can all nudge #root or an app
 * wrapper. That shows up as the whole page (input box and avatar panel
 * included) sliding up with blank space underneath. So:
 *   1. `html.is-app-shell` switches #root from scrollable to clipped (CSS).
 *   2. Any scroll that still lands on one of the shell boxes is put back to 0.
 * Sign-in and legal pages render outside the shell and keep normal scrolling.
 */
const SHELL_BOXES = [
  '#root',
  '.app-layout',
  '.app-layout__main',
  '.app-layout__content--chat',
  '.chat-page',
  '.avatar-panel',
];

function isShellBox(node) {
  if (node === document || node === document.documentElement || node === document.body) return true;
  return node instanceof Element && SHELL_BOXES.some((sel) => node.matches(sel));
}

function reset(node) {
  const el = node === document ? document.scrollingElement || document.documentElement : node;
  if (el && (el.scrollTop !== 0 || el.scrollLeft !== 0)) {
    el.scrollTop = 0;
    el.scrollLeft = 0;
  }
}

export function usePageScrollLock() {
  useEffect(() => {
    const html = document.documentElement;
    html.classList.add('is-app-shell');
    // `scroll` does not bubble, so listen in the capture phase to see every box
    const onScroll = (event) => {
      if (isShellBox(event.target)) reset(event.target);
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    // Something may already have shifted before we mounted (e.g. restored scroll)
    [document, ...SHELL_BOXES.flatMap((sel) => [...document.querySelectorAll(sel)])].forEach(reset);
    return () => {
      html.classList.remove('is-app-shell');
      document.removeEventListener('scroll', onScroll, { capture: true });
    };
  }, []);
}
