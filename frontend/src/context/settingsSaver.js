/*
  Debounced settings saver, split out of SettingsContext so the timing
  rules are testable without React.

  Why it exists: changes used to live in a ref behind a 400 ms timer and
  nothing flushed them when the tab closed or hid — flip the theme and
  close the tab inside that window and the server never heard about it,
  so the next load (or another device) quietly reverted the change. The
  context now also flushes on pagehide / visibility-hidden with
  keepalive, so the request survives the page going away.

  Rules:
  - queue() coalesces rapid changes; the timer re-arms on every change.
  - flush() sends at most once per batch: a pagehide flush followed by
    the timer (or a second pagehide) never double-sends.
  - canSave() is read at flush time, not queue time, so a change queued
    while auth was still loading is saved once signed in — and dropped,
    not sent, if the flush happens signed out.
  - pendingKeys() covers queued AND in-flight keys, so a settings_changed
    echo from another device cannot overwrite a change this device has
    sent but the server has not confirmed yet.
  - A failed save reports through onError and frees the keys; it never
    throws back into the caller (pagehide handlers must not throw).
*/
export function createSettingsSaver({
  save,
  canSave = () => true,
  onError = () => {},
  delayMs = 400,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  let pending = {};
  let timer = null;
  const inFlight = new Set();
  let disposed = false;

  const stopTimer = () => {
    if (timer !== null) clearTimeoutFn(timer);
    timer = null;
  };

  const report = (error) => {
    try {
      onError(error);
    } catch {
      // A broken error handler must not break saving.
    }
  };

  function flush({ keepalive = false } = {}) {
    stopTimer();
    const changes = pending;
    pending = {};
    const keys = Object.keys(changes);
    if (keys.length === 0 || disposed) return false;
    if (!canSave()) return false; // signed out: local-only change, drop it
    keys.forEach((key) => inFlight.add(key));
    const settle = () => keys.forEach((key) => inFlight.delete(key));
    try {
      const result = save(changes, { keepalive });
      if (result && typeof result.then === 'function') {
        result.then(settle, (error) => {
          settle();
          report(error);
        });
      } else {
        settle();
      }
    } catch (error) {
      settle();
      report(error);
    }
    return true;
  }

  return {
    queue(key, value) {
      if (disposed) return;
      pending[key] = value;
      stopTimer();
      timer = setTimeoutFn(() => {
        timer = null;
        flush();
      }, delayMs);
    },
    flush,
    pendingKeys() {
      return [...new Set([...Object.keys(pending), ...inFlight])];
    },
    dispose() {
      disposed = true;
      stopTimer();
      pending = {};
    },
    get disposed() {
      return disposed;
    },
  };
}
