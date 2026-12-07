// Plays base64 audio chunks from the server one after another.
//
// A chunk whose play() rejects (autoplay policy, dead output) or whose
// element fires `error` is dropped, not retried: onPlayFailed(reason) runs
// synchronously BEFORE any idle waiter for that chunk resolves, so the
// caller can switch the line to another voice first, and the queue then
// drains to the next chunk.
export function createAudioPlayer({ AudioImpl = globalThis.Audio, onPlayFailed } = {}) {
  const queue = [];
  let current = null;
  let muted = false;
  let sinkId = null; // chosen audio output (where the browser supports it)

  const playNext = () => {
    if (current || queue.length === 0) return;
    const el = new AudioImpl(queue.shift());
    current = el;
    el.muted = muted;
    if (sinkId && el.setSinkId) el.setSinkId(sinkId).catch(() => {});
    el.onended = () => {
      if (current !== el) return; // already failed / stopped
      current = null;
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
    current = null;
    onPlayFailed?.(reason);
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
    enqueue(base64, mimeType = 'audio/mpeg') {
      queue.push(`data:${mimeType};base64,${base64}`);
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
      notifyIdle();
    },
  };
}
