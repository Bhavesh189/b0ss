/**
 * Single-flight synthesis queue with generation-epoch cancellation.
 *
 * Why one at a time: every Edge /speak opens a fresh connection to
 * Microsoft from this one VM IP, and parallel connections get throttled
 * (1006 ConnectionClosedBeforeAudio after ~11.5 s, first byte 6-25 s;
 * a single warm request answers in ~0.9 s — measured on Oracle
 * 2026-12-18). The old queue serialized, but had no cancellation, no
 * deadline and no bound: a barged-in line's rest chunks and orphan
 * warm-ups sat in it and the NEXT reply's first chunk waited behind
 * work nobody would ever hear (first-audio 21.1 s live).
 *
 * Rules here (adapted from Pipecat/LiveKit interruption handling,
 * original code):
 *  - priority 0 = first audio of a reply, 1 = rest chunks, 2 = warm-up.
 *    Queued work is preempted by priority, FIFO inside a priority.
 *  - every entry carries a scope+generation (one call, one turn) and an
 *    AbortSignal. A newer generation in the same scope evicts every
 *    queued entry of older generations at once; aborting the signal
 *    evicts queued work and (via the caller's fetch) kills running work.
 *  - every entry has a queue deadline: work that waited too long is
 *    stale by definition and is dropped instead of spoken late.
 *  - the queue is bounded: overload sheds warm-ups first, then the
 *    lowest-priority oldest entry; a first-audio entry is never shed
 *    for a rest chunk or a warm-up.
 *  - warm-ups never queue behind real work: if anything is running or
 *    queued, the warm-up is dropped, not parked.
 */
export function createSingleFlightQueue({ maxQueued = 8 } = {}) {
  const queue = []; // { priority, seq, scope, generation, resolve, signal, onAbort, timer }
  let busy = false;
  let seq = 0;
  const stats = { acquired: 0, evictedStale: 0, evictedDeadline: 0, evictedAbort: 0, shed: 0, droppedWarmup: 0 };

  function remove(entry, why) {
    const i = queue.indexOf(entry);
    if (i === -1) return false;
    queue.splice(i, 1);
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener?.('abort', entry.onAbort);
    if (why && stats[why] !== undefined) stats[why] += 1;
    entry.resolve(null);
    return true;
  }

  function pump() {
    if (busy) return;
    queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
    const next = queue.shift();
    if (!next) return;
    clearTimeout(next.timer);
    next.signal?.removeEventListener?.('abort', next.onAbort);
    busy = true;
    stats.acquired += 1;
    let released = false;
    next.resolve(() => {
      if (released) return;
      released = true;
      busy = false;
      pump();
    });
  }

  /**
   * Wait for the single slot. Resolves a release function, or null when
   * aborted / evicted as stale / past its queue deadline / shed.
   * deadlineMs defaults by priority: first audio 12 s, rest 25 s,
   * warm-up 2.5 s (a warm-up that waited is pointless).
   */
  function acquire({ priority = 1, signal = null, scope = null, generation = null, deadlineMs = null } = {}) {
    if (signal?.aborted) return Promise.resolve(null);
    // A newer generation supersedes everything queued from older ones
    // in the same scope (barge-in / new turn / hang-up): that audio
    // will never be heard, so it must never hold the slot.
    if (scope != null && generation != null) {
      for (const entry of [...queue]) {
        if (entry.scope === scope && entry.generation != null && entry.generation < generation) {
          remove(entry, 'evictedStale');
        }
      }
    }
    if (priority >= 2 && (busy || queue.length)) {
      stats.droppedWarmup += 1;
      return Promise.resolve(null); // warm-up: only ever runs on an idle queue
    }
    if (queue.length >= maxQueued) {
      // Shed the lowest-priority, oldest queued entry if the newcomer
      // outranks it; otherwise shed the newcomer. Never unbounded.
      const victim = [...queue].sort((a, b) => b.priority - a.priority || a.seq - b.seq)[0];
      if (victim && priority < victim.priority) remove(victim, 'shed');
      else {
        stats.shed += 1;
        return Promise.resolve(null);
      }
    }
    const waitMs = deadlineMs ?? (priority === 0 ? 12_000 : priority >= 2 ? 2_500 : 25_000);
    return new Promise((resolve) => {
      const entry = { priority, seq: seq++, scope, generation, resolve, signal, onAbort: null, timer: null };
      entry.onAbort = () => remove(entry, 'evictedAbort');
      signal?.addEventListener?.('abort', entry.onAbort, { once: true });
      if (Number.isFinite(waitMs) && waitMs > 0) {
        entry.timer = setTimeout(() => remove(entry, 'evictedDeadline'), waitMs);
        entry.timer.unref?.();
      }
      queue.push(entry);
      pump();
    });
  }

  return {
    acquire,
    get busy() { return busy || queue.length > 0; },
    get queued() { return queue.length; },
    get running() { return busy; },
    stats: () => ({ ...stats, queued: queue.length, running: busy }),
    /** Evict queued entries matching pred (tests / shutdown). */
    cancelQueued(pred = () => true) {
      let n = 0;
      for (const entry of [...queue]) if (pred(entry) && remove(entry, 'evictedStale')) n += 1;
      return n;
    },
  };
}
