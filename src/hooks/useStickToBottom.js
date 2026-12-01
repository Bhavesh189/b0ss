import { useCallback, useEffect, useRef, useState } from 'react';
import { LIMITS } from '../config/app';

/*
  Keeps a scroll container pinned to the bottom while new content arrives,
  unless the user has scrolled up to read. Returns a ref for the container,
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
    const handleScroll = () => {
      const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
      const atBottom = distance < LIMITS.autoScrollThreshold;
      isAtBottomRef.current = atBottom;
      setIsAtBottom(atBottom);
    };
    node.addEventListener('scroll', handleScroll, { passive: true });
    return () => node.removeEventListener('scroll', handleScroll);
  }, []);

  useEffect(() => {
    if (isAtBottomRef.current) scrollToBottom('auto');
  }, [contentKey, scrollToBottom]);

  return { containerRef, isAtBottom, scrollToBottom };
}
