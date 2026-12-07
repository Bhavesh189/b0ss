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
 * Speak with the default voice, but never leave a call silent because
 * Microsoft's side is slow for that one voice (live, 2026-12-07: Andrew
 * returned 502 after ~12 s / took 15 s, while Brian and Madhur answered in
 * ~3 s from the same server). Bhavesh's call (2026-12-07 16:03 IST): Andrew
 * stays the default; when it is slow, Brian speaks instead.
 *
 * How: the default voice starts first. If it has no audio after
 * EDGE_TTS_HEDGE_MS (or fails sooner), the backup voice is asked in parallel
 * and whichever audio arrives first is used. When the backup wins, the next
 * EDGE_FALLBACK_HOLD_MS (10 min) start with the backup first (the default
 * still races as the hedge), so a struggling voice does not add a delay to
 * every reply; a default-voice win closes that window again.
 *
 * Only the platform default voice is hedged; a voice the user picked
 * themselves is never swapped. Returns { buffer, mimeType, voice } or null.
 */
export const EDGE_FALLBACK_HOLD_MS = 10 * 60 * 1000;
let fallbackUntil = 0;
export function resetEdgeFallback() {
  fallbackUntil = 0;
}
export const edgeFallbackActive = () => Date.now() < fallbackUntil;

export async function edgeSpeechHedged(text, { voice = config.EDGE_TTS_VOICE, lang = 'en', timeoutMs = config.EDGE_TTS_TIMEOUT_MS } = {}) {
  const primary = config.EDGE_TTS_VOICE;
  const backup = config.EDGE_TTS_FALLBACK_VOICE;
  if (voice !== primary || !backup || backup === primary) {
    const audio = await edgeSpeech(text, { voice, lang, timeoutMs });
    return audio ? { ...audio, voice } : null;
  }
  const order = edgeFallbackActive() ? [backup, primary] : [primary, backup];
  const hedgeMs = Math.max(0, Number(config.EDGE_TTS_HEDGE_MS) || 0);

  return new Promise((resolve) => {
    let done = false;
    let pending = 0;
    let second = false;
    const finish = (audio, used) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (audio && used === backup) {
        fallbackUntil = Date.now() + EDGE_FALLBACK_HOLD_MS;
        logger.info({ primary, backup }, 'edge tts: default voice slow, backup voice spoke');
      } else if (audio && used === primary) {
        fallbackUntil = 0;
      }
      resolve(audio ? { ...audio, voice: used } : null);
    };
    const run = (v) => {
      pending += 1;
      edgeSpeech(text, { voice: v, lang, timeoutMs })
        .catch(() => null)
        .then((audio) => {
          pending -= 1;
          if (audio) return finish(audio, v);
          if (!second) startSecond(); // the first voice failed early: ask the other now
          else if (pending === 0) finish(null);
        });
    };
    const startSecond = () => {
      if (second || done) return;
      second = true;
      run(order[1]);
    };
    const timer = setTimeout(startSecond, hedgeMs);
    run(order[0]);
  });
}
