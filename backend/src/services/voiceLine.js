/**
 * One spoken line, delivered part by part with completion semantics.
 *
 * The old speak() synthesized rest chunks as orphans: if the first
 * chunk failed, the rest still occupied the single TTS slot; if a rest
 * chunk failed it was silently skipped (a missing sentence, caption
 * pretending the whole line was spoken); a truncated stream counted
 * as success. Here instead:
 *
 *  - ONE worker synthesizes parts in order (single-flight, 1-chunk
 *    lookahead behind playback) and stops at the first failure or
 *    when the turn goes stale — no orphan work, ever.
 *  - every part gets same-voice retries (synthPart owns the policy);
 *    a part is delivered only when complete.
 *  - delivery is in order; the result says exactly how many parts
 *    were delivered and which part failed, so the caller can close
 *    the line honestly: spoken whole, silent-full (nothing delivered),
 *    or incomplete-marked (part spoken, rest NOT dumped as text).
 */
export async function deliverLineParts({ chunks, synthPart, onPart, isStale = () => false }) {
  const results = chunks.map(() => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  });
  let failedIndex = -1;
  const worker = (async () => {
    for (let i = 0; i < chunks.length; i += 1) {
      if (isStale()) {
        // Superseded/barge-in: remaining parts are never synthesized.
        for (let j = i; j < chunks.length; j += 1) results[j].resolve(null);
        return;
      }
      let audio = null;
      try {
        audio = await synthPart(chunks[i], i);
      } catch {
        audio = null;
      }
      results[i].resolve(audio ?? null);
      if (!audio) {
        failedIndex = i;
        // No orphan synthesis beyond a failed part: the line cannot
        // complete, so later parts must not hold the TTS slot.
        for (let j = i + 1; j < chunks.length; j += 1) results[j].resolve(null);
        return;
      }
    }
  })();
  void worker;
  let delivered = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const audio = await results[i].promise;
    if (!audio) break;
    if (isStale()) break;
    await onPart(audio, i);
    delivered += 1;
  }
  await worker.catch(() => {});
  return {
    delivered,
    failedIndex: delivered < chunks.length && !isStale() ? (failedIndex === -1 ? delivered : failedIndex) : -1,
    complete: delivered === chunks.length,
    stopped: isStale(),
  };
}

/**
 * Spoken-so-far commit (Pipecat pattern): how much of `text` the user
 * actually heard after `playedMs` of audio, at ~14 chars/sec, snapped
 * back to a word boundary. Used so history/the model only ever sees
 * words that were really spoken when a line is cut off — never the
 * unspoken rest as if it had been said.
 */
export function spokenSoFar(text, playedMs) {
  const str = String(text ?? '');
  if (!str.trim() || !(playedMs > 0)) return '';
  const chars = Math.min(str.length, Math.round((playedMs / 1000) * 14));
  if (chars >= str.length) return str;
  const cut = str.lastIndexOf(' ', chars);
  return (cut > 0 ? str.slice(0, cut) : str.slice(0, chars)).trim();
}

/**
 * Same-voice retry policy for one part. `synth(chunk, attempt)` returns
 * a complete { buffer } or null. Fast failure retries at once, slow
 * failure after a short backoff; the first part is bounded by
 * firstDeadlineMs from line start (honest silent caption beats 21 s
 * of dead air). Aborts/stale stop retries immediately.
 */
export async function synthPartWithRetry(synth, chunk, i, { startedAt = Date.now(), firstDeadlineMs = 12_000, signal = null, isStale = () => false, maxAttempts = 3, sleep = null } = {}) {
  // Rest parts get a per-part budget from when THEY start: a fixed
  // line-start deadline killed later parts of a long line whose
  // playback legitimately ran past it.
  const deadline = i === 0 ? startedAt + firstDeadlineMs : Date.now() + 45_000;
  const wait = sleep ?? ((ms) => new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener?.('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  }));
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (isStale() || signal?.aborted) return null;
    if (Date.now() > deadline) return null;
    const t0 = Date.now();
    // Hard deadline: the attempt gets its own signal (epoch-linked)
    // aborted AT the deadline, so a hedged/slow synthesis can never
    // run past it holding the single TTS slot (21 s first-audio).
    const attemptCtl = new AbortController();
    const onEpochAbort = () => attemptCtl.abort();
    signal?.addEventListener?.('abort', onEpochAbort, { once: true });
    const deadlineTimer = setTimeout(() => attemptCtl.abort(), Math.max(0, deadline - Date.now()));
    deadlineTimer.unref?.();
    let audio = null;
    try {
      audio = await synth(chunk, attempt, attemptCtl.signal);
    } catch {
      audio = null;
    } finally {
      clearTimeout(deadlineTimer);
      signal?.removeEventListener?.('abort', onEpochAbort);
    }
    if (audio?.buffer?.length >= 200) return audio;
    if (isStale() || signal?.aborted) return null;
    const elapsed = Date.now() - t0;
    // A SLOW first-part failure is provider throttling: retrying at
    // once doubles the silence and deepens it — caption honestly and
    // let the next turn try fresh. Rest parts may retry once slow
    // (previous part's playback covers the wait).
    if (elapsed >= 4000 && i === 0) return null;
    if (elapsed >= 4000 && attempt >= 1) return null;
    if (attempt < maxAttempts - 1) await wait(elapsed < 4000 ? 700 : 1500); // cooldown: instant retry deepens IP throttling
  }
  return null;
}
