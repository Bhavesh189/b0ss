/**
 * Call TTS provider interface — one fixed voice, complete parts only.
 *
 * Research verdict (2026-12-18): Pipecat/LiveKit/TEN/Vocode do not fit
 * the 1 GB Oracle VM (footprint/licence); their interruption patterns
 * are adapted in original code instead (generation epoch, spoken-so-far
 * commit, single-flight 1-chunk lookahead — see ttsQueue.js/voice.js).
 * The real bottleneck is Edge TTS itself: an unofficial endpoint that
 * throttles this VM's IP (13 ConnectionClosedBeforeAudio in one day,
 * first-audio up to 21 s). Azure Speech F0 (free tier, same Andrew
 * Multilingual voice) or Google Cloud TTS (free tier) fix that at the
 * root, but both need Bhavesh's own account + key.
 *
 * So this round: a clean provider interface with Edge as the only
 * active provider. Azure/Google adapters are implemented behind it and
 * activate ONLY when CALL_TTS_PROVIDER names them AND their key is set
 * (adding a key alone never switches the voice). Every provider obeys
 * the same contract:
 *
 *   provider.id                    'edge' | 'azure' | 'google'
 *   provider.configured()          boolean
 *   provider.voice                 the one fixed voice id it speaks
 *   provider.synthesize(text, { lang, timeoutMs, signal, priority,
 *                               scope, generation, deadlineMs })
 *     -> { buffer, mimeType, firstByteMs } | null
 *     Complete chunk or null — never a truncated part. `signal` is the
 *     turn's epoch abort (barge-in/supersede/hang-up).
 */
import { config } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { readBoundedBuffer, readBoundedJson } from '../lib/boundedBody.js';

/** Speech-audio cap, same as stt.js: a 3000-char line is ~1-2 MiB of mp3;
 *  buffering a misbehaving provider whole would balloon the 1 GB VM.
 *  Google wraps the audio in base64 JSON, so its reply cap is larger and
 *  the decoded audio is checked against the same 16 MiB. */
export const TTS_AUDIO_MAX_BYTES = 16 * 1024 * 1024;
const GOOGLE_TTS_JSON_MAX_BYTES = 24 * 1024 * 1024;
import { pronounce } from './speakable.js';
import { edgeConfigured, edgeSpeech, edgeSpeechHedgedStream } from './edgeVoice.js';
import { createSingleFlightQueue } from './ttsQueue.js';

const xmlEscape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Buffered complete read with stall guard; null on any truncation/over-cap. */
async function readComplete(res, { startedAt }) {
  if (!res?.ok) {
    await res?.body?.cancel?.().catch(() => {});
    return null;
  }
  const declared = Number(res.headers?.get?.('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > TTS_AUDIO_MAX_BYTES) {
    await res.body?.cancel?.().catch(() => {});
    return null;
  }
  const chunks = [];
  let bytes = 0;
  let firstByteMs = null;
  try {
    if (res.body?.getReader) {
      const reader = res.body.getReader();
      for (;;) {
        let stall;
        const read = await Promise.race([
          reader.read(),
          new Promise((_, reject) => { stall = setTimeout(() => reject(new Error('tts body stall')), 3000); }),
        ]).finally(() => clearTimeout(stall));
        if (read.done) break;
        if (!read.value?.length) continue;
        if (firstByteMs === null) firstByteMs = Date.now() - startedAt;
        bytes += read.value.length;
        if (bytes > TTS_AUDIO_MAX_BYTES) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(Buffer.from(read.value));
      }
    } else {
      const buffer = await readBoundedBuffer(res, TTS_AUDIO_MAX_BYTES);
      if (!buffer) return null;
      chunks.push(buffer);
      bytes = buffer.length;
      firstByteMs = Date.now() - startedAt;
    }
  } catch {
    return null; // truncated = failure, caller retries the whole part
  }
  if (bytes < 200) return null;
  return { buffer: Buffer.concat(chunks, bytes), mimeType: 'audio/mpeg', firstByteMs, bytes };
}

/* Edge: the current provider (unofficial endpoint via the sidecar). */
export const edgeProvider = {
  id: 'edge',
  get voice() { return config.EDGE_TTS_VOICE; },
  configured: () => edgeConfigured(),
  synthesize: (text, opts = {}) => edgeSpeech(text, opts),
  synthesizeHedged: (text, opts = {}) => edgeSpeechHedgedStream(text, opts),
};

/*
  Azure Speech (F0 free tier): official endpoint, same Andrew
  Multilingual neural voice, no IP throttling games. Needs
  AZURE_SPEECH_KEY + AZURE_SPEECH_REGION from Bhavesh's Azure account
  and CALL_TTS_PROVIDER=azure. Serialized through its own queue so the
  single-flight/epoch rules hold whichever provider is active.
*/
const azureQueue = createSingleFlightQueue({ maxQueued: 8 });
export const azureProvider = {
  id: 'azure',
  get voice() { return config.AZURE_SPEECH_VOICE; },
  configured: () => Boolean(config.AZURE_SPEECH_KEY && config.AZURE_SPEECH_REGION),
  async synthesize(text, { lang = 'en', timeoutMs = 8000, signal = null, priority = 1, scope = null, generation = null, deadlineMs = null } = {}) {
    if (!this.configured() || signal?.aborted) return null;
    const say = pronounce(String(text ?? ''), lang).slice(0, 3000);
    if (!say.trim()) return null;
    const release = await azureQueue.acquire({ priority, signal, scope, generation, deadlineMs });
    if (!release) return null;
    const startedAt = Date.now();
    try {
      const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US"><voice name="${xmlEscape(config.AZURE_SPEECH_VOICE)}">${xmlEscape(say)}</voice></speak>`;
      const res = await fetch(`https://${config.AZURE_SPEECH_REGION}.tts.speech.microsoft.com/cognitiveservices/v1`, {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': config.AZURE_SPEECH_KEY,
          'Content-Type': 'application/ssml+xml',
          'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
          'User-Agent': 'b0ss-api',
        },
        body: ssml,
        signal: signal ? AbortSignal.any([AbortSignal.timeout(Math.max(timeoutMs * 2, 8000)), signal]) : AbortSignal.timeout(Math.max(timeoutMs * 2, 8000)),
      }).catch((err) => { logger.debug({ err: err?.message }, 'azure tts failed'); return null; });
      return res ? readComplete(res, { startedAt }) : null;
    } finally {
      release();
    }
  },
};

/*
  Google Cloud Text-to-Speech (free tier): needs GOOGLE_TTS_API_KEY
  from Bhavesh's Google Cloud account and CALL_TTS_PROVIDER=google.
  Voice differs from Andrew (en-IN Neural2 by default) — switching is
  Bhavesh's decision, never automatic.
*/
const googleQueue = createSingleFlightQueue({ maxQueued: 8 });
export const googleProvider = {
  id: 'google',
  get voice() { return config.GOOGLE_TTS_VOICE; },
  configured: () => Boolean(config.GOOGLE_TTS_API_KEY),
  async synthesize(text, { lang = 'en', timeoutMs = 8000, signal = null, priority = 1, scope = null, generation = null, deadlineMs = null } = {}) {
    if (!this.configured() || signal?.aborted) return null;
    const say = pronounce(String(text ?? ''), lang).slice(0, 3000);
    if (!say.trim()) return null;
    const release = await googleQueue.acquire({ priority, signal, scope, generation, deadlineMs });
    if (!release) return null;
    const startedAt = Date.now();
    try {
      const languageCode = config.GOOGLE_TTS_VOICE.split('-').slice(0, 2).join('-') || 'en-IN';
      const res = await fetch('https://texttospeech.googleapis.com/v1/text:synthesize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': config.GOOGLE_TTS_API_KEY },
        body: JSON.stringify({
          input: { text: say },
          voice: { languageCode, name: config.GOOGLE_TTS_VOICE },
          audioConfig: { audioEncoding: 'MP3' },
        }),
        signal: signal ? AbortSignal.any([AbortSignal.timeout(Math.max(timeoutMs * 2, 8000)), signal]) : AbortSignal.timeout(Math.max(timeoutMs * 2, 8000)),
      }).catch((err) => { logger.debug({ err: err?.message }, 'google tts failed'); return null; });
      if (!res?.ok) {
        await res?.body?.cancel?.().catch(() => {});
        return null;
      }
      const data = await readBoundedJson(res, GOOGLE_TTS_JSON_MAX_BYTES);
      if (typeof data?.audioContent !== 'string' || !data.audioContent) return null;
      const buffer = Buffer.from(data.audioContent, 'base64');
      if (buffer.length < 200 || buffer.length > TTS_AUDIO_MAX_BYTES) return null;
      return { buffer, mimeType: 'audio/mpeg', firstByteMs: Date.now() - startedAt, bytes: buffer.length };
    } finally {
      release();
    }
  },
};

const PROVIDERS = { edge: edgeProvider, azure: azureProvider, google: googleProvider };

/**
 * The active call provider. Edge unless CALL_TTS_PROVIDER explicitly
 * names azure/google AND that provider is configured; a named but
 * unconfigured provider falls back to Edge (never silence, never a
 * surprise voice switch from a stray key).
 */
export function activeTtsProvider() {
  const named = String(config.CALL_TTS_PROVIDER ?? '').toLowerCase();
  if ((named === 'azure' || named === 'google') && PROVIDERS[named].configured()) return PROVIDERS[named];
  return edgeProvider;
}

export const callTtsConfigured = () => activeTtsProvider().configured();
