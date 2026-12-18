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
const b64ToBytes = (b64) => {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
};
const bytesToB64 = (bytes) => {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
/** MSE can play MP3 as it arrives on this browser (Chrome/Android, Safari 17+ managed). */
export function streamPlaybackSupported(MediaSourceImpl = globalThis.MediaSource ?? globalThis.ManagedMediaSource) {
  try {
    return Boolean(MediaSourceImpl?.isTypeSupported?.('audio/mpeg'));
  } catch {
    return false;
  }
}

export function createAudioPlayer({ AudioImpl = globalThis.Audio, onPlayFailed, onGap, MediaSourceImpl = globalThis.MediaSource ?? globalThis.ManagedMediaSource, createObjectUrl = globalThis.URL?.createObjectURL?.bind(globalThis.URL) } = {}) {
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

  let currentItem = null;
  let lastEndedAt = 0; // when the previous chunk finished (gap measurement)
  let lastEndedLineId = null;
  const playNext = () => {
    if (current || queue.length === 0) return;
    const item = queue.shift();
    if (item.aborted) return playNext();
    // Mid-line silence between chunks, measured on the device and reported
    // to the server log (target: inaudible, <~80 ms). Only same-line gaps
    // count; the pause between turns is conversation, not a defect.
    if (lastEndedAt && item.lineId && item.lineId === lastEndedLineId) {
      const gapMs = Math.round(performance.now() - lastEndedAt);
      if (gapMs > 80) onGap?.(gapMs);
    }
    lastEndedAt = 0;
    const el = new AudioImpl(item.src);
    current = el;
    currentItem = item;
    currentLineId = item.lineId ?? null;
    el.muted = muted;
    if (sinkId && el.setSinkId) el.setSinkId(sinkId).catch(() => {});
    el.onended = () => {
      if (current !== el) return; // already failed / stopped
      lastEndedAt = performance.now();
      lastEndedLineId = currentLineId;
      completedMs.set(currentLineId, (completedMs.get(currentLineId) ?? 0) + durationMs(el));
      current = null;
      currentItem = null;
      currentLineId = null;
      playNext();
      notifyIdle();
    };
    el.onerror = () => {
      if (current !== el) return;
      failCurrent('audio_error');
    };
    if (item.stream) {
      item.el = el;
      if (item.useMse) {
        // Play MP3 bytes as they arrive: first sound at first byte, not
        // after the whole chunk downloaded.
        try {
          const ms = new MediaSourceImpl();
          item.mediaSource = ms;
          el.src = createObjectUrl(ms);
          ms.addEventListener('sourceopen', () => {
            try {
              item.sourceBuffer = ms.addSourceBuffer(item.mimeType);
              item.sourceBuffer.addEventListener('updateend', () => drainStream(item));
              drainStream(item);
            } catch {
              if (current === el) failCurrent('audio_error');
            }
          }, { once: true });
        } catch {
          item.useMse = false; // fall through to buffered playback on end()
        }
      }
      if (item.useMse) {
        const played = el.play();
        played?.catch?.(() => {
          if (current !== el) return;
          failCurrent('play_rejected');
        });
        return;
      }
      if (!item.ended) return; // buffered fallback: play the joined chunk on end()
      el.src = item.joinedSrc();
    }
    const played = el.play();
    played?.catch?.(() => {
      if (current !== el) return;
      failCurrent('play_rejected');
    });
  };

  const drainStream = (item) => {
    const sb = item.sourceBuffer;
    if (!sb || sb.updating) return;
    const next = item.pending.shift();
    if (next) {
      try {
        sb.appendBuffer(next);
      } catch {
        if (currentItem === item) failCurrent('audio_error');
      }
      return;
    }
    if (item.ended && item.mediaSource?.readyState === 'open') {
      try {
        item.mediaSource.endOfStream();
      } catch { /* already ended */ }
    }
  };

  // Drop the failed chunk: the failure callback runs first, so the caller
  // can switch the line to another voice before any idle waiter resolves.
  const failCurrent = (reason) => {
    const lineId = currentLineId;
    const playedMs = positionMs(lineId);
    current = null;
    currentItem = null;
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
    /** True when nothing is playing or queued right now. */
    isIdle() {
      return !current && queue.length === 0;
    },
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
    /**
     * One streamed chunk: append(base64) as frames arrive, end() at
     * streamEnd, abort() when the line dies. With MSE the audio plays
     * while it downloads; without it the frames are joined and played
     * whole on end() (the pre-streaming behaviour).
     */
    enqueueStream(lineId = null, mimeType = 'audio/mpeg') {
      const item = {
        stream: true, lineId, mimeType, pending: [], buffered: [], ended: false, aborted: false,
        useMse: streamPlaybackSupported(MediaSourceImpl) && Boolean(createObjectUrl),
        el: null, mediaSource: null, sourceBuffer: null,
        joinedSrc() {
          const total = this.buffered.reduce((n, c) => n + c.length, 0);
          const all = new Uint8Array(total);
          let at = 0;
          for (const c of this.buffered) { all.set(c, at); at += c.length; }
          return `data:${mimeType};base64,${bytesToB64(all)}`;
        },
      };
      queue.push(item);
      playNext();
      return {
        append(base64) {
          if (item.aborted || item.ended || !base64) return;
          const bytes = b64ToBytes(base64);
          if (item.useMse) {
            item.pending.push(bytes);
            drainStream(item);
          } else item.buffered.push(bytes);
        },
        end() {
          if (item.aborted || item.ended) return;
          item.ended = true;
          if (item.useMse) {
            drainStream(item);
          } else if (currentItem === item && item.el) {
            item.el.src = item.joinedSrc();
            const played = item.el.play();
            played?.catch?.(() => {
              if (current === item.el) failCurrent('play_rejected');
            });
          }
          // Still queued behind an earlier chunk: playNext plays it whole.
        },
        abort() {
          item.aborted = true;
          item.pending.length = 0;
          item.buffered.length = 0;
        },
      };
    },
    setMuted(value) {
      muted = value;
      if (current) current.muted = value;
    },
    setOutput(id) {
      sinkId = id || null;
      if (current?.setSinkId) current.setSinkId(sinkId ?? '').catch(() => {});
    },
    /** False-interruption pause: silence now, resume if it was a cough. */
    pause() {
      current?.pause();
    },
    resume() {
      const played = current?.play?.();
      played?.catch?.(() => {});
    },
    stop() {
      queue.length = 0;
      current?.pause();
      current = null;
      currentItem = null;
      currentLineId = null;
      completedMs.clear();
      notifyIdle();
    },
    /** Ms of this line's audio heard so far (0 when it never played). */
    positionMs,
  };
}
