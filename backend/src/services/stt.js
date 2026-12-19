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
import { readBoundedBuffer, readBoundedJson } from '../lib/boundedBody.js';
import { detectLanguage } from './language.js';

/*
  Provider replies are bounded like every other outbound read: the VM has
  1 GB of RAM and a misbehaving STT/TTS endpoint must never balloon it
  inside one call turn. A verbose_json transcript for one utterance is
  kilobytes; 4 MiB is generous headroom. A spoken line is capped at
  LIMITS.ttsChars (1000) chars, ~1-2 MiB of mp3; 16 MiB never clips a
  real line. Over-cap reads cancel the stream and surface as the same
  provider error / null the caller already handles.
*/
const STT_MAX_BYTES = 4 * 1024 * 1024;
const TTS_MAX_BYTES = 16 * 1024 * 1024;
const cancelBody = (res) => res?.body?.cancel?.().catch(() => {});

/*
  Style prompt = script/style hint ONLY, never a command the user might
  plausibly say. The old Hinglish prompt contained "Ye bug report check
  karo aur batao kya scene hai" — and on a live call (Bhavesh,
  2026-12-18) Whisper handed back "report check karo" as if he had said
  it: on silence/echo/noise Whisper hallucinates its own prompt. Groq
  Whisper was running all along (api.groq.com, whisper-large-v3); the
  phantom words came from this prompt, not from a missing provider.
  Keep these lines declarative, everyday, and free of B0SS commands.
*/
const STYLE_PROMPT = Object.assign(Object.create(null), {
  hinglish: 'Haan bhai, main theek hoon. Kal subah baat karte hain, abhi thoda kaam hai.',
  hi: 'हाँ भाई, मैं ठीक हूँ। कल सुबह बात करते हैं, अभी थोड़ा काम है।',
  en: 'Yes, I am fine. We will talk tomorrow morning, I have some work right now.',
});
/** Words Whisper should spell right on a B0SS call (prompt hint, never forced). */
const VOCAB = 'B0SS, HackerOne, Bugcrowd, bug bounty, recon, subdomain, XSS, IDOR, SSRF, API, scope, report';
/** The vocab as a word set, for spotting a transcript that only echoes the prompt. */
const VOCAB_WORDS = new Set(VOCAB.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean));

/**
 * Whisper hallucinates the style prompt on silence/noise: the first "turn"
 * of a call came back as the vocab list itself
 * ("B0SS, HackerOne, Bugcrowd, bug bounty, subdomain, XSS, IDOR, SSRF, API,
 * scope, report." — live, 2026-12-07, twice). A real turn that is (nearly)
 * only those words is a bare list with no verb and no question; a real
 * sentence about them always carries other words ("XSS IDOR kya hai",
 * "bug bounty program check karo"). So: 4+ words, >=80% vocab words and
 * 3+ distinct vocab words -> the prompt echo, not the user.
 */
const PROMPT_WORDS = new Set(
  [...Object.values(STYLE_PROMPT), VOCAB].join(' ').toLowerCase().replace(/[^a-z0-9\u0900-\u097f ]/g, ' ').split(/\s+/).filter(Boolean),
);
const PROMPT_PHRASES = [...Object.values(STYLE_PROMPT), VOCAB].map((t) =>
  t.toLowerCase().replace(/[^a-z0-9\u0900-\u097f ]/g, ' ').replace(/\s+/g, ' ').trim(),
);

/**
 * A transcript that is (nearly) only words from the Whisper prompt itself
 * is the prompt hallucinating on silence/echo/noise, not the user:
 * an exact 3+ word phrase lifted from the prompt, or 4+ words of which
 * >=80% are prompt words. A real sentence always carries words of its
 * own ("bhai mera report ka status batao" — mera/status/batao are not
 * prompt words, so it passes).
 */
export function isStylePromptEcho(text) {
  const norm = String(text ?? '').toLowerCase().replace(/[^a-z0-9\u0900-\u097f ]/g, ' ').replace(/\s+/g, ' ').trim();
  const words = norm.split(' ').filter(Boolean);
  if (words.length >= 3 && PROMPT_PHRASES.some((phrase) => ` ${phrase} `.includes(` ${norm} `))) return true;
  if (words.length < 4) return false;
  const hits = words.filter((w) => PROMPT_WORDS.has(w)).length;
  return hits / words.length >= 0.8;
}

export function isPromptEcho(text) {
  const words = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097f ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (words.length < 4) return false;
  const vocab = words.filter((w) => VOCAB_WORDS.has(w));
  return vocab.length / words.length >= 0.8 && new Set(vocab).size >= 3;
}

const ARABIC = /[\u0600-\u06FF]/g;
const HALLUCINATIONS = [
  /^(thank(s| you)( (so much|very much))?( for watching)?[.!]*)$/i,
  /^(subtitles? (by|from).*|transcribed by.*|amara\.org.*)$/i,
  /^(please subscribe.*|like and subscribe.*)$/i,
];
// A bare "bye"/"you" is only a silence hallucination on a truly tiny
// clip; on a real short utterance it is the user hanging up — dropping
// it meant "bye" never ended the call (phantom gate ate the turn).
const TINY_CLIP_HALLUCINATIONS = [/^(you|bye[.!]*|\.+|…)$/i];

/*
  Language guard (Bhavesh, 2026-12-03): his Hindi was written as Turkish
  ("Eğilin birine bekle") and in Urdu script. Whisper still detects the
  language itself (so English stays English and Hindi stays Hindi), but a
  result in a language the user doesn't speak is decoded once more in the
  user's main spoken language. Languages Whisper typically mistakes Hindi /
  Hinglish for — including Spanish (a short Hinglish "ab ho gaya kya finish?"
  came back as "¿Aboquea que finish?" on a live call, 2026-12-07) and the
  other Indic languages it confuses Hindi with:
*/
const HINDI_LOOKALIKES = new Set(['urdu', 'turkish', 'arabic', 'persian', 'punjabi', 'nepali', 'sindhi', 'pashto', 'azerbaijani', 'uzbek', 'malay', 'indonesian', 'tagalog', 'swahili', 'spanish', 'marathi', 'bengali', 'gujarati', 'tamil', 'telugu', 'kannada', 'malayalam', 'odia', 'assamese', 'maithili', 'bhojpuri', 'sinhala', 'kashmiri', 'dogri', 'santali', 'konkani', 'manipuri', 'ur', 'tr', 'ar', 'fa', 'pa', 'ne', 'sd', 'ps', 'az', 'uz', 'ms', 'id', 'tl', 'sw', 'es', 'mr', 'bn', 'gu', 'ta', 'te', 'kn', 'ml', 'or', 'as', 'mai', 'bho', 'si', 'ks', 'doi', 'sat', 'kok', 'mni']);
/** Whisper language names / codes for the user's languages we always accept. */
const NAME_OF = Object.assign(Object.create(null), { en: 'english', hi: 'hindi', hinglish: 'hindi', ur: 'urdu' });
/** Whisper's reported name -> ISO code, so a detected language can be compared with the account's code. */
const CODE_OF_NAME = Object.assign(Object.create(null), { urdu: 'ur', turkish: 'tr', arabic: 'ar', persian: 'fa', punjabi: 'pa', nepali: 'ne', sindhi: 'sd', pashto: 'ps', azerbaijani: 'az', uzbek: 'uz', malay: 'ms', indonesian: 'id', tagalog: 'tl', swahili: 'sw', spanish: 'es', marathi: 'mr', bengali: 'bn', gujarati: 'gu', tamil: 'ta', telugu: 'te', kannada: 'kn', malayalam: 'ml', odia: 'or', assamese: 'as', maithili: 'mai', bhojpuri: 'bho', sinhala: 'si', kashmiri: 'ks', dogri: 'doi', santali: 'sat', konkani: 'kok', manipuri: 'mni', english: 'en', hindi: 'hi' });

export function sttProvider() {
  if (config.STT_PROVIDER === 'openai' && config.STT_BASE_URL && config.STT_API_KEY) return 'openai';
  if (config.STT_URL) return 'legacy';
  return null;
}

export const sttConfigured = () => Boolean(sttProvider());

/** Drops the known "silence" hallucinations — and a transcript that only echoes the Whisper prompt; keeps everything else as said. */
export function cleanTranscript(text, { audioBytes = Infinity } = {}) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  if (isPromptEcho(t) || isStylePromptEcho(t)) return '';
  // Only tiny clips are suspicious; a long utterance that ends in "thank you" is real.
  if (audioBytes < 60_000 && HALLUCINATIONS.some((re) => re.test(t))) return '';
  if (audioBytes < 8_000 && TINY_CLIP_HALLUCINATIONS.some((re) => re.test(t))) return '';
  return t;
}

/**
 * Is this transcript a phantom (prompt echo / silence hallucination)
 * rather than the user? Applied to EVERY transcript source — server
 * Whisper, its language retries, and browser-recogniser text frames,
 * which used to bypass all gates and could answer B0SS's own prompt.
 */
export function isPhantomTranscript(text, { audioBytes = Infinity } = {}) {
  return cleanTranscript(text, { audioBytes }) === '' && String(text ?? '').trim() !== '';
}

/** Whisper's own silence signals on one decode result. */
export function isSilenceDecode(out, text) {
  return String(text ?? '').length < 120 && out?.noSpeechProb != null
    && (out.noSpeechProb > 0.85 || (out.noSpeechProb > 0.55 && out.avgLogprob != null && out.avgLogprob < -1.0));
}

/** The prompt hint: a line in the user's style + the B0SS words + their first name. */
export function sttPrompt({ userLanguage = null, userName = '' } = {}) {
  const style = STYLE_PROMPT[userLanguage] ?? STYLE_PROMPT.hinglish;
  const first = String(userName ?? '').trim().split(/\s+/)[0]?.replace(/[^\p{L}\p{M}'-]/gu, '').slice(0, 30);
  return `${style} ${VOCAB}.${first ? ` ${first}.` : ''}`.slice(0, 600);
}

/**
 * Should this result be decoded again in the user's main language?
 * Returns the ISO code to force ('hi' | 'en' | ...) or null to keep it.
 */
export function languageRetry({ detected, text, userLanguage }) {
  const lang = String(detected ?? '').toLowerCase();
  const arabicChars = String(text ?? '').match(ARABIC)?.length ?? 0;
  const own = NAME_OF[userLanguage] ?? null;
  // A user whose own language is written in Arabic script (Urdu, Arabic, Persian) keeps it.
  if (['ur', 'ar', 'fa'].includes(String(userLanguage))) return null;
  // The user really speaking that language keeps it. Whisper reports names
  // ('bengali') while the account holds codes ('bn'): compare both, so a
  // Bengali / Punjabi / Spanish speaker is never re-decoded as Hindi.
  const userCode = String(userLanguage ?? '').toLowerCase();
  if (userCode && (lang === userCode || lang === own || CODE_OF_NAME[lang] === userCode)) return null;
  if (lang === 'english' || lang === 'en' || lang === 'hindi' || lang === 'hi') {
    // Hindi in Urdu script still slips through sometimes
    return arabicChars >= 3 ? 'hi' : null;
  }
  if (HINDI_LOOKALIKES.has(lang) || arabicChars >= 3) return 'hi';
  return null;
}

/*
  Model choice: whisper-large-v3 first (best accuracy for Hindi/Hinglish).
  When Groq answers 429 (free limit) or a 5xx, that model rests for a while
  and the turbo model (separate free quota) takes over, then back again.
*/
const resting = new Map(); // model -> until (ms)
const REST_MS = { 429: 10 * 60_000, 5: 60_000 };
export function sttModels() {
  const primary = config.STT_MODEL || 'whisper-large-v3';
  const second = config.STT_FALLBACK_MODEL || (primary === 'whisper-large-v3' ? 'whisper-large-v3-turbo' : '');
  const list = [primary, second].filter(Boolean);
  const now = Date.now();
  const awake = list.filter((m) => (resting.get(m) ?? 0) <= now);
  return awake.length ? awake : list; // both resting: try anyway
}
/** Tests */
export function resetSttModels() {
  resting.clear();
}

/** Test hook */
let fetchImpl = (...args) => fetch(...args);
export function setSttFetch(fn) {
  fetchImpl = fn ?? ((...args) => fetch(...args));
}

async function openaiOnce(buffer, { mimeType, language, prompt, model, deadlineAt = null }) {
  const form = new FormData();
  const ext = /ogg/.test(mimeType) ? 'ogg' : /wav/.test(mimeType) ? 'wav' : /mp4|m4a/.test(mimeType) ? 'm4a' : 'webm';
  form.append('file', new Blob([buffer], { type: mimeType }), `turn.${ext}`);
  form.append('model', model);
  form.append('response_format', 'verbose_json');
  form.append('temperature', '0');
  if (language) form.append('language', language);
  if (prompt) form.append('prompt', prompt);
  let res;
  try {
    res = await fetchImpl(`${config.STT_BASE_URL.replace(/\/$/, '')}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.STT_API_KEY}`, 'User-Agent': 'b0ss-api' },
      body: form,
      signal: AbortSignal.timeout(deadlineAt ? Math.max(500, Math.min(20000, deadlineAt - Date.now())) : 20000),
    });
  } catch (err) {
    logger.debug({ err: err.message }, 'stt request failed');
    return { error: 'network' };
  }
  if (!res?.ok) {
    await cancelBody(res); // error detail is never read: don't hold the socket
    logger.debug({ status: res?.status, model }, 'stt provider error');
    if (res?.status === 429) resting.set(model, Date.now() + REST_MS[429]);
    else if (res?.status >= 500) resting.set(model, Date.now() + REST_MS[5]);
    return { error: res?.status === 429 ? 'limit' : 'provider', status: res?.status };
  }
  const data = await readBoundedJson(res, STT_MAX_BYTES);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'provider' };
  // verbose_json segments carry no_speech_prob: Whisper's own silence
  // signal, the server-side energy gate for clips that are only noise.
  const segments = Array.isArray(data.segments) ? data.segments : [];
  const probs = segments.map((s) => Number(s?.no_speech_prob)).filter((n) => Number.isFinite(n));
  const noSpeechProb = probs.length ? probs.reduce((a, b) => a + b, 0) / probs.length : null;
  const logprobs = segments.map((s) => Number(s?.avg_logprob)).filter((n) => Number.isFinite(n));
  const avgLogprob = logprobs.length ? logprobs.reduce((a, b) => a + b, 0) / logprobs.length : null;
  return { text: String(data.text ?? ''), language: data.language ? String(data.language).toLowerCase() : null, noSpeechProb, avgLogprob };
}

/** Tries each awake model in order; the first real answer wins. */
async function openaiTranscribe(buffer, opts) {
  let last = { error: 'provider' };
  for (const model of sttModels()) {
    if (opts.deadlineAt && Date.now() > opts.deadlineAt - 500) break; // overall STT deadline: never stack model waits
    const out = await openaiOnce(buffer, { ...opts, model });
    if (!out.error) return out;
    last = out;
    if (out.error === 'network') break; // the provider is unreachable: don't hammer it
  }
  return last;
}

/**
 * One finished utterance -> { text, language } (language as the provider
 * reports it, e.g. "hindi"); { text: '' } when nothing was said; or
 * { error } when the provider failed (the caller may fall back).
 * `userLanguage` is the user's usual language code (en | hi | hinglish | ...).
 */
/** The writing system a line is mostly in: 'devanagari' | 'arabic' | 'latin' | 'other' | null. */
export function scriptOf(text) {
  const s = String(text ?? '');
  const counts = {
    devanagari: s.match(/[\u0900-\u097F]/g)?.length ?? 0,
    arabic: s.match(ARABIC)?.length ?? 0,
    latin: s.match(/[A-Za-z]/g)?.length ?? 0,
    other: s.match(/[\u0980-\u0DFF\u0E00-\u0FFF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF\u0400-\u04FF]/g)?.length ?? 0,
  };
  const [best, n] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return n >= 2 ? best : null;
}

/**
 * The language to make Whisper write in, from what the live bubble showed:
 * Hindi words on screen (Devanagari) -> 'hi'. Otherwise null (Whisper detects).
 */
export function languageFromLive(live, liveLang = null) {
  if (scriptOf(live) === 'devanagari') return 'hi';
  if (String(liveLang ?? '').toLowerCase() === 'hi' && scriptOf(live) !== 'latin' && String(live ?? '').trim()) return 'hi';
  return null;
}

/**
 * The style-prompt language for THIS turn, from the live bubble (what the
 * user is saying right now): Devanagari -> 'hi', Hinglish words in Latin ->
 * 'hinglish', plain English -> 'en'. Null when the bubble says nothing
 * usable (the caller falls back to the call's language so far).
 *
 * This is the lock-in fix (Bhavesh, 2026-12-07 17:56 IST): the prompt used
 * to follow the previous turn's language, so after Hindi turns an English
 * turn was transcribed with a Hindi prompt and came back in Hindi. Now the
 * prompt follows the words on screen for this turn; a switch to English
 * takes effect on the very next turn.
 */
export function promptLanguageFromLive(live, liveLang = null) {
  if (scriptOf(live) === 'devanagari') return 'hi';
  const detected = detectLanguage(live);
  if (detected?.code === 'hinglish') return 'hinglish';
  if (detected?.code === 'en') return 'en';
  if (String(liveLang ?? '').toLowerCase() === 'hi' && scriptOf(live) !== 'latin' && String(live ?? '').trim()) return 'hi';
  return null;
}

/**
 * The prompt biased the transcript into another script than the audio's own
 * language: Whisper detected English but wrote Devanagari (a Hindi prompt
 * on English speech), or detected Hindi but wrote confident English (an
 * English prompt on Hindi speech). Returns the language to re-decode in
 * ('en' | 'hi') or null. Hinglish (Hindi detected, Latin words) is normal
 * and never a mismatch.
 */
export function scriptMismatchLang({ detected, text }) {
  const lang = String(detected ?? '').toLowerCase();
  const script = scriptOf(text);
  if ((lang === 'english' || lang === 'en') && script === 'devanagari') return 'en';
  if ((lang === 'hindi' || lang === 'hi') && script === 'latin' && detectLanguage(text)?.code === 'en') return 'hi';
  return null;
}

/**
 * Bhavesh (2026-12-03): Hindi was shown live, then the sent message turned into
 * English. If Whisper's final text is in another script than the live words he
 * saw, the live words win (when there are real words, not a 1-word fragment).
 * A one-word live turn ("haan", "ok") with empty Whisper output is still the
 * user: the client only ends a turn after real speech, so keep it instead of
 * dropping the turn and clearing the bubble.
 */
export function pickFinalText({ final, live }) {
  const f = String(final ?? '').trim();
  const l = String(live ?? '').replace(/\s+/g, ' ').trim();
  if (!l || l === '…') return f;
  if (!f) return l;
  const ls = scriptOf(l);
  const fs = scriptOf(f);
  if (ls && fs && ls !== fs && l.split(/\s+/).length >= 2) return l;
  return f;
}

/**
 * The audio container a recording really is, from its magic bytes — Safari's
 * MediaRecorder writes MP4 (ftyp box), Chrome WebM (EBML), Firefox Ogg.
 * The bytes win over any declared mime: handing Whisper an mp4 named
 * turn.webm (the old hardcoded 'audio/webm') made Safari turns fail or
 * transcribe as garbage. Falls back to a sane declared audio mime, else webm.
 */
export function sniffAudioMimeType(buffer, declared = null) {
  const b = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  if (b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp') return 'audio/mp4';
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'audio/webm';
  if (b.length >= 4 && b.toString('latin1', 0, 4) === 'OggS') return 'audio/ogg';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WAVE') return 'audio/wav';
  const d = String(declared ?? '').toLowerCase().split(';')[0].trim();
  if (/^audio\/(mp4|m4a|x-m4a|webm|ogg|wav|x-wav|mpeg|mp3)$/.test(d)) return d === 'audio/mpeg' || d === 'audio/mp3' ? 'audio/mpeg' : d;
  return 'audio/webm';
}

export async function transcribeAudio(buffer, { mimeType = 'audio/webm', userLanguage = null, userName = '', language = null, turnHint = null, deadlineMs = 12_000 } = {}) {
  // One overall deadline for the whole transcription (first decode +
  // model fallback + language retries): stacked 20 s timeouts used to
  // leave the call silent for 40 s+ on a bad provider day.
  const deadlineAt = Date.now() + deadlineMs;
  const provider = sttProvider();
  if (!provider || !buffer?.length) return null;
  mimeType = sniffAudioMimeType(buffer, mimeType);
  if (provider === 'legacy') {
    const res = await fetchImpl(`${config.STT_URL.replace(/\/$/, '')}/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': mimeType },
      body: buffer,
      signal: AbortSignal.timeout(Math.max(500, deadlineAt - Date.now())),
    }).catch(() => null);
    if (!res?.ok) { await cancelBody(res); return { error: 'provider' }; }
    const data = await readBoundedJson(res, STT_MAX_BYTES);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'provider' };
    const text = cleanTranscript(data.text, { audioBytes: buffer.length });
    return { text, language: data.language ?? null };
  }
  // The style prompt is in the language being transcribed: when the live
  // bubble already showed Hindi, an English prompt (from an 'en' account)
  // would bias Whisper back toward English. Otherwise the account language.
  const prompt = sttPrompt({ userLanguage: language ?? userLanguage, userName });
  // A language seen live (Hindi on screen) is used as is: transcribe, never translate.
  let out = await openaiTranscribe(buffer, { mimeType, prompt, deadlineAt, ...(language && { language }) });
  if (out.error) return out;
  // A prompt echo or a silence hallucination is dropped here, before any
  // language retry: the same silence must never be decoded twice, and it
  // must never be saved as a user message.
  let text = cleanTranscript(out.text, { audioBytes: buffer.length });
  if (!text) return { text: '', language: out.language };
  // Whisper's own silence signals: high no_speech_prob, or a middling one
  // with very low token confidence, on a short clip = noise/echo, not a
  // turn. (The old gate needed >0.9, so phantom phrases on quiet clips
  // sailed through.) Long real utterances are never dropped by this.
  if (isSilenceDecode(out, text)) return { text: '', language: out.language };
  if (language) {
    return { text, language: language === 'hi' ? 'hindi' : language === 'en' ? 'english' : language };
  }
  // The prompt's language leaked into the script (Whisper detected the
  // audio's language but wrote it in the prompt's script): decode once more
  // in the detected language, with a prompt in that language. Only when the
  // retry really lands in the target script is it kept, so a Hindi turn is
  // never replaced with phonetic English gibberish.
  const mismatch = scriptMismatchLang({ detected: out.language, text });
  if (mismatch) {
    const again = Date.now() < deadlineAt - 1500 ? await openaiTranscribe(buffer, {
      mimeType,
      language: mismatch,
      prompt: sttPrompt({ userLanguage: mismatch, userName }),
      deadlineAt,
    }) : { error: 'deadline' };
    if (!again.error && again.text) {
      const againText = cleanTranscript(again.text, { audioBytes: buffer.length });
      // The phantom/silence gates reapply to the retry decode too: a
      // retry must never resurrect what the first gate dropped.
      if (againText && isSilenceDecode(again, againText)) return { text: '', language: out.language };
      const fixed = mismatch === 'en' ? scriptOf(againText) !== 'devanagari' : scriptOf(againText) === 'devanagari';
      if (againText && fixed) {
        out = { ...again, language: mismatch === 'hi' ? 'hindi' : 'english' };
        text = againText;
      }
    }
  }
  // A turn the live bubble already showed in English must never be retried
  // as Hindi: Whisper mis-hearing English as Spanish (a Hindi lookalike)
  // is re-decoded as English instead.
  let retry = languageRetry({ detected: out.language, text, userLanguage });
  if (retry && turnHint === 'en') retry = 'en';
  if (retry) {
    // Hindi heard as Turkish / written in Urdu script: decode once more as Hindi.
    const again = Date.now() < deadlineAt - 1500
      ? await openaiTranscribe(buffer, { mimeType, language: retry, prompt: sttPrompt({ userLanguage: retry, userName }), deadlineAt })
      : { error: 'deadline' };
    if (!again.error && again.text) {
      const againText = cleanTranscript(again.text, { audioBytes: buffer.length });
      if (!againText || isSilenceDecode(again, againText)) return { text: '', language: out.language };
      out = { ...again, language: retry === 'hi' ? 'hindi' : retry === 'en' ? 'english' : retry };
      text = againText;
    }
  }
  return { text, language: out.language };
}

/* ---------------------------------------------------------------- TTS --- */

export const serverTtsConfigured = () => Boolean(config.TTS_PROVIDER === 'openai' && config.TTS_BASE_URL && config.TTS_API_KEY);

/** OpenAI-compatible POST <base>/audio/speech -> { buffer, mimeType } or null. */
export async function serverSpeech(text, { voice = config.TTS_VOICE, speed = 1 } = {}) {
  if (!serverTtsConfigured() || !String(text ?? '').trim()) return null;
  const res = await fetchImpl(`${config.TTS_BASE_URL.replace(/\/$/, '')}/audio/speech`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.TTS_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: config.TTS_MODEL, voice, input: text, response_format: 'mp3', speed }),
    signal: AbortSignal.timeout(30000),
  }).catch(() => null);
  if (!res?.ok) { await cancelBody(res); return null; }
  const buffer = await readBoundedBuffer(res, TTS_MAX_BYTES);
  if (!buffer?.length) return null; // over-cap or empty: no audio, caption fallback speaks
  return { buffer, mimeType: res.headers.get('content-type') || 'audio/mpeg' };
}
