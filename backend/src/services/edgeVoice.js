/**
 * B0SS's default server voice: Microsoft Andrew Multilingual (Edge "Read
 * aloud"), made by the small edge-tts sidecar (backend/edge-tts, reached at
 * EDGE_TTS_URL). It speaks English, Hindi and other languages with one voice.
 *
 * Off when EDGE_TTS_URL is empty. Any error or no audio within
 * EDGE_TTS_TIMEOUT_MS (default 3 s) returns null, so the caller falls back to
 * the browser / on-device voice. Nothing is cached or logged.
 */
import { config } from '../config/env.js';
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
    if (!res?.ok) return null;
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length < 200) return null; // not real audio
    return { buffer, mimeType: 'audio/mpeg' };
  } catch {
    return null;
  } finally {
    clearTimeout(firstByte);
    clearTimeout(total);
  }
}
