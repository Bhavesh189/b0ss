/*
  preRoll.js — interruption pre-roll ring buffer.
  ---------------------------------------------------------------------------
  While B0SS speaks, mic chunks used to be discarded, and the recorder
  restart after barge-in threw away the recording that held the user's
  interrupting words: he had to repeat himself. Now the last ~2.5 s of
  recorder chunks are always kept in this ring; on barge-in they are
  flushed to the server (which prepends them to the next utterance),
  so the words spoken before the detector fired are not lost.
  Pure, unit-tested in test/callSim.test.mjs.
*/
export function createPreRoll({ maxChunks = 10, maxMs = 2500 } = {}) {
  let chunks = []; // { data, at }
  return {
    push(data, at = Date.now(), sent = false) {
      if (!data) return;
      chunks.push({ data, at, sent });
      while (chunks.length > maxChunks) chunks.shift();
      while (chunks.length > 1 && at - chunks[0].at > maxMs) chunks.shift();
    },
    /**
     * Unsent chunks from the last `sinceMs`, oldest first; clears the
     * ring. Already-sent chunks are never re-sent (duplicated audio
     * would garble the transcript).
     */
    flush(sinceMs = maxMs, now = Date.now(), exclude = null) {
      const out = chunks.filter((c) => !c.sent && c.data !== exclude && now - c.at <= sinceMs).map((c) => c.data);
      chunks = [];
      return out;
    },
    clear() {
      chunks = [];
    },
    get size() {
      return chunks.length;
    },
  };
}
