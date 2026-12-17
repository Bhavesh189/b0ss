/*
  composerDraftStore.js (Cycle 21)
  ---------------------------------------------------------------------------
  Tiny UI store for dropping text into the chat composer from elsewhere
  (the report viewer's "Change language" option drops
  "Change the language into " — Bhavesh's flow: the user finishes the
  sentence and sends it; nothing is sent for them).

    dropComposerDraft('Change the language into ')
    const draft = useComposerDraft();        // { text, seq } | null
    consumeComposerDraft(draft.seq);         // after the composer takes it

  A draft is consumed exactly once: remounting the chat never refills
  text the user already sent or deleted.
*/
import { useSyncExternalStore } from 'react';

let seq = 0;
let state = { draft: null };
const listeners = new Set();

function emit(next) {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
}

export function dropComposerDraft(text) {
  seq += 1;
  emit({ draft: { text: String(text ?? ''), seq } });
}

export function consumeComposerDraft(draftSeq) {
  if (state.draft?.seq === draftSeq) emit({ draft: null });
}

const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useComposerDraft() {
  return useSyncExternalStore(subscribe, () => state.draft, () => state.draft);
}
