/*
  Polling that respects the tab: a hidden tab does no network work
  (battery/data on phones, load on the 1 GB server), and returning to
  the tab refreshes at once instead of waiting out the interval.
  Returns the cleanup function for useEffect.
*/
export function pollWhenVisible(fn, ms, {
  doc = typeof document !== 'undefined' ? document : null,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  const tick = () => {
    if (!doc || doc.visibilityState === 'visible') fn();
  };
  const id = setIntervalFn(tick, ms);
  doc?.addEventListener?.('visibilitychange', tick);
  return () => {
    clearIntervalFn(id);
    doc?.removeEventListener?.('visibilitychange', tick);
  };
}
