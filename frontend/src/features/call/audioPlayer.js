// Plays base64 audio chunks from the server one after another.
//
// A chunk whose play() rejects (autoplay policy, dead output) or whose
// element fires `error` is dropped, not retried: onPlayFailed(reason, info)
// runs synchronously BEFORE any idle waiter for that chunk resolves, so the
// caller can switch the line to another voice first, and the queue then
// drains to the next chunk. `info` carries the line id and how much of
// that line was already heard (ms), so the fallback speaks only the
// unplayed remainder instead of the whole line a second time.
//
// The player also reports real playback position: positionMs(lineId) is
// the ms of that line's audio heard so far (finished chunks + the chunk
// playing now), so the call screen's typewriter follows the audio that is
// actually playing instead of a wall-clock guess.
export function createAudioPlayer({ AudioImpl = globalThis.Audio, onPlayFailed } = {}) {
  const queue = [];
  let current = null;
  let currentLineId = null;
  const completedMs = new Map(); // lineId -> ms of its chunks that finished playing
  let muted = false;
  let sinkId = null; // chosen audio output (where the browser supports it)

  const durationMs = (el) => (Number.isFinite(el?.duration) ? el.duration * 1000 : 0);
  const currentMs = (el) => (Number.isFinite(el?.currentTime) ? el.currentTime * 1000 : 0);
  /** Ms of this line heard so far (finished chunks + the one playing now). */
  const positionMs = (lineId) => (completedMs.get(lineId) ?? 0) + (currentLineId === lineId && current ? currentMs(current) : 0);

  const playNext = () => {
    if (current || queue.length === 0) return;
    const item = queue.shift();
    const el = new AudioImpl(item.src);
    current = el;
    currentLineId = item.lineId ?? null;
    el.muted = muted;
    if (sinkId && el.setSinkId) el.setSinkId(sinkId).catch(() => {});
    el.onended = () => {
      if (current !== el) return; // already failed / stopped
      completedMs.set(currentLineId, (completedMs.get(currentLineId) ?? 0) + durationMs(el));
      current = null;
      currentLineId = null;
      playNext();
      notifyIdle();
    };
    el.onerror = () => {
      if (current !== el) return;
      failCurrent('audio_error');
    };
    const played = el.play();
    played?.catch?.(() => {
      if (current !== el) return;
      failCurrent('play_rejected');
    });
  };

  // Drop the failed chunk: the failure callback runs first, so the caller
  // can switch the line to another voice before any idle waiter resolves.
  const failCurrent = (reason) => {
    const lineId = currentLineId;
    const playedMs = positionMs(lineId);
    current = null;
    currentLineId = null;
    onPlayFailed?.(reason, { lineId, playedMs });
    playNext();
    notifyIdle();
  };

  const idleWaiters = [];
  const notifyIdle = () => {
    if (current || queue.length) return;
    while (idleWaiters.length) idleWaiters.shift()();
  };

  return {
    /** Resolves once everything queued has played (or after timeoutMs). */
    whenIdle(timeoutMs = 5000) {
      if (!current && !queue.length) return Promise.resolve();
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
        setTimeout(resolve, timeoutMs);
      });
    },
    enqueue(base64, mimeType = 'audio/mpeg', lineId = null) {
      queue.push({ src: `data:${mimeType};base64,${base64}`, lineId });
      playNext();
    },
    setMuted(value) {
      muted = value;
      if (current) current.muted = value;
    },
    setOutput(id) {
      sinkId = id || null;
      if (current?.setSinkId) current.setSinkId(sinkId ?? '').catch(() => {});
    },
    stop() {
      queue.length = 0;
      current?.pause();
      current = null;
      currentLineId = null;
      completedMs.clear();
      notifyIdle();
    },
    /** Ms of this line's audio heard so far (0 when it never played). */
    positionMs,
  };
}
