/*
  Polling that respects the tab: a hidden tab does no network work
  (battery/data on phones, load on the 1 GB server), and returning to
  the tab refreshes at once instead of waiting out the interval.
  Returns the cleanup function for useEffect.

  One run at a time: a slow response (weak phone network, busy server)
  must not let interval ticks pile up overlapping requests whose replies
  can land out of order and show stale data last. Ticks that arrive
  while a run is in flight are dropped, not queued — the next tick after
  it settles refreshes again. A run that throws or rejects is swallowed
  here: polling is background refresh, the caller owns its error state,
  and an unhandled rejection every interval helps no one. (Callers go
  through the HTTP client, whose timeouts guarantee a run settles.)
*/
export function pollWhenVisible(fn, ms, {
  doc = typeof document !== 'undefined' ? document : null,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  let stopped = false;
  let inFlight = false;
  const tick = () => {
    if (stopped || inFlight) return;
    if (doc && doc.visibilityState !== 'visible') return;
    let result;
    try {
      result = fn();
    } catch {
      return; // sync failure: next tick retries
    }
    if (result && typeof result.then === 'function') {
      inFlight = true;
      Promise.resolve(result).then(
        () => { inFlight = false; },
        () => { inFlight = false; },
      );
    }
  };
  const id = setIntervalFn(tick, ms);
  doc?.addEventListener?.('visibilitychange', tick);
  return () => {
    stopped = true;
    clearIntervalFn(id);
    doc?.removeEventListener?.('visibilitychange', tick);
  };
}
