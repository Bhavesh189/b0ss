import { useSyncExternalStore } from 'react';

// True while the media query matches; updates on resize / rotation
export function useMediaQuery(query) {
  return useSyncExternalStore(
    (onChange) => {
      const list = window.matchMedia?.(query);
      list?.addEventListener?.('change', onChange);
      return () => list?.removeEventListener?.('change', onChange);
    },
    () => Boolean(window.matchMedia?.(query).matches),
    () => false,
  );
}
