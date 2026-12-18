/**
 * B0SS's default server voice: Microsoft Andrew Multilingual (Edge "Read
 * aloud"), made by the small edge-tts sidecar (backend/edge-tts, reached at
 * EDGE_TTS_URL). It speaks English, Hindi and other languages with one voice.
 *
 * Off when EDGE_TTS_URL is empty. Any error or no audio within
 * EDGE_TTS_TIMEOUT_MS (default 4.5 s) returns null, so the caller falls back to
 * the browser / on-device voice. Nothing is cached; failures are logged at
 * debug level (status / timing only, never the text).
 *
 * Note the timeout is a first-byte budget, and a cold Edge connection takes
 * ~4.7 s to its first byte and occasionally over 8 s (live, 2026-12-07:
 * 8.0 s on a Hindi reply), so callers that must hear the server voice pass
 * a higher floor (15 s) - see voice.js speak().
 */
import { config } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { pronounce } from './speakable.js';

export const EDGE_VOICE_PREFIX = 'edge:';
export const edgeConfigured = () => Boolean(config.EDGE_TTS_URL);
export const defaultEdgeVoiceId = () => `${EDGE_VOICE_PREFIX}${config.EDGE_TTS_VOICE}`;

/** The voice id the server should speak with, or null (client voice). */
export function edgeVoiceFor(voiceId) {
  if (!edgeConfigured()) return null;
  if (!voiceId) return config.EDGE_TTS_VOICE; // the default for every user
  if (String(voiceId).startsWith(EDGE_VOICE_PREFIX)) return String(voiceId).slice(EDGE_VOICE_PREFIX.length);
  return null; // the user picked a device / Kokoro / other voice: that wins
}

/** Test hook */
let fetchImpl = (...args) => fetch(...args);
export function setEdgeFetch(fn) {
  fetchImpl = fn ?? ((...args) => fetch(...args));
}

// Circuit breaker: Edge down must not cost every turn a 12-22 s silence.
// Three consecutive whole-line failures open it for 8 s; calls then caption at once
// (still never a substitute voice) and the next turn after the window
// probes again.
let edgeFailures = 0;
let edgeOpenUntil = 0;
export function resetEdgeCircuit() { edgeFailures = 0; edgeOpenUntil = 0; }
function edgeFailed() { edgeFailures += 1; if (edgeFailures >= 3) edgeOpenUntil = Date.now() + 8_000; }
let lastEdgeOkAt = 0;
function edgeOk() { edgeFailures = 0; edgeOpenUntil = 0; lastEdgeOkAt = Date.now(); }
/** True when a synthesis succeeded recently: the connection path is warm, a warm-up would only add load. */
export const edgeRecentlyOk = (withinMs = 45_000) => Date.now() - lastEdgeOkAt < withinMs;

/*
  ONE synthesis at a time to Microsoft (Bhavesh, 2026-12-18: "aadhi line
  bolta hai, ruk jata hai" + 13-25 s first audio in the live timing log).
  Root cause measured on Oracle: every /speak opens a fresh connection to
  Microsoft, and a call turn used to fire several at once — warm-up +
  parallel hedge (2) + rest chunks + the rest-of-reply hedge (2) — from
  the same VM IP. Microsoft throttles that burst: connections close with
  1006 (ConnectionClosedBeforeAudio, "rate limiting or blocking of your
  IP") after ~11.5 s, or first byte lands at 6-15 s. A single warm
  request answered in 0.89 s. So all Edge synthesis serializes through
  this queue (priority: 0 = first audio of a reply, 1 = rest chunks,
  2 = warm-up), and hedging no longer runs parallel connections: a later
  hedge attempt aborts the still-silent earlier one instead.
*/
const edgeQueue = []; // { priority, resolve, signal, onAbort }
let edgeBusy = false;
export const edgeQueueBusy = () => edgeBusy || edgeQueue.length > 0;
function pumpEdgeQueue() {
  if (edgeBusy) return;
  edgeQueue.sort((a, b) => a.priority - b.priority);
  const next = edgeQueue.shift();
  if (!next) return;
  edgeBusy = true;
  next.signal?.removeEventListener?.('abort', next.onAbort);
  next.resolve(() => {
    edgeBusy = false;
    pumpEdgeQueue();
  });
}
/** Waits for the single synthesis slot; resolves null when aborted while queued. */
function acquireEdgeSlot(priority, signal) {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const entry = { priority, resolve, signal, onAbort: null };
    entry.onAbort = () => {
      const i = edgeQueue.indexOf(entry);
      if (i !== -1) edgeQueue.splice(i, 1);
      resolve(null);
    };
    signal?.addEventListener?.('abort', entry.onAbort, { once: true });
    edgeQueue.push(entry);
    pumpEdgeQueue();
  });
}

export async function edgeSpeech(text, { voice = config.EDGE_TTS_VOICE, lang = 'en', timeoutMs = config.EDGE_TTS_TIMEOUT_MS, signal = null, priority = 1 } = {}) {
  if (!edgeConfigured()) return null;
  if (Date.now() < edgeOpenUntil) return null;
  const say = pronounce(String(text ?? ''), lang).slice(0, 3000);
  if (!say.trim()) return null;
  const release = await acquireEdgeSlot(priority, signal);
  if (!release) return null;
  try {
    return await edgeSpeechNow(say, { voice, timeoutMs, signal });
  } finally {
    release();
  }
}

async function edgeSpeechNow(say, { voice, timeoutMs, signal }) {
  const controller = new AbortController();
  const firstByte = setTimeout(() => controller.abort(), timeoutMs);
  const total = setTimeout(() => controller.abort(), Math.min(Math.max(timeoutMs * 2, 8000), 20000));
  try {
    const res = await fetchImpl(`${config.EDGE_TTS_URL.replace(/\/$/, '')}/speak`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: say, voice }),
      signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    });
    clearTimeout(firstByte);
    if (!res?.ok) {
      // Silent nulls used to hide every Edge failure (live call, 2026-12-07:
      // 8 aborted streams, no line in the log): record why, at debug level.
      logger.debug({ status: res?.status, voice }, 'edge tts unavailable');
      return null;
    }
    // Stream the body with a stall timer: headers arriving then silence
    // used to hang up to 60 s. No byte for 3 s = dead, fail fast.
    const chunks = [];
    let bytes = 0;
    if (res.body?.getReader) {
      const reader = res.body.getReader();
      for (;;) {
        let stall;
        const read = await Promise.race([
          reader.read(),
          new Promise((_, reject) => { stall = setTimeout(() => reject(new Error('edge tts body stall')), 3000); }),
        ]).finally(() => clearTimeout(stall));
        if (read.done) break;
        chunks.push(Buffer.from(read.value)); bytes += read.value.length;
      }
    } else {
      const buffer = Buffer.from(await res.arrayBuffer());
      chunks.push(buffer); bytes = buffer.length;
    }
    const buffer = Buffer.concat(chunks, bytes);
    if (buffer.length < 200) {
      logger.debug({ bytes: buffer.length, voice }, 'edge tts returned no audio');
      return null; // not real audio
    }
    edgeOk();
    return { buffer, mimeType: 'audio/mpeg' };
  } catch (err) {
    logger.debug({ err: err?.message, voice, timeoutMs }, 'edge tts failed');
    return null;
  } finally {
    clearTimeout(firstByte);
    clearTimeout(total);
  }
}

/**
 * Speak with ONE fixed voice, always (Bhavesh, 2026-12-17: "har baar
 * awaaz change ho ja rahi hai"). Live logs proved why: Microsoft's Edge
 * service intermittently closes the connection before audio (1006), the
 * old code then fell back to Brian (locked for that call, Andrew again
 * next call) or to the browser device voice mid-call — three different
 * voices across calls/turns. Groq TTS cannot replace it: terms not
 * accepted (400 model_terms_required, verified live 2026-12-17) and it
 * speaks English/Arabic only, no Hindi.
 *
 * So: no other voice is EVER substituted. Instead the SAME voice is
 * hedged — a second identical request starts if the first has not
 * produced audio in 1.2 s, a third after 3.5 s; first success wins and
 * the losers are aborted. Warm Edge answers in ~1 s; a cold/1006 attempt
 * took 12-17 s live, so hedging the same voice cuts both the voice
 * flips and the worst latency. EDGE_TTS_FALLBACK_VOICE is ignored.
 */
export const EDGE_FALLBACK_HOLD_MS = 10 * 60 * 1000; // kept for compat; no longer used
/** @deprecated No fallback voice exists any more. */
export function resetEdgeFallback() {}
/** @deprecated No fallback voice exists any more. Always false. */
export const edgeFallbackActive = () => false;

/**
 * Streaming variant: onChunk(Buffer) fires as MP3 bytes arrive from the
 * sidecar, so the caller can forward them to the client and playback starts
 * at first byte instead of after the whole chunk downloaded (the sidecar
 * already streams; buffering here was pure added silence). Returns
 * { bytes, firstByteMs, truncated } or null when no audio arrived at all.
 * A mid-stream stall/failure after real audio returns truncated:true with
 * what arrived — the client plays the partial line, caption already shown.
 */
export async function edgeSpeechStream(text, { voice = config.EDGE_TTS_VOICE, lang = 'en', timeoutMs = config.EDGE_TTS_TIMEOUT_MS, signal = null, onChunk = null, priority = 0 } = {}) {
  if (!edgeConfigured()) return null;
  if (Date.now() < edgeOpenUntil) return null;
  const say = pronounce(String(text ?? ''), lang).slice(0, 3000);
  if (!say.trim()) return null;
  const release = await acquireEdgeSlot(priority, signal);
  if (!release) return null;
  try {
    return await edgeSpeechStreamNow(say, { voice, timeoutMs, signal, onChunk });
  } finally {
    release();
  }
}

async function edgeSpeechStreamNow(say, { voice, timeoutMs, signal, onChunk }) {
  const controller = new AbortController();
  const firstByte = setTimeout(() => controller.abort(), timeoutMs);
  const total = setTimeout(() => controller.abort(), Math.min(Math.max(timeoutMs * 2, 8000), 20000));
  const startedAt = Date.now();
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
      logger.debug({ status: res?.status, voice }, 'edge tts stream unavailable');
      return null;
    }
    if (!res.body?.getReader) {
      // No readable stream (stub/proxy): buffered read, forwarded as one
      // chunk — audio still plays, just not incrementally.
      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length < 200) return null;
      firstByteMs = Date.now() - startedAt;
      bytes = buffer.length;
      onChunk?.(buffer);
      edgeOk();
      return { bytes, firstByteMs, truncated: false };
    }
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
      onChunk?.(Buffer.from(read.value));
    }
    if (bytes < 200) return null;
    edgeOk();
    return { bytes, firstByteMs, truncated: false };
  } catch (err) {
    if (bytes >= 200) {
      logger.debug({ err: err?.message, voice, bytes }, 'edge tts stream truncated');
      return { bytes, firstByteMs, truncated: true };
    }
    logger.debug({ err: err?.message, voice, timeoutMs }, 'edge tts stream failed');
    return null;
  } finally {
    clearTimeout(firstByte);
    clearTimeout(total);
  }
}

/**
 * Hedged streaming, same one fixed voice: attempts start at hedgeDelaysMs,
 * the first to produce a byte wins and streams through onChunk; losers are
 * aborted and their buffered bytes discarded, so the client only ever hears
 * one continuous stream. Returns { bytes, voice, firstByteMs, truncated }
 * or null when every attempt failed before any audio.
 */
export async function edgeSpeechHedgedStream(text, { voice = config.EDGE_TTS_VOICE, lang = 'en', timeoutMs = config.EDGE_TTS_TIMEOUT_MS, callState = null, hedgeDelaysMs = [0], onChunk = null, _retry = true } = {}) {
  if (callState) callState.voice = voice;
  const startedAt = Date.now();
  const attempts = hedgeDelaysMs.map((delay) => {
    const controller = new AbortController();
    const state = { controller, buffered: [], won: false, firstByteResolve: null, result: null };
    state.firstByte = new Promise((resolve) => { state.firstByteResolve = resolve; });
    state.done = new Promise((resolve) => {
      state.timer = setTimeout(async () => {
        // Never two live connections to Microsoft (IP throttling, see the
        // queue note above): a hedge attempt replaces a still-silent
        // earlier attempt instead of running beside it.
        for (const other of attempts) if (other !== state && !other.won) other.controller.abort();
        const out = await edgeSpeechStream(text, {
          voice, lang, timeoutMs, signal: controller.signal,
          onChunk: (chunk) => {
            if (state.won) onChunk?.(chunk);
            else {
              state.buffered.push(chunk);
              state.bufferedBytes = (state.bufferedBytes ?? 0) + chunk.length;
              // Win only on real audio (>=200 bytes): a dying attempt's
              // first tiny bytes must never reach the client.
              if (state.bufferedBytes >= 200) state.firstByteResolve(true);
            }
          },
        }).catch(() => null);
        state.result = out;
        state.firstByteResolve(Boolean(out));
        resolve(out);
      }, delay);
      controller.signal.addEventListener('abort', () => { clearTimeout(state.timer); state.firstByteResolve(false); resolve(null); }, { once: true });
    });
    return state;
  });
  // Winner = first attempt to produce a byte; all failing = null.
  const winner = await new Promise((resolve) => {
    let pending = attempts.length;
    for (const a of attempts) {
      a.firstByte.then((ok) => {
        if (ok && !attempts.some((x) => x.won)) { a.won = true; resolve(a); }
        else if (!ok && --pending === 0) resolve(null);
      });
    }
  });
  if (!winner) {
    for (const a of attempts) a.controller.abort();
    // A fast failure (immediate 502 / instant 1006) is worth ONE sequential
    // retry — a fresh connection often lands. A slow failure means
    // Microsoft is throttling this IP; retrying at once only deepens it
    // and doubles the silence, so that turn captions silently instead.
    if (_retry && Date.now() - startedAt < 4000) {
      return edgeSpeechHedgedStream(text, { voice, lang, timeoutMs, callState, hedgeDelaysMs: [0], onChunk, _retry: false });
    }
    edgeFailed();
    return null;
  }
  for (const a of attempts) if (a !== winner) a.controller.abort();
  for (const chunk of winner.buffered) onChunk?.(chunk);
  winner.buffered = [];
  const out = await winner.done;
  if (out) edgeOk(); else edgeFailed();
  return out ? { ...out, voice } : null;
}

export async function edgeSpeechHedged(text, { voice = config.EDGE_TTS_VOICE, lang = 'en', timeoutMs = config.EDGE_TTS_TIMEOUT_MS, callState = null, allowFallback = true, hedgeDelaysMs = [0] } = {}) {
  void allowFallback; // kept for caller compat; nothing ever falls back
  if (callState) callState.voice = voice; // one voice, every call, every turn
  const controllers = hedgeDelaysMs.map(() => new AbortController());
  const attempts = hedgeDelaysMs.map((delay, i) => new Promise((resolve) => {
    const timer = setTimeout(async () => {
      for (let j = 0; j < i; j += 1) controllers[j].abort(); // replace, never parallel (IP throttling)
      const audio = await edgeSpeech(text, { voice, lang, timeoutMs, signal: controllers[i].signal }).catch(() => null);
      resolve(audio ? { ...audio, voice } : null);
    }, delay);
    controllers[i].signal.addEventListener('abort', () => { clearTimeout(timer); resolve(null); }, { once: true });
  }));
  // First success wins; only when every attempt failed is it null.
  const winner = await new Promise((resolve) => {
    let pending = attempts.length;
    for (const a of attempts) a.then((r) => { if (r) resolve(r); else if (--pending === 0) resolve(null); });
  });
  for (const c of controllers) c.abort();
  if (winner) edgeOk(); else edgeFailed();
  return winner;
}
