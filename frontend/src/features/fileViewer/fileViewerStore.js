/*
  fileViewerStore.js
  ---------------------------------------------------------------------------
  Tiny UI store for the in-chat file viewer: which workspace file is open.

    openFileViewer({ path, name, mimeType, size })   // from a file chip
    closeFileViewer()
    const { file } = useFileViewer();

  Layout (desktop slide-in on the left, the avatar panel stepping aside, full
  screen on phones) is handled by FileViewerHost; this store only holds state.
*/
import { useSyncExternalStore } from 'react';

/** Same breakpoint as the avatar side panel (AppLayout PANEL_QUERY). */
export const VIEWER_DESKTOP_QUERY = '(min-width: 1100px)';

let state = { file: null };
const listeners = new Set();

function emit(next) {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
}

/** Opens a workspace file. Only workspace-relative paths (from a chip) are accepted. */
export function openFileViewer(file) {
  if (!file?.path || /^([/\\~]|[A-Za-z]:)/.test(file.path)) return;
  emit({ file: { path: file.path, name: file.name || file.path.split('/').pop(), mimeType: file.mimeType || '', size: file.size } });
}

export function closeFileViewer() {
  if (state.file) emit({ file: null });
}

const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useFileViewer() {
  return useSyncExternalStore(subscribe, () => state, () => state);
}

// Dev only (dropped from production builds): lets the layout sweep open the viewer
if (import.meta.env?.DEV && typeof window !== 'undefined') window.__b0ssOpenFile = openFileViewer;
