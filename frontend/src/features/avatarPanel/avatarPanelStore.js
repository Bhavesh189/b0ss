/*
  avatarPanelStore.js
  ---------------------------------------------------------------------------
  Tiny UI store for the avatar side panel (desktop) and the avatar bottom
  sheet (phones / small tablets).

  - `panelOpen` is a per-device layout preference, kept in localStorage
    (it is not synced: a wide monitor and a laptop can want different things).
  - `sheetOpen` is transient: the sheet opens from the avatar dock and
    closes on swipe down, backdrop tap or Escape.
*/
import { useSyncExternalStore } from 'react';

const KEY = 'b0ss.avatarPanelOpen';

function readPanelOpen() {
  try {
    return localStorage.getItem(KEY) !== 'false';
  } catch {
    return true;
  }
}

let state = { panelOpen: readPanelOpen(), sheetOpen: false };
const listeners = new Set();

function emit(next) {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
}

export function setAvatarPanelOpen(open) {
  try {
    localStorage.setItem(KEY, String(open));
  } catch {
    // Storage blocked: the choice still applies for this visit
  }
  emit({ panelOpen: open });
}

export function setAvatarSheetOpen(open) {
  emit({ sheetOpen: open });
}

const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useAvatarPanel() {
  return useSyncExternalStore(subscribe, () => state, () => state);
}
