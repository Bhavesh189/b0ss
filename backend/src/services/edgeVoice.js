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

export async function edgeSpeech(text, { voice = config.EDGE_TTS_VOICE, lang = 'en', timeoutMs = config.EDGE_TTS_TIMEOUT_MS } = {}) {
  if (!edgeConfigured()) return null;
  const say = pronounce(String(text ?? ''), lang).slice(0, 3000);
  if (!say.trim()) return null;
  const controller = new AbortController();
  const firstByte = setTimeout(() => controller.abort(), timeoutMs);
  const total = setTimeout(() => controller.abort(), Math.max(timeoutMs * 5, 15000));
  try {
    const res = await fetchImpl(`${config.EDGE_TTS_URL.replace(/\/$/, '')}/speak`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: say, voice }),
      signal: controller.signal,
    });
    clearTimeout(firstByte);
    if (!res?.ok) {
      // Silent nulls used to hide every Edge failure (live call, 2026-12-07:
      // 8 aborted streams, no line in the log): record why, at debug level.
      logger.debug({ status: res?.status, voice }, 'edge tts unavailable');
      return null;
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length < 200) {
      logger.debug({ bytes: buffer.length, voice }, 'edge tts returned no audio');
      return null; // not real audio
    }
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
 * Speak with the default voice, one voice per call (Bhavesh, 2026-12-07:
 * his fixed voice is Andrew Multilingual; the voice kept changing every
 * turn). The old parallel hedge race is gone: Andrew is tried ALONE with
 * the full timeout; only on a hard failure (null / 502 / timeout / empty)
 * is Brian tried ONCE, sequentially. The fallback is sticky PER CALL via
 * `callState` ({ voice: null } held by the caller for one call): once a
 * voice has spoken for a call, that call stays on it; Andrew is retried
 * only on the next call. There is no global hold window any more — the
 * old 10-minute fallbackUntil flipped the order back and forth and made
 * the voice oscillate. EDGE_TTS_HEDGE_MS is deprecated and ignored.
 *
 * Only the platform default voice falls back; a voice the user picked
 * themselves is never swapped. Returns { buffer, mimeType, voice } or null.
 */
export const EDGE_FALLBACK_HOLD_MS = 10 * 60 * 1000; // kept for compat; no longer used
/** @deprecated The global fallback hold is gone (per-call stickiness replaced it). Always false. */
export function resetEdgeFallback() {}
/** @deprecated The global fallback hold is gone. Always false. */
export const edgeFallbackActive = () => false;

export async function edgeSpeechHedged(text, { voice = config.EDGE_TTS_VOICE, lang = 'en', timeoutMs = config.EDGE_TTS_TIMEOUT_MS, callState = null, allowFallback = true } = {}) {
  const primary = config.EDGE_TTS_VOICE;
  const backup = config.EDGE_TTS_FALLBACK_VOICE;
  // A voice the user picked is never swapped (allowFallback:false — even
  // when the pick IS Andrew), and a call already locked to one voice stays
  // on it: a later failure of the locked voice returns null (the client
  // device caption speaks that line), never a cross-fallback to the other
  // server voice mid-call.
  if (!allowFallback || voice !== primary || !backup || backup === primary) {
    const audio = await edgeSpeech(text, { voice, lang, timeoutMs });
    return audio ? { ...audio, voice } : null;
  }
  if (callState?.voice) {
    const audio = await edgeSpeech(text, { voice: callState.voice, lang, timeoutMs });
    return audio ? { ...audio, voice: callState.voice } : null;
  }
  // Andrew alone, full timeout. Only a hard failure tries Brian once.
  const first = await edgeSpeech(text, { voice: primary, lang, timeoutMs });
  if (first) {
    if (callState) callState.voice = primary;
    return { ...first, voice: primary };
  }
  const second = await edgeSpeech(text, { voice: backup, lang, timeoutMs });
  if (second) {
    if (callState) callState.voice = backup;
    logger.info({ primary, backup }, 'edge tts: default voice failed, backup voice spoke (locked for this call)');
    return { ...second, voice: backup };
  }
  return null;
}
