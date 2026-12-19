/**
 * B0SS's default server voice: Microsoft Andrew Multilingual (Edge "Read
 * aloud"), made by the small edge-tts sidecar (backend/edge-tts, reached at
 * EDGE_TTS_URL). It speaks English, Hindi and other languages with one voice.
 *
 * Completion semantics (2026-12-18, "aadhi line bolta hai"): a synthesis
 * either returns the WHOLE chunk or fails. Bytes are buffered until the
 * stream completes cleanly; a truncated stream (>=200 bytes then death)
 * is a FAILURE that the caller retries with the same voice — it is never
 * forwarded as a part-spoken line with the rest dumped as silent text.
 * The price is first-audio = full first-chunk download instead of first
 * byte (~0.5-1.5 s warm); the gain is a line is spoken whole or honestly
 * silent, never half. A real TTS provider (Azure/Google, ttsProvider.js)
 * removes the tradeoff; Edge's unofficial endpoint is the bottleneck.
 *
 * One synthesis at a time (IP throttling, see ttsQueue.js), with
 * generation-epoch cancellation: barge-in / supersede / hang-up abort
 * the signal, which evicts queued work and kills the running fetch, so
 * the next reply's first chunk never waits behind orphan synthesis.
 */
import { config } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { readBoundedBuffer } from '../lib/boundedBody.js';

/** Speech-audio cap, same as stt.js: a 3000-char line is ~1-2 MiB of mp3;
 *  a sidecar streaming past this is broken, and buffering it whole would
 *  balloon the 1 GB VM inside one call turn. Over-cap = failure (null). */
export const EDGE_AUDIO_MAX_BYTES = 16 * 1024 * 1024;
import { pronounce } from './speakable.js';
import { createSingleFlightQueue } from './ttsQueue.js';

export const EDGE_VOICE_PREFIX = 'edge:';
export const edgeConfigured = () => Boolean(config.EDGE_TTS_URL);
export const defaultEdgeVoiceId = () => `${EDGE_VOICE_PREFIX}${config.EDGE_TTS_VOICE}`;

/**
 * The only Edge voices a client may name. `edge:<anything>` used to be
 * passed straight to the sidecar: an arbitrary voice string from a
 * settings frame could switch B0SS's fixed voice (or probe the
 * sidecar). The configured default is always allowed.
 */
export const ALLOWED_EDGE_VOICES = new Set([
  'en-US-AndrewMultilingualNeural',
  'en-US-BrianMultilingualNeural',
  'en-US-AvaMultilingualNeural',
  'en-US-EmmaMultilingualNeural',
  'hi-IN-MadhurNeural',
  'hi-IN-SwaraNeural',
]);
export const isAllowedEdgeVoice = (voice) =>
  ALLOWED_EDGE_VOICES.has(String(voice ?? '')) || String(voice ?? '') === config.EDGE_TTS_VOICE;

/** The voice id the server should speak with, or null (client voice). */
export function edgeVoiceFor(voiceId) {
  if (!edgeConfigured()) return null;
  if (!voiceId) return config.EDGE_TTS_VOICE; // the default for every user
  if (String(voiceId).startsWith(EDGE_VOICE_PREFIX)) {
    const named = String(voiceId).slice(EDGE_VOICE_PREFIX.length);
    // A named voice outside the allowlist is not honoured: the fixed
    // default speaks instead of an arbitrary client-supplied voice.
    return isAllowedEdgeVoice(named) ? named : config.EDGE_TTS_VOICE;
  }
  return null; // the user picked a device / Kokoro / other voice: that wins
}

/** Test hook */
let fetchImpl = (...args) => fetch(...args);
export function setEdgeFetch(fn) {
  fetchImpl = fn ?? ((...args) => fetch(...args));
}

// Circuit breaker: Edge down must not cost every turn a 12-22 s silence.
// Six consecutive failures (two whole parts with retries) open it for a 2.5 s cooldown;
// calls then caption at once (still never a substitute voice) and the
// next turn after the window probes again.
let edgeFailures = 0;
let edgeOpenUntil = 0;
export function resetEdgeCircuit() { edgeFailures = 0; edgeOpenUntil = 0; }
export function edgeCircuitOpen() { return Date.now() < edgeOpenUntil; }
// Short cooldown: next turn probes again, recovery is never blocked long.
function edgeFailed() { edgeFailures += 1; if (edgeFailures >= 6) edgeOpenUntil = Date.now() + 2_500; }
let lastEdgeOkAt = 0;
function edgeOk() { edgeFailures = 0; edgeOpenUntil = 0; lastEdgeOkAt = Date.now(); }
/** True when a synthesis succeeded recently: the connection path is warm, a warm-up would only add load. */
export const edgeRecentlyOk = (withinMs = 45_000) => Date.now() - lastEdgeOkAt < withinMs;

const edgeQueue = createSingleFlightQueue({ maxQueued: 8 });
export const edgeQueueBusy = () => edgeQueue.busy;
export const edgeQueueStats = () => edgeQueue.stats();

/**
 * One complete synthesis, buffered. Returns { buffer, mimeType,
 * firstByteMs } or null on any failure — including a truncated stream.
 * opts: priority (0 first audio / 1 rest / 2 warm-up), signal (epoch
 * abort), scope+generation (queue stale eviction), deadlineMs (queue
 * wait budget), timeoutMs (first-byte budget).
 */
export async function edgeSpeech(text, { voice = config.EDGE_TTS_VOICE, lang = 'en', timeoutMs = config.EDGE_TTS_TIMEOUT_MS, signal = null, priority = 1, scope = null, generation = null, deadlineMs = null } = {}) {
  if (!edgeConfigured()) return null;
  if (edgeCircuitOpen()) return null;
  if (!isAllowedEdgeVoice(voice)) voice = config.EDGE_TTS_VOICE;
  const say = pronounce(String(text ?? ''), lang).slice(0, 3000);
  if (!say.trim()) return null;
  const release = await edgeQueue.acquire({ priority, signal, scope, generation, deadlineMs });
  if (!release) return null;
  try {
    if (signal?.aborted) return null;
    const out = await edgeSpeechNow(say, { voice, timeoutMs, signal });
    // Direct synthesis failures count toward the circuit too: the call
    // path no longer hedges, so without this the breaker never opened
    // and every turn paid the full throttled wait (live 20:19 IST).
    if (!out && !signal?.aborted) edgeFailed();
    return out;
  } finally {
    release();
  }
}

async function edgeSpeechNow(say, { voice, timeoutMs, signal }) {
  const controller = new AbortController();
  const startedAt = Date.now();
  const firstByte = setTimeout(() => controller.abort(), timeoutMs);
  const total = setTimeout(() => controller.abort(), Math.min(Math.max(timeoutMs * 2, 8000), 20000));
  let bytes = 0;
  let firstByteMs = null;
  try {
    const res = await fetchImpl(`${config.EDGE_TTS_URL.replace(/\/$/, '')}/speak`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: say, voice }),
      signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    });
    clearTimeout(firstByte);
    if (!res?.ok) {
      await res?.body?.cancel?.().catch(() => {});
      logger.debug({ status: res?.status, voice }, 'edge tts unavailable');
      return null;
    }
    const declared = Number(res.headers?.get?.('content-length') ?? 0);
    if (Number.isFinite(declared) && declared > EDGE_AUDIO_MAX_BYTES) {
      await res.body?.cancel?.().catch(() => {});
      logger.debug({ declared, voice }, 'edge tts audio over cap');
      return null;
    }
    // Stream the body with a stall timer: headers arriving then silence
    // used to hang. No byte for 3 s = dead, fail fast (caller retries).
    const chunks = [];
    if (res.body?.getReader) {
      const reader = res.body.getReader();
      for (;;) {
        let stall;
        const read = await Promise.race([
          reader.read(),
          new Promise((_, reject) => { stall = setTimeout(() => reject(new Error('edge tts body stall')), 3000); }),
        ]).finally(() => clearTimeout(stall));
        if (read.done) break;
        if (!read.value?.length) continue;
        if (firstByteMs === null) firstByteMs = Date.now() - startedAt;
        bytes += read.value.length;
        if (bytes > EDGE_AUDIO_MAX_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error('edge tts audio over cap');
        }
        chunks.push(Buffer.from(read.value));
      }
    } else {
      const buffer = await readBoundedBuffer(res, EDGE_AUDIO_MAX_BYTES);
      if (!buffer) return null;
      chunks.push(buffer);
      bytes = buffer.length;
      firstByteMs = Date.now() - startedAt;
    }
    if (bytes < 200) {
      logger.debug({ bytes, voice }, 'edge tts returned no audio');
      return null; // not real audio
    }
    edgeOk();
    return { buffer: Buffer.concat(chunks, bytes), mimeType: 'audio/mpeg', firstByteMs, bytes };
  } catch (err) {
    // Truncated (real bytes, then death/stall/abort) is a FAILURE, not
    // a part-spoken success: nothing was forwarded, the caller retries
    // the whole part with the same voice.
    logger.debug({ err: err?.message, voice, timeoutMs, bytes, truncated: bytes >= 200 }, 'edge tts failed');
    return null;
  } finally {
    clearTimeout(firstByte);
    clearTimeout(total);
  }
}

/**
 * Speak with ONE fixed voice, always (Bhavesh, 2026-12-17: "har baar
 * awaaz change ho ja rahi hai"). No other voice is EVER substituted;
 * the same voice is retried/hedged instead. EDGE_TTS_FALLBACK_VOICE
 * is ignored.
 */
export const EDGE_FALLBACK_HOLD_MS = 10 * 60 * 1000; // kept for compat; no longer used
/** @deprecated No fallback voice exists any more. */
export function resetEdgeFallback() {}
/** @deprecated No fallback voice exists any more. Always false. */
export const edgeFallbackActive = () => false;

/**
 * Hedged complete synthesis, same one fixed voice: attempts start at
 * hedgeDelaysMs; a later attempt aborts a still-running earlier one
 * (never two live connections — IP throttling). The first attempt to
 * COMPLETE wins; only then are its bytes handed to onChunk (in slices,
 * so the client's stream player still works). A truncated/dying
 * attempt's bytes never reach the client. Returns
 * { bytes, voice, firstByteMs, truncated: false, attempts } or null.
 */
export async function edgeSpeechHedgedStream(text, { voice = config.EDGE_TTS_VOICE, lang = 'en', timeoutMs = config.EDGE_TTS_TIMEOUT_MS, callState = null, hedgeDelaysMs = [0], onChunk = null, signal = null, scope = null, generation = null, _retry = true } = {}) {
  if (callState) callState.voice = voice;
  if (signal?.aborted) return null;
  const startedAt = Date.now();
  const attempts = hedgeDelaysMs.map((delay, index) => {
    const controller = new AbortController();
    const state = { controller, result: null, index, started: false };
    const onOuterAbort = () => controller.abort();
    signal?.addEventListener?.('abort', onOuterAbort, { once: true });
    state.done = new Promise((resolve) => {
      state.timer = setTimeout(async () => {
        state.started = true;
        // Replace earlier still-running attempts only — aborting later
        // attempts here would cancel the hedge before it ever fires.
        for (const other of attempts) if (other.index < state.index) other.controller.abort();
        const out = await edgeSpeech(text, {
          voice, lang, timeoutMs, signal: controller.signal, priority: 0, scope, generation,
        }).catch(() => null);
        state.result = out;
        signal?.removeEventListener?.('abort', onOuterAbort);
        // A definitive failure cancels not-yet-started hedge attempts:
        // the fast-retry policy below decides, a late hedge must not
        // resurrect a slow (throttled) failure into a retry.
        if (!out) for (const other of attempts) if (!other.started) other.controller.abort();
        resolve(out);
      }, delay);
      controller.signal.addEventListener('abort', () => { clearTimeout(state.timer); resolve(null); }, { once: true });
    });
    return state;
  });
  // First COMPLETE synthesis wins; all failing = null.
  const winner = await new Promise((resolve) => {
    let pending = attempts.length;
    let settled = false;
    for (const a of attempts) {
      a.done.then((out) => {
        if (settled) return;
        if (out) { settled = true; resolve(out); }
        else if (--pending === 0) { settled = true; resolve(null); }
      });
    }
  });
  for (const a of attempts) a.controller.abort();
  if (!winner) {
    if (signal?.aborted) return null; // barged in / superseded: not a provider failure
    // A fast failure (immediate 502 / instant 1006) is worth ONE
    // sequential retry — a fresh connection often lands. A slow
    // failure means throttling; retrying at once deepens it.
    if (_retry && Date.now() - startedAt < 4000) {
      return edgeSpeechHedgedStream(text, { voice, lang, timeoutMs, callState, hedgeDelaysMs: [0], onChunk, signal, scope, generation, _retry: false });
    }
    return null;
  }
  edgeOk();
  // Forward the completed chunk in slices (client MSE/buffer player).
  if (onChunk) {
    const SLICE = 16 * 1024;
    for (let at = 0; at < winner.buffer.length; at += SLICE) {
      if (signal?.aborted) return null;
      onChunk(winner.buffer.subarray(at, at + SLICE));
    }
  }
  return { bytes: winner.buffer.length, voice, firstByteMs: winner.firstByteMs ?? null, truncated: false, attempts: attempts.length };
}

/** Back-compat name: complete synthesis with onChunk forwarding. */
export async function edgeSpeechStream(text, opts = {}) {
  const out = await edgeSpeech(text, { priority: 0, ...opts });
  if (!out) return null;
  opts.onChunk?.(out.buffer);
  return { bytes: out.buffer.length, firstByteMs: out.firstByteMs ?? null, truncated: false };
}

export async function edgeSpeechHedged(text, { voice = config.EDGE_TTS_VOICE, lang = 'en', timeoutMs = config.EDGE_TTS_TIMEOUT_MS, callState = null, allowFallback = true, hedgeDelaysMs = [0], signal = null, scope = null, generation = null } = {}) {
  void allowFallback; // kept for caller compat; nothing ever falls back
  if (callState) callState.voice = voice; // one voice, every call, every turn
  const controllers = hedgeDelaysMs.map(() => new AbortController());
  const onOuterAbort = () => controllers.forEach((c) => c.abort());
  signal?.addEventListener?.('abort', onOuterAbort, { once: true });
  const attempts = hedgeDelaysMs.map((delay, i) => new Promise((resolve) => {
    const timer = setTimeout(async () => {
      for (let j = 0; j < i; j += 1) controllers[j].abort(); // replace, never parallel
      const audio = await edgeSpeech(text, { voice, lang, timeoutMs, signal: controllers[i].signal, scope, generation }).catch(() => null);
      resolve(audio ? { ...audio, voice } : null);
    }, delay);
    controllers[i].signal.addEventListener('abort', () => { clearTimeout(timer); resolve(null); }, { once: true });
  }));
  const winner = await new Promise((resolve) => {
    let pending = attempts.length;
    let settled = false;
    for (const a of attempts) a.then((r) => {
      if (settled) return;
      if (r) { settled = true; resolve(r); }
      else if (--pending === 0) { settled = true; resolve(null); }
    });
  });
  for (const c of controllers) c.abort();
  signal?.removeEventListener?.('abort', onOuterAbort);
  if (winner) edgeOk();
  return winner;
}
