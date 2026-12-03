/*
  Live sync across devices.

  One long-lived stream per tab (GET /events/stream) tells this device what
  the same account did elsewhere: hunts created / renamed / deleted, new
  messages, a hunt starting or finishing, settings changes. Components listen
  with onLiveEvent(); the connection itself is started once, after sign-in,
  by useLiveSyncConnection() in ChatsProvider.

  Reconnects with backoff and resumes after the last seq it saw. After a
  reconnect, and whenever the window regains focus, it emits { type: 'resync' }
  so screens refetch (cheap, and covers anything a sleeping laptop missed).
*/
import { useEffect } from 'react';
import { api } from './index';
import { setStreamUp } from './connectionStatus';

const listeners = new Set();

export function onLiveEvent(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(event) {
  listeners.forEach((listener) => {
    try {
      listener(event);
    } catch {
      // One broken listener must not stop the others
    }
  });
}

// Dev only (dropped from production builds): lets the layout sweep show live screens
if (import.meta.env?.DEV && typeof window !== 'undefined') window.__b0ssEmitLive = emit;

const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30000;
const FOCUS_RESYNC_GAP_MS = 5000;

export function useLiveSyncConnection(isSignedIn) {
  useEffect(() => {
    if (!isSignedIn) return undefined;
    let stopped = false;
    let controller = null;
    let lastSeq = null; // null = start from "now" (this tab just loaded fresh data)
    let backoff = MIN_BACKOFF_MS;
    let retryTimer = null;
    let connectedOnce = false;
    let lastResync = 0;

    const resync = () => {
      lastResync = Date.now();
      emit({ type: 'resync' });
    };

    const connect = async () => {
      if (stopped) return;
      controller = new AbortController();
      try {
        await api.sync.stream({ after: lastSeq }, {
          signal: controller.signal,
          onEvent(event) {
            if (typeof event.seq === 'number') lastSeq = Math.max(lastSeq ?? 0, event.seq);
            if (event.type === 'hello') {
              backoff = MIN_BACKOFF_MS;
              setStreamUp(true); // avatar status: back to normal ("Connected" briefly)
              if (connectedOnce) resync(); // back after a drop: catch up on screens
              connectedOnce = true;
              return;
            }
            if (event.type === 'resync') return resync();
            emit(event);
          },
        });
      } catch {
        // Network drop, server restart, sleep: retry below
      }
      if (stopped) return;
      setStreamUp(false); // avatar status: "Connecting…" (after a short grace)
      retryTimer = setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    };

    const onFocus = () => {
      if (document.visibilityState === 'hidden') return;
      if (Date.now() - lastResync > FOCUS_RESYNC_GAP_MS) resync();
    };
    const onOnline = () => {
      // Reconnect right away instead of waiting out the backoff
      backoff = MIN_BACKOFF_MS;
      controller?.abort();
    };

    connect();
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    window.addEventListener('online', onOnline);
    return () => {
      stopped = true;
      setStreamUp(true); // signed out: nothing to connect to
      clearTimeout(retryTimer);
      controller?.abort();
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
      window.removeEventListener('online', onOnline);
    };
  }, [isSignedIn]);
}
