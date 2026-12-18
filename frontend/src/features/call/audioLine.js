/*
  audioLine.js — when is a spoken line actually finished?
  ---------------------------------------------------------------------------
  A reply arrives in parts (first sentence, then the rest, same
  lineId). Parts never end a line: only the server's `audio_end` for
  that lineId + a drained playback queue does.

  Line-scoped, robust to every ordering (the old single-open-line
  tracker got stuck in "speaking" when frames reordered):
    - several lines can be open at once (a new line's part arriving
      while the previous line still plays does not overwrite it);
    - audio_end BEFORE any part is remembered: the part still plays,
      then the line can finish (end-before-part is not discarded);
    - a late part after audio_end reopens the line: it needs another
      audio_end before it can finish (no stuck, no premature end);
    - a cancelled audio_end (barge-in/supersede) kills the line:
      later parts never resurrect it;
    - duplicate audio_end is idempotent.
  Pure decision core, adversarially tested in test/callAdversarial.test.mjs
  and test/callSim.test.mjs.
*/
export function createAudioLineTracker({ maxLines = 200 } = {}) {
  const lines = new Map(); // lineId -> { closed, dead, finished, sawPart }
  let latestLineId = null;

  const entry = (lineId) => {
    let line = lines.get(lineId);
    if (!line) {
      line = { closed: false, dead: false, finished: false, sawPart: false };
      lines.set(lineId, line);
      if (lines.size > maxLines) {
        // Prune oldest finished/dead lines; never an open one.
        for (const [id, l] of lines) {
          if (lines.size <= maxLines) break;
          if (id !== lineId && (l.finished || l.dead)) lines.delete(id);
        }
      }
    }
    return line;
  };

  return {
    /** A part arrived. Returns 'start' | 'continue' | 'ignore'. */
    onPart(lineId) {
      if (!lineId) {
        latestLineId = null;
        return 'start';
      }
      const line = entry(lineId);
      if (line.dead || line.finished) return 'ignore';
      const first = !line.sawPart;
      line.sawPart = true;
      latestLineId = lineId;
      if (!first && line.closed) {
        // Late part after audio_end: the line continues and needs a
        // fresh audio_end before it may finish.
        line.closed = false;
        return 'continue';
      }
      return first ? 'start' : 'continue';
    },
    /**
     * Server closed the line. Returns true when this end should arm
     * the finish check (first end for a live line, or an end that
     * arrived before its parts). Duplicate/cancelled ends: false.
     */
    onAudioEnd(lineId, { cancelled = false } = {}) {
      if (!lineId) {
        // Unscoped end (older server): close the latest open line.
        if (!latestLineId) return false;
        lineId = latestLineId;
      }
      const line = entry(lineId);
      if (cancelled) {
        line.dead = true;
        line.closed = true;
        return false;
      }
      if (line.dead || line.finished || line.closed) return false;
      line.closed = true;
      return true;
    },
    /** May the line finish now (queue drained)? Only after audio_end. */
    canFinish(lineId) {
      const id = lineId ?? latestLineId;
      if (!id) return false;
      const line = lines.get(id);
      return Boolean(line && line.closed && !line.dead && !line.finished);
    },
    isDead(lineId) {
      return Boolean(lineId && lines.get(lineId)?.dead);
    },
    /** Barge-in: this line is dead, whatever arrives later. */
    kill(lineId) {
      if (!lineId) return;
      const line = entry(lineId);
      line.dead = true;
      line.closed = true;
    },
    /** Line finished playing. */
    finished(lineId) {
      const id = lineId ?? latestLineId;
      if (!id) return;
      const line = entry(id);
      line.finished = true;
      line.closed = true;
    },
    get openLineId() {
      // Latest line that may still receive parts (back-compat).
      if (latestLineId) {
        const line = lines.get(latestLineId);
        if (line && !line.closed && !line.dead && !line.finished) return latestLineId;
      }
      return null;
    },
    get closed() {
      const line = latestLineId ? lines.get(latestLineId) : null;
      return Boolean(line?.closed);
    },
  };
}
