/**
 * Groq text-to-speech for English call replies (Bhavesh, 2026-12-07 19:32 IST):
 * Groq listens (Whisper, already live) and Groq speaks for ENGLISH replies —
 * the male Troy voice. Hindi/Hinglish stay on Edge Andrew/Brian: Groq TTS
 * speaks English + Arabic only, no Hindi.
 *
 * Verified from Groq's own docs 2026-12-07 (console.groq.com/docs/text-to-speech):
 *  - model `canopylabs/orpheus-v1-english`, voice `troy`
 *    (English voices: autumn, diana, hannah, austin, daniel, troy)
 *  - POST https://api.groq.com/openai/v1/audio/speech (OpenAI-compatible)
 *  - input max 200 characters per request
 *  - response_format defaults to `wav` — the only supported format
 *  - free/low-tier cap 10 req/min, 100 req/day, 3,600 tokens/day
 *  - PlayAI TTS was deprecated Dec 2025, replaced by Orpheus
 * Note: Groq returns an error until an org admin accepts the Orpheus model
 * terms in the Groq console — the caller must fall back, never hard-fail.
 *
 * The key is the same Groq key STT already uses (STT_API_KEY, same base URL);
 * no new secret, no new env var. Usage is tracked per UTC day in code; at
 * (or near) 100 requests the caller falls back to Edge for the rest of the
 * day. A 429 rests Groq for 10 minutes (same as STT). A restart resets the
 * in-memory count, which can only under-count — Groq still enforces its
 * own cap, and a 429 is the backstop.
 */
import { config } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { readBoundedBuffer } from '../lib/boundedBody.js';

/** Speech-audio cap, same as stt.js (a 200-char wav is well under 1 MiB):
 *  a misbehaving provider must not balloon the 1 GB VM in one call turn. */
const GROQ_AUDIO_MAX_BYTES = 16 * 1024 * 1024;

/** Verified from Groq's docs — do not change without re-checking them. */
export const GROQ_TTS_MODEL = 'canopylabs/orpheus-v1-english';
export const GROQ_TTS_VOICE = 'troy';
export const GROQ_TTS_MAX_CHARS = 200;
/** Groq free/low-tier TTS cap: 100 requests/day. */
export const GROQ_TTS_DAILY_CAP = 100;
const GROQ_TTS_REST_MS_429 = 10 * 60_000;
const GROQ_TTS_REST_MS_5XX = 60_000;
/** A 400 (e.g. model_terms_required) rests Groq like a 429: retrying it
 * burns the 100/day cap one request at a time for a failure that will not
 * clear on its own. */
const GROQ_TTS_REST_MS_400 = 10 * 60_000;

/** Configured when the same Groq key/base as STT is present. */
export const groqTtsConfigured = () =>
  config.STT_PROVIDER === 'openai' && Boolean(config.STT_BASE_URL) && Boolean(config.STT_API_KEY);

// --- daily usage (in-memory; see the header note) ---
let usageDay = null; // 'YYYY-MM-DD' (UTC)
let usageCount = 0;
let restUntil = 0;

/** Requests used today, against the cap. Rolls over at UTC midnight. */
export function groqTtsUsageToday() {
  const today = new Date().toISOString().slice(0, 10);
  if (usageDay !== today) {
    usageDay = today;
    usageCount = 0;
  }
  return { date: usageDay, used: usageCount, cap: GROQ_TTS_DAILY_CAP, remaining: Math.max(0, GROQ_TTS_DAILY_CAP - usageCount) };
}

function recordGroqTtsRequest() {
  groqTtsUsageToday();
  usageCount += 1;
}

/** Groq may be used for the next reply: configured, under the daily cap, not resting after a 429/5xx. */
export function groqTtsAvailable() {
  if (!groqTtsConfigured()) return false;
  if (Date.now() < restUntil) return false;
  return groqTtsUsageToday().remaining > 0;
}

/** Tests: forget today's count and any rest, so the cap can be exercised. */
export function resetGroqTtsUsage() {
  usageDay = null;
  usageCount = 0;
  restUntil = 0;
}

/** Test hook */
let fetchImpl = (...args) => fetch(...args);
export function setGroqTtsFetch(fn) {
  fetchImpl = fn ?? ((...args) => fetch(...args));
}

/**
 * Splits one spoken line into sentence-boundary chunks of at most 200
 * characters, packed greedily (short sentences share a chunk, so a reply
 * costs as few of the 100 daily requests as possible). A single sentence
 * over 200 chars splits at commas/semicolons, then between words; a single
 * word over 200 chars is hard-sliced. Joining the chunks with one space
 * gives the input back; no chunk is ever over the limit.
 */
function splitSentences(text) {
  const out = [];
  let start = 0;
  const re = /[.!?।]["')\]]?(?=\s|$)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const piece = text.slice(start, m.index + m[0].length).trim();
    if (piece) out.push(piece);
    start = m.index + m[0].length;
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function splitLongPiece(piece, max) {
  const clauses = piece.split(/(?<=[,;:])\s+/).filter(Boolean);
  const units = clauses.length > 1 ? clauses : [piece];
  const out = [];
  for (const unit of units) {
    if (unit.length <= max) {
      out.push(unit);
      continue;
    }
    const words = unit.split(/\s+/).filter(Boolean);
    let cur = '';
    for (const w of words) {
      if (w.length > max) {
        if (cur) {
          out.push(cur);
          cur = '';
        }
        for (let i = 0; i < w.length; i += max) out.push(w.slice(i, i + max));
        continue;
      }
      if (!cur) {
        cur = w;
        continue;
      }
      if (cur.length + 1 + w.length <= max) cur += ` ${w}`;
      else {
        out.push(cur);
        cur = w;
      }
    }
    if (cur) out.push(cur);
  }
  return out;
}

export function chunkForGroqTts(text) {
  const say = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!say) return [];
  const chunks = [];
  const push = (piece) => {
    const last = chunks.at(-1);
    if (last && last.length + 1 + piece.length <= GROQ_TTS_MAX_CHARS) chunks[chunks.length - 1] = `${last} ${piece}`;
    else chunks.push(piece);
  };
  for (const sentence of splitSentences(say)) {
    if (sentence.length <= GROQ_TTS_MAX_CHARS) push(sentence);
    else for (const piece of splitLongPiece(sentence, GROQ_TTS_MAX_CHARS)) push(piece);
  }
  return chunks;
}

/**
 * One chunk (at most 200 chars) -> { buffer, mimeType, voice } or null.
 * Null means "use another voice for this line" — the caller never plays a
 * partial Groq reply. A 429 rests Groq (the provider's daily cap is the
 * usual cause); a 5xx rests it briefly. Counts every request the provider
 * actually received, whatever its status.
 */
export async function groqSpeech(text, { timeoutMs = 15000 } = {}) {
  if (!groqTtsConfigured() || !groqTtsAvailable()) return null;
  const input = String(text ?? '').trim().slice(0, GROQ_TTS_MAX_CHARS);
  if (!input) return null;
  let res;
  try {
    res = await fetchImpl(`${config.STT_BASE_URL.replace(/\/$/, '')}/audio/speech`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.STT_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: GROQ_TTS_MODEL, voice: GROQ_TTS_VOICE, input, response_format: 'wav' }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    logger.debug({ err: err.message }, 'groq tts request failed');
    return null;
  }
  if (!res) return null;
  recordGroqTtsRequest();
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {});
    logger.debug({ status: res.status, voice: GROQ_TTS_VOICE }, 'groq tts unavailable');
    if (res.status === 429) restUntil = Date.now() + GROQ_TTS_REST_MS_429;
    else if (res.status === 400) restUntil = Date.now() + GROQ_TTS_REST_MS_400;
    else if (res.status >= 500) restUntil = Date.now() + GROQ_TTS_REST_MS_5XX;
    return null;
  }
  const buffer = await readBoundedBuffer(res, GROQ_AUDIO_MAX_BYTES);
  if (!buffer || buffer.length < 200) {
    logger.debug({ bytes: buffer?.length ?? 0, voice: GROQ_TTS_VOICE }, 'groq tts returned no audio');
    return null;
  }
  return { buffer, mimeType: res.headers?.get?.('content-type') || 'audio/wav', voice: GROQ_TTS_VOICE };
}
