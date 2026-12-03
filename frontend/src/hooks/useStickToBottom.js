import { useCallback, useEffect, useRef, useState } from 'react';
import { LIMITS } from '../config/app';

/*
  Keeps a scroll container pinned to the bottom while new content arrives
  (new messages, or a reply typing itself out), unless the user has scrolled
  up to read. Returns a ref for the container,
  whether we're at the bottom, and a scrollToBottom() for the jump button.
*/
export function useStickToBottom(contentKey) {
  const containerRef = useRef(null);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const isAtBottomRef = useRef(true);

  const scrollToBottom = useCallback((behavior = 'smooth') => {
    const node = containerRef.current;
    if (node) node.scrollTo({ top: node.scrollHeight, behavior });
  }, []);

  useEffect(() => {
    const node = containerRef.current;
    if (!node) return undefined;
    let lastTop = node.scrollTop;
    const handleScroll = () => {
      const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
      // Only the user scrolling UP unpins. The list getting shorter (cards
      // docking above the input) also grows `distance` but must keep it pinned.
      const atBottom = distance < LIMITS.autoScrollThreshold || (isAtBottomRef.current && node.scrollTop >= lastTop);
      lastTop = node.scrollTop;
      isAtBottomRef.current = atBottom;
      setIsAtBottom(atBottom);
    };
    node.addEventListener('scroll', handleScroll, { passive: true });
    return () => node.removeEventListener('scroll', handleScroll);
  }, []);

  useEffect(() => {
    if (isAtBottomRef.current) scrollToBottom('auto');
  }, [contentKey, scrollToBottom]);

  // Content can also grow without a new key (a reply typing itself out, an
  // image loading): follow it while the user is at the bottom, never when
  // they have scrolled up to read.
  useEffect(() => {
    const node = containerRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return undefined;
    const follow = () => {
      if (isAtBottomRef.current) node.scrollTop = node.scrollHeight;
    };
    const resize = new ResizeObserver(follow);
    const watchChildren = () => {
      resize.disconnect();
      // The list itself too: when the cards/input area under it grows or
      // shrinks (a card dismissed), stay pinned so nothing hides behind it
      resize.observe(node);
      for (const child of node.children) resize.observe(child);
    };
    watchChildren();
    const mutations = new MutationObserver(watchChildren);
    mutations.observe(node, { childList: true });
    return () => {
      resize.disconnect();
      mutations.disconnect();
    };
  }, []);

  return { containerRef, isAtBottom, scrollToBottom };
}
