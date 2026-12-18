/*
  audioLine.js — when is a spoken line actually finished?
  ---------------------------------------------------------------------------
  A reply arrives in parts: the streamed first sentence, then the rest
  (a second speak() on the server, same lineId). The old protocol let a
  part declare itself `last`, so the client finished the line — playback
  ack, back to listening — while the rest was still synthesizing. The
  user spoke into that silence, the server marked the rest stale, and
  the reply was never fully spoken (Bhavesh, 2026-12-18: "poori line
  nahi bol raha, chhota sa part bolke band ho jata hai").

  Protocol now: parts never end a line. Only the server's `audio_end`
  frame for that lineId (sent after every part) closes it, and the line
  finishes when the playback queue has also drained. This tracker is the
  pure decision core, adversarially tested in test/callAdversarial.test.mjs.
*/
export function createAudioLineTracker() {
  let openLineId = null; // line whose parts may still arrive
  let closed = false; // audio_end received for openLineId
  const dead = new Set(); // barged-in lines: later parts never resurrect

  return {
    /** A part arrived. Returns 'start' | 'continue' | 'ignore'. */
    onPart(lineId) {
      if (lineId && dead.has(lineId)) return 'ignore';
      if (openLineId && lineId === openLineId && !closed) return 'continue';
      // A part for a line already closed but never finished playing
      // (should not happen with audio_end; if it does, it is still the
      // same line continuing, not a new one) — caller restarts speaking.
      if (openLineId && lineId === openLineId && closed) { closed = false; return 'continue'; }
      openLineId = lineId ?? null;
      closed = false;
      return 'start';
    },
    /** Server closed the line: no more parts will come. */
    onAudioEnd(lineId) {
      if (!openLineId || (lineId && lineId !== openLineId)) return false;
      closed = true;
      return true;
    },
    /** May the line finish now (queue drained)? Only after audio_end. */
    canFinish(lineId) {
      return Boolean(openLineId) && closed && (!lineId || lineId === openLineId);
    },
    /** Barge-in: this line is dead, whatever arrives later. */
    kill(lineId) {
      if (lineId) dead.add(lineId);
      if (lineId === openLineId) { openLineId = null; closed = false; }
    },
    /** Line finished playing: reset for the next one. */
    finished(lineId) {
      if (!lineId || lineId === openLineId) { openLineId = null; closed = false; }
    },
    get openLineId() { return openLineId; },
    get closed() { return closed; },
  };
}
