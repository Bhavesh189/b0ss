/*
  Connection status for the avatar's status line (Bhavesh 2026-12-03 20:13):
  "Connecting…" while the device is offline or the live event stream to the
  server is reconnecting, a brief "Connected" when it is back, then the
  normal status again. Short blips (< GRACE_MS) never show, so a normal
  reconnect after sleep doesn't flash.

  Inputs: navigator.onLine (+ online/offline events) and liveSync.js, which
  calls setStreamUp(true|false) as the stream opens and drops.
*/
import { useSyncExternalStore } from 'react';

const GRACE_MS = 900; // a drop shorter than this is never shown
const CONNECTED_MS = 1600; // how long "Connected" stays before the normal line

let online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
let streamUp = true; // until the stream says otherwise (first load is not "connecting")
let phase = 'ok'; // 'ok' | 'connecting' | 'connected'
let graceTimer = null;
let connectedTimer = null;
const listeners = new Set();

function setPhase(next) {
  if (next === phase) return;
  phase = next;
  listeners.forEach((listener) => listener());
}

function update() {
  const down = !online || !streamUp;
  if (down) {
    clearTimeout(connectedTimer);
    if (phase === 'connecting' || graceTimer) return;
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (!online || !streamUp) setPhase('connecting');
    }, GRACE_MS);
    return;
  }
  clearTimeout(graceTimer);
  graceTimer = null;
  if (phase === 'connecting') {
    setPhase('connected');
    clearTimeout(connectedTimer);
    connectedTimer = setTimeout(() => setPhase('ok'), CONNECTED_MS);
  }
}

/** liveSync.js: the event stream opened (true) or dropped (false). */
export function setStreamUp(up) {
  streamUp = Boolean(up);
  update();
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    online = true;
    update();
  });
  window.addEventListener('offline', () => {
    online = false;
    update();
  });
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 'ok' | 'connecting' | 'connected' */
export function useConnectionPhase() {
  return useSyncExternalStore(subscribe, () => phase, () => 'ok');
}

/** Tests */
export function connectionPhase() {
  return phase;
}
