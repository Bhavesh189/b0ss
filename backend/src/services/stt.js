/**
 * Speech-to-text for calls (server side).
 *
 * Providers, first configured wins:
 *  1. OpenAI-compatible  STT_PROVIDER=openai, STT_BASE_URL, STT_API_KEY, STT_MODEL
 *     POST <base>/audio/transcriptions (multipart). Works with Groq
 *     (https://api.groq.com/openai/v1, whisper-large-v3), Cloudflare Workers AI's
 *     OpenAI-compatible endpoint, OpenAI, or a self-hosted faster-whisper server.
 *  2. Legacy self-hosted  STT_URL  (POST <url>/transcribe, raw webm, -> { text })
 *  Neither set: calls use speech recognition on the user's device.
 *
 * Rules (Bhavesh): write exactly what the user said, in the language and
 * script they spoke. So:
 *  - always /audio/transcriptions, never /audio/translations;
 *  - no `language` parameter: Whisper detects it per utterance;
 *  - a short style prompt in the user's usual language nudges the script
 *    (Hinglish stays in Latin letters, Hindi in Devanagari) without forcing it;
 *  - Whisper sometimes writes Hindi speech in Urdu (Arabic) script: for a
 *    Hindi/Hinglish user that one case is decoded again with language=hi;
 *  - Whisper's well-known silence hallucinations ("Thank you.", "Subtitles
 *    by ...") on tiny clips are dropped.
 */
import { config } from '../config/env.js';
import { logger } from '../lib/logger.js';

const STYLE_PROMPT = {
  hinglish: 'Haan bhai, main theek hoon. Ye bug report check karo aur batao kya scene hai.',
  hi: 'हाँ भाई, मैं ठीक हूँ। ये बग रिपोर्ट चेक करो और बताओ।',
};

const ARABIC = /[\u0600-\u06FF]/g;
const HALLUCINATIONS = [
  /^(thank(s| you)( (so much|very much))?( for watching)?[.!]*)$/i,
  /^(subtitles? (by|from).*|transcribed by.*|amara\.org.*)$/i,
  /^(please subscribe.*|like and subscribe.*)$/i,
  /^(you|bye[.!]*|\.+|…)$/i,
];

export function sttProvider() {
  if (config.STT_PROVIDER === 'openai' && config.STT_BASE_URL && config.STT_API_KEY) return 'openai';
  if (config.STT_URL) return 'legacy';
  return null;
}

export const sttConfigured = () => Boolean(sttProvider());

/** Drops the known "silence" hallucinations; keeps everything else as said. */
export function cleanTranscript(text, { audioBytes = Infinity } = {}) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  // Only tiny clips are suspicious; a long utterance that ends in "thank you" is real.
  if (audioBytes < 60_000 && HALLUCINATIONS.some((re) => re.test(t))) return '';
  return t;
}

async function openaiTranscribe(buffer, { mimeType, language, prompt }) {
  const form = new FormData();
  const ext = /ogg/.test(mimeType) ? 'ogg' : /wav/.test(mimeType) ? 'wav' : /mp4|m4a/.test(mimeType) ? 'm4a' : 'webm';
  form.append('file', new Blob([buffer], { type: mimeType }), `turn.${ext}`);
  form.append('model', config.STT_MODEL || 'whisper-large-v3');
  form.append('response_format', 'verbose_json');
  form.append('temperature', '0');
  if (language) form.append('language', language);
  if (prompt) form.append('prompt', prompt);
  const res = await fetch(`${config.STT_BASE_URL.replace(/\/$/, '')}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.STT_API_KEY}` },
    body: form,
    signal: AbortSignal.timeout(30000),
  }).catch((err) => {
    logger.debug({ err: err.message }, 'stt request failed');
    return null;
  });
  if (!res?.ok) {
    if (res) logger.debug({ status: res.status }, 'stt provider error');
    return null;
  }
  const data = await res.json().catch(() => null);
  if (!data) return null;
  return { text: String(data.text ?? ''), language: data.language ? String(data.language).toLowerCase() : null };
}

/**
 * One finished utterance -> { text, language } (language as the provider
 * reports it, e.g. "hindi"), or null when nothing usable came back.
 * `userLanguage` is the user's usual language code (en | hi | hinglish | ...).
 */
export async function transcribeAudio(buffer, { mimeType = 'audio/webm', userLanguage = null } = {}) {
  const provider = sttProvider();
  if (!provider || !buffer?.length) return null;
  if (provider === 'legacy') {
    const res = await fetch(`${config.STT_URL.replace(/\/$/, '')}/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': mimeType },
      body: buffer,
      signal: AbortSignal.timeout(30000),
    }).catch(() => null);
    if (!res?.ok) return null;
    const data = await res.json().catch(() => null);
    const text = cleanTranscript(data?.text, { audioBytes: buffer.length });
    return text ? { text, language: data?.language ?? null } : null;
  }
  const prompt = STYLE_PROMPT[userLanguage] ?? undefined;
  let out = await openaiTranscribe(buffer, { mimeType, prompt });
  if (!out) return null;
  const hindiUser = userLanguage === 'hi' || userLanguage === 'hinglish';
  const arabicChars = out.text.match(ARABIC)?.length ?? 0;
  if (hindiUser && arabicChars >= 3 && out.language !== 'arabic' && out.language !== 'ar') {
    // Hindi speech written in Urdu script: decode once more as Hindi.
    const again = await openaiTranscribe(buffer, { mimeType, language: 'hi', prompt });
    if (again?.text) out = { ...again, language: 'hindi' };
  }
  const text = cleanTranscript(out.text, { audioBytes: buffer.length });
  return text ? { text, language: out.language } : null;
}

/* ---------------------------------------------------------------- TTS --- */

export const serverTtsConfigured = () => Boolean(config.TTS_PROVIDER === 'openai' && config.TTS_BASE_URL && config.TTS_API_KEY);

/** OpenAI-compatible POST <base>/audio/speech -> { buffer, mimeType } or null. */
export async function serverSpeech(text, { voice = config.TTS_VOICE, speed = 1 } = {}) {
  if (!serverTtsConfigured() || !String(text ?? '').trim()) return null;
  const res = await fetch(`${config.TTS_BASE_URL.replace(/\/$/, '')}/audio/speech`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.TTS_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: config.TTS_MODEL, voice, input: text, response_format: 'mp3', speed }),
    signal: AbortSignal.timeout(30000),
  }).catch(() => null);
  if (!res?.ok) return null;
  return { buffer: Buffer.from(await res.arrayBuffer()), mimeType: res.headers.get('content-type') || 'audio/mpeg' };
}
