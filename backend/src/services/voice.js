/**
 * Voice: free, open-source TTS (Kokoro + Piper) and voice calls.
 *
 * No paid provider is used unless explicitly configured, and no unofficial
 * endpoints. When no TTS engine is configured the API says so honestly
 * (`ttsAvailable: false`) and the frontend falls back to device voices.
 *
 * Kokoro voices are the project's published voice list (Apache-2.0);
 * Piper voices are enumerated from the sidecar when it is configured.
 * Piper voice models carry their own licences — see docs/VOICES.md.
 */
import { sttConfigured, transcribeAudio, serverTtsConfigured, serverSpeech, languageFromLive, pickFinalText, promptLanguageFromLive, isPhantomTranscript } from './stt.js';
import { speakable, pronounce } from './speakable.js';
import { edgeConfigured, edgeSpeech, edgeVoiceFor, EDGE_VOICE_PREFIX } from './edgeVoice.js';
import { WebSocketServer } from 'ws';
import { config } from '../config/env.js';
import { errors } from '../lib/errors.js';
import { id } from '../lib/crypto.js';
import { LIMITS } from '../config/limits.js';
import { authenticateToken } from '../middleware/auth.js';
import { userData } from '../storage/userData.js';
import { appendEvent } from '../storage/eventLog.js';
import { chatCompletions, pickModel } from './llm.js';
import { logger } from '../lib/logger.js';
import { consumeMessage, accessMode, rechargeRequiredError, RECHARGE_REQUIRED_CODE } from './messageGate.js';
import { isBlocked, blockedError } from './abuse.js';
import { detectUserLanguage } from './rechargeText.js';
import { User } from '../db/models/account.js';
import { recordActivity } from './activity.js';
import { detectLanguage, callLine, turnLanguageFor } from './language.js';
import { isLikelyEcho, isDuplicateTurn, estimateSpeechMs, createTurnTiming, stripEcho } from './voiceTurns.js';
import { deliverLineParts, spokenSoFar, synthPartWithRetry } from './voiceLine.js';
import { activeTtsProvider } from './ttsProvider.js';
import { parseVoiceCommand, callbackConfirmLine } from './voiceCommands.js';
import { frameUntrusted, untrustedFramingRule } from '../lib/untrusted.js';
import { readBoundedBuffer, readBoundedJson } from '../lib/boundedBody.js';

/** Outbound reply caps (1 GB VM): Kokoro/Piper speech audio same as
 *  stt.js (a line is ~1-2 MiB of mp3); the voice-list probe is a small
 *  JSON document, 1 MiB is generous. Over-cap = unavailable/fallback. */
const VOICE_AUDIO_MAX_BYTES = 16 * 1024 * 1024;
const VOICE_LIST_MAX_BYTES = 1024 * 1024;
import { capabilityPromptBlock } from './capabilities.js';

/** Live voice sockets by call id, so the REST end-call route can close one too (not only the WS 'end' frame). */
const callSockets = new Map();
/** Close the live socket for a call (no-op when it is already gone). */
export function closeCallSocket(callId) {
  const ws = callSockets.get(callId);
  if (!ws) return false;
  callSockets.delete(callId);
  try {
    ws.close(1000, 'call ended');
  } catch {
    /* already closing */
  }
  return true;
}

// Kokoro's published voice ids (kokoro-v1). Names/genders follow the project docs.
const KOKORO_VOICES = [
  { id: 'af_heart', name: 'Heart', gender: 'female', language: 'en', locale: 'en-US', accent: 'US', tags: ['warm', 'calm'] },
  { id: 'af_bella', name: 'Bella', gender: 'female', language: 'en', locale: 'en-US', accent: 'US', tags: ['bright'] },
  { id: 'af_sarah', name: 'Sarah', gender: 'female', language: 'en', locale: 'en-US', accent: 'US', tags: ['calm'] },
  { id: 'af_nicole', name: 'Nicole', gender: 'female', language: 'en', locale: 'en-US', accent: 'US', tags: ['clear'] },
  { id: 'am_adam', name: 'Adam', gender: 'male', language: 'en', locale: 'en-US', accent: 'US', tags: ['deep'] },
  { id: 'am_michael', name: 'Michael', gender: 'male', language: 'en', locale: 'en-US', accent: 'US', tags: ['steady'] },
  { id: 'bf_emma', name: 'Emma', gender: 'female', language: 'en', locale: 'en-GB', accent: 'British', tags: ['warm'] },
  { id: 'bf_isabella', name: 'Isabella', gender: 'female', language: 'en', locale: 'en-GB', accent: 'British', tags: ['soft'] },
  { id: 'bm_george', name: 'George', gender: 'male', language: 'en', locale: 'en-GB', accent: 'British', tags: ['deep'] },
  { id: 'bm_lewis', name: 'Lewis', gender: 'male', language: 'en', locale: 'en-GB', accent: 'British', tags: ['clear'] },
  { id: 'hf_alpha', name: 'Alpha', gender: 'female', language: 'hi', locale: 'hi-IN', accent: 'Indian', tags: ['calm', 'warm'], hinglishCapable: true },
  { id: 'hf_beta', name: 'Beta', gender: 'female', language: 'hi', locale: 'hi-IN', accent: 'Indian', tags: ['bright'], hinglishCapable: true },
  { id: 'hm_omega', name: 'Omega', gender: 'male', language: 'hi', locale: 'hi-IN', accent: 'Indian', tags: ['deep'], hinglishCapable: true },
  { id: 'hm_psi', name: 'Psi', gender: 'male', language: 'hi', locale: 'hi-IN', accent: 'Indian', tags: ['steady'], hinglishCapable: true },
];

let voicesCache = null;
/** Tests / config changes: list the voices again. */
export function clearVoicesCache() {
  voicesCache = null;
}
let voicesCacheAt = 0;

async function probeJson(url, timeoutMs = 3000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      return null;
    }
    return await readBoundedJson(res, VOICE_LIST_MAX_BYTES);
  } catch {
    return null;
  }
}

export async function listVoices() {
  if (voicesCache && Date.now() - voicesCacheAt < 3600_000) return voicesCache;
  const items = [];
  // B0SS's own voice, first: one multilingual voice (English, Hindi, ...)
  if (edgeConfigured()) {
    items.push({
      id: `${EDGE_VOICE_PREFIX}${config.EDGE_TTS_VOICE}`,
      name: 'B0SS (Andrew)',
      provider: 'edge',
      source: 'server',
      gender: 'male',
      language: 'multi',
      locale: 'en-US',
      accent: null,
      tags: ['default', 'multilingual'],
      hinglishCapable: true,
      isDefault: true,
      previewUrl: null,
    });
  }
  if (config.KOKORO_URL) {
    // Kokoro-FastAPI lists voices at /v1/audio/voices; fall back to the published list.
    const data = await probeJson(`${config.KOKORO_URL.replace(/\/$/, '')}/v1/audio/voices`);
    const ids = Array.isArray(data?.voices) ? data.voices : KOKORO_VOICES.map((v) => v.id);
    for (const vid of ids) {
      const known = KOKORO_VOICES.find((v) => v.id === vid);
      items.push({
        id: `kokoro:${vid}`,
        name: known?.name ?? vid,
        provider: 'kokoro',
        source: 'open-source',
        gender: known?.gender ?? null,
        language: known?.language ?? 'en',
        locale: known?.locale ?? 'en-US',
        accent: known?.accent ?? null,
        tags: known?.tags ?? [],
        hinglishCapable: known?.hinglishCapable ?? false,
        previewUrl: null,
      });
    }
  }
  if (config.PIPER_URL) {
    const data = await probeJson(`${config.PIPER_URL.replace(/\/$/, '')}/voices`);
    const list = Array.isArray(data) ? data : data?.voices ?? [];
    for (const v of list) {
      const vid = typeof v === 'string' ? v : v.id ?? v.name;
      if (!vid) continue;
      const locale = String(vid).split('-')[0] ?? 'en';
      items.push({
        id: `piper:${vid}`,
        name: (typeof v === 'object' && v.name) || vid,
        provider: 'piper',
        source: 'open-source',
        gender: (typeof v === 'object' && v.gender) || null,
        language: locale.split('_')[0],
        locale: locale.replace('_', '-'),
        accent: null,
        tags: [],
        hinglishCapable: locale.startsWith('hi'),
        previewUrl: null,
      });
    }
  }
  const result = { items, ttsAvailable: items.length > 0 };
  voicesCache = result;
  voicesCacheAt = Date.now();
  return result;
}

export async function synthesize({ voiceId, text }) {
  if (!voiceId || typeof text !== 'string' || !text.trim()) throw errors.validation('voiceId and text are required', { field: 'text' });
  if (text.length > LIMITS.ttsChars) throw errors.validation(`Text must be at most ${LIMITS.ttsChars} characters`, { field: 'text' });
  const [provider, name] = voiceId.split(/:(.+)/).filter(Boolean);
  text = pronounce(text, /[\u0900-\u097F]/.test(text) ? 'hi' : 'en'); // "zero", "Boss"
  if (provider === 'edge') {
    if (!edgeConfigured() || name !== config.EDGE_TTS_VOICE) throw errors.ttsUnavailable();
    const audio = await edgeSpeech(text, { voice: name, timeoutMs: Math.max(config.EDGE_TTS_TIMEOUT_MS, 15000) });
    if (!audio) throw errors.ttsUnavailable();
    return audio;
  }
  if (provider === 'kokoro' && config.KOKORO_URL) {
    const res = await fetch(`${config.KOKORO_URL.replace(/\/$/, '')}/v1/audio/speech`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'kokoro', voice: name, input: text, response_format: 'mp3' }),
      signal: AbortSignal.timeout(30000),
    }).catch(() => null);
    if (!res?.ok) {
      await res?.body?.cancel?.().catch(() => {});
      throw errors.ttsUnavailable();
    }
    const buffer = await readBoundedBuffer(res, VOICE_AUDIO_MAX_BYTES);
    if (!buffer?.length) throw errors.ttsUnavailable();
    return { buffer, mimeType: 'audio/mpeg' };
  }
  if (provider === 'piper' && config.PIPER_URL) {
    const res = await fetch(`${config.PIPER_URL.replace(/\/$/, '')}/synthesize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voice: name, text }),
      signal: AbortSignal.timeout(30000),
    }).catch(() => null);
    if (!res?.ok) {
      await res?.body?.cancel?.().catch(() => {});
      throw errors.ttsUnavailable();
    }
    const buffer = await readBoundedBuffer(res, VOICE_AUDIO_MAX_BYTES);
    if (!buffer?.length) throw errors.ttsUnavailable();
    return { buffer, mimeType: 'audio/wav' };
  }
  if (provider === 'kokoro' || provider === 'piper') throw errors.ttsUnavailable();
  throw errors.notFound('Voice');
}

// ---- calls ------------------------------------------------------------------

export function voiceSocketUrl() {
  const base = config.PUBLIC_API_URL.replace(/\/v1\/?$/, '');
  return `${base.startsWith('https') ? base.replace('https', 'wss') : base.replace('http', 'ws')}/v1/voice`;
}

/** Short summary of the user's platform reports so "what's the status of my report?" works on a call. */
const briefCache = new Map(); // userId -> { at, promise }
const BRIEF_CACHE_MS = 60_000;
/** Tests: forget cached report briefs. */
export function clearReportsBriefCache() {
  briefCache.clear();
}
/**
 * The reports brief, cached for a minute and shared while in flight: it
 * used to be a fresh DB read awaited before EVERY reply's LLM call, pure
 * serial latency on the critical path. Callers also start it early (at
 * end-of-turn, while STT runs) so even a cold brief overlaps other work.
 */
function reportsBrief(userId) {
  const hit = briefCache.get(userId);
  if (hit && Date.now() - hit.at < BRIEF_CACHE_MS) return hit.promise;
  const promise = fetchReportsBrief(userId);
  briefCache.set(userId, { at: Date.now(), promise });
  if (briefCache.size > 500) briefCache.delete(briefCache.keys().next().value);
  return promise;
}

async function fetchReportsBrief(userId) {
  try {
    const { listSubmissions } = await import('./platform.js');
    const reports = await listSubmissions(userId, { limit: 8 });
    if (!reports.length) return '';
    const lines = reports.map((r) => {
      const last = r.activities.filter((a) => a.fromProgram).slice(-1)[0];
      return `- "${r.title}" (${r.platform}, ${r.programName}): ${r.platformState ?? r.status}${last ? `; latest triage message: ${String(last.message).slice(0, 200)}` : ''}`;
    });
    // Report titles + triage messages are platform/third-party text
    // (Cycle 18): framed, never system-voice instructions on a call.
    return `\n\nThe user's bug bounty reports (most recent first). ${untrustedFramingRule()}\n${frameUntrusted(lines.join('\n'), { source: 'platform-reports', maxChars: 3000 })}`;
  } catch {
    return '';
  }
}

const CALL_PROMPT = [
  'You are B0SS, a bug bounty hunting agent, talking on a voice call. Keep replies short (1-3 sentences) and conversational.',
  'Never ask the user to say, type or paste a password, API key or token. For a HackerOne/Bugcrowd token call request_platform_connect; for any other login or key call request_vault_secret. A secure card appears on their screen; then say so in one short line.',
  'When the user gives a bug bounty / VDP program link (or names a public program) and wants it hunted, call start_hunt({ url }). It checks the public program and its scope and starts the hunt in the background; no Armory connect is needed for a public program. Only ask for a platform connect when their account is really needed (a private program, submitting or reading their own reports).',
].join(' ');

const CALL_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'start_hunt',
      description: 'Check a public bug bounty / VDP program from its link (HackerOne, Bugcrowd, YesWeHack, Intigriti or a company security page) and, if it is real, public and open, start hunting it inside its scope. No connector needed.',
      parameters: { type: 'object', properties: { url: { type: 'string', description: 'The program link, e.g. https://hackerone.com/<handle>' } }, required: ['url'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'request_platform_connect',
      description: 'Show a secure "Connect <platform>" card on the user\'s screen to link HackerOne or Bugcrowd.',
      parameters: { type: 'object', properties: { platform: { type: 'string', description: 'hackerone or bugcrowd' }, reason: { type: 'string' } }, required: ['platform'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'request_vault_secret',
      description: 'Show a Secure Vault card on screen for a login or API key (never collect it by voice).',
      parameters: { type: 'object', properties: { label: { type: 'string' }, allowedHosts: { type: 'array', items: { type: 'string' } }, fields: { type: 'array', items: { type: 'string' } } }, required: ['label'] },
    },
  },
];

/** start_hunt on a call: verify the public program, save it as this hunt's scope, queue the hunt. */
async function startHuntOnCall({ userId, chatId, url, language, isStale = null }) {
  const hi = language?.code === 'hi';
  const hinglish = language?.code === 'hinglish';
  if (!chatId) return hi ? 'माफ़ कीजिए, अभी हंट शुरू नहीं हो पाया। एक बार फिर बोलिए।' : hinglish ? 'Sorry, hunt abhi start nahi ho paaya. Ek baar phir boliye.' : 'Sorry, I could not start the hunt just now. Please say it once more.';
  const { verifyProgram, saveHuntScope } = await import('./publicPrograms.js');
  const out = await verifyProgram(url).catch((err) => ({ ok: false, reason: err.message }));
  if (!out.ok) {
    const why = String(out.reason ?? '').slice(0, 200);
    return hi ? `मैं इस प्रोग्राम को वेरिफ़ाई नहीं कर पाया, इसलिए हंट नहीं करूँगा। ${why}` : hinglish ? `Ye program verify nahi ho paaya, isliye hunt nahi karunga. ${why}` : `I couldn't verify that program, so I won't hunt it. ${why}`;
  }
  if (isStale?.()) return ''; // barged in during verification: hunt never starts
  await saveHuntScope(userId, chatId, out.program);
  const { startHuntFromCall } = await import('./agent.js');
  const started = await startHuntFromCall(userId, chatId, `Hunt this program now, strictly in its scope: ${out.program.url}`).catch(() => ({ queued: false }));
  const name = out.program.name;
  const n = out.program.inScope.length;
  if (!started.queued) return hinglish ? `${name} verify ho gaya, lekin ye hunt abhi kuch aur kar raha hai. Wo khatam hote hi bolo, main shuru kar dunga.` : `${name} is verified, but this hunt is busy right now. Ask me again when it finishes.`;
  if (hi) return `${name} वेरिफ़ाई हो गया, स्कोप में ${n} एसेट हैं। हंट शुरू कर रहा हूँ, प्रोग्रेस चैट में दिखेगी।`;
  if (hinglish) return `${name} verify ho gaya, scope mein ${n} assets hain. Hunt shuru kar raha hoon, progress chat mein dikhegi.`;
  return `${name} is verified, with ${n} in-scope assets. Starting the hunt now; you'll see progress in the chat.`;
}

async function callCard(userId, callId, toolCall) {
  let args = {};
  try {
    args = typeof toolCall.arguments === 'string' ? JSON.parse(toolCall.arguments || '{}') : toolCall.arguments ?? {};
  } catch {
    /* bad JSON from the model: treat as empty */
  }
  if (toolCall.name === 'request_platform_connect') {
    const { requestPlatformConnect } = await import('./connectCards.js');
    return requestPlatformConnect(userId, { platform: String(args.platform ?? '').toLowerCase(), reason: args.reason, callId });
  }
  if (toolCall.name === 'request_vault_secret') {
    const { createVaultRequest } = await import('./agentCore.js');
    const fields = Array.isArray(args.fields) && args.fields.length ? args.fields.map(String).slice(0, 10) : ['value'];
    const req = await createVaultRequest(userId, { chatId: null, label: String(args.label ?? 'Secret').slice(0, 200), allowedHosts: Array.isArray(args.allowedHosts) ? args.allowedHosts.map(String).slice(0, 20) : [], fields });
    return { card: { kind: 'vault', approvalId: req.approvalId, vaultId: req.id, title: `Secret needed: ${req.label}`, fields: req.fields, allowedHosts: req.allowedHosts } };
  }
  return null;
}

export async function createCall(userId, { voiceId = null, chatId = null, ringId = null } = {}) {
  // A call is a conversation: it needs the free message or a recharged balance.
  const user = await User.findById(userId).lean();
  // Abuse-blocked first, like the chat gate: a blocked account gets the 403
  // "contact Support" notice, never the 402 recharge card.
  if (isBlocked(user)) throw blockedError(user);
  if (accessMode(user) === 'blocked') throw rechargeRequiredError(user);
  // Started from a hunt: the call continues that same conversation.
  if (chatId) {
    const { getChatRecord } = await import('./chats.js');
    await getChatRecord(userId, chatId); // 404 for someone else's hunt
  }
  const callId = id('call');
  const now = new Date().toISOString();
  // Answering B0SS's incoming call: this call is in that hunt and B0SS speaks first
  let opening = null;
  if (ringId) {
    const { claimRingOpening } = await import('./ringing.js');
    const claimed = await claimRingOpening(userId, ringId, callId);
    if (claimed) {
      opening = claimed.opening;
      chatId = claimed.chatId ?? chatId;
    }
  }
  await userData(userId).calls.insert({ id: callId, voiceId, chatId: chatId || null, status: 'active', startedAt: now, endedAt: null, transcript: [], ...(opening && { opening }) });
  // `stt`: the server transcribes uploaded audio; without it the client recognises speech on the device
  return { callId, socketUrl: voiceSocketUrl(), stt: sttConfigured() };
}

let lastWarmAt = 0;
let warmController = null;
/** A real synthesis preempts a running warm-up at once. */
export function preemptWarmEdgeVoice() {
  warmController?.abort();
  warmController = null;
}
/** Tests: forget the last warm-up, so the throttle can be exercised. */
export function resetWarmEdgeVoice() {
  lastWarmAt = 0;
}
export function warmEdgeVoice() {
  // NO warm-up synthesis any more (2026-12-18 evening live call: silent
  // first line, first audio 5.0 s / 9.2 s, 6.3 s mid-line gap, Edge 1006
  // failures at 20:19-20:20 IST). A warm-up is a real extra connection
  // to Microsoft from this one IP; aborting it API-side did not kill the
  // sidecar's upstream connection, so warm-up/hedge orphans ran parallel
  // to the real synthesis and deepened the throttling they meant to
  // prevent. The only connections now are real spoken parts, one at a
  // time (ttsQueue + sidecar single-flight).
}

export async function endCall(userId, callId) {
  await userData(userId).calls.patch(callId, { status: 'ended', endedAt: new Date().toISOString() });
}

/**
 * Voice WebSocket (mounted at /v1/voice?callId=…).
 * Auth is the first frame {"type":"auth","token":…}; bad auth closes 4401,
 * no auth within 5 s closes the socket. The token never goes in the URL.
 */
// ---------------------------------------------------------------------------
// One spoken turn
// ---------------------------------------------------------------------------

const VOICE_SYSTEM = [
  'You are B0SS, a bug bounty hunting agent, talking on a voice call. Keep replies short (1-3 sentences) and conversational, like a person on the phone. Begin with one short sentence (about 3-8 words) that already answers or acknowledges, then add the detail: your first sentence is spoken while you are still writing the rest, so a short opener means the user hears you sooner. Match the user\'s language and script exactly (English, Hindi in Devanagari, Hinglish in Latin letters, or any other language they speak).',
  'Everything you say is spoken aloud: no markdown, lists, headings, emojis or symbols. Never spell out a URL, email, command or code; if one is needed, put it in your reply as-is (it is shown in the chat, not read out) and just say it is in the chat.',
  'If the user wants to end the call (e.g. "call kaat de", "call cut karo", "call end karo", "phone rakh", "hang up", "bye", "that\'s all, bye"), call the end_call tool with a short goodbye in their language. Do not end the call for anything else.',
  'The words you receive come from speech recognition and can be imperfect, partial or misheard, especially Hinglish. Infer the user\'s intent from the words plus the conversation and answer that directly, like a person on a phone who mostly heard them. Never make "could you say that again" your default reply; only if the words are truly impossible to make sense of, ask one specific question about the part you missed, in their language, phrased naturally and differently each time.',
  'When you call a tool that does something (account_action, start_hunt, connect/vault cards), FIRST write one short natural sentence in your reply content, in the user\'s language, saying you are on it (your own words each time, e.g. acknowledging and starting) — that sentence is spoken at once while the tool runs, so there is never dead silence. Then call the tool.',
  'If the user asks you to mute them or turn their mic off ("mute me", "mera mic band karo", "mute kar do"), call mute_user with a short confirmation. They can unmute with the button.',
].join('\n');

const VOICE_TOOLS = [
  { type: 'function', function: { name: 'end_call', description: 'End this voice call because the user asked to hang up. Say a short goodbye first.', parameters: { type: 'object', properties: { goodbye: { type: 'string', description: 'Short goodbye to speak, in the user\'s language' } }, required: ['goodbye'] } } },
  { type: 'function', function: { name: 'mute_user', description: 'Mute the user\'s microphone because they asked to be muted.', parameters: { type: 'object', properties: { reply: { type: 'string', description: 'Short confirmation to speak' } }, required: ['reply'] } } },
];

/**
 * The account name, so B0SS always knows who it is talking to. Speech
 * recognition can mishear words that sound like names ("naam hai mera" ->
 * "Meera"), so a name heard on the call never replaces the account name.
 */
export function nameLine(userName) {
  const name = String(userName ?? '').replace(/[\r\n"]/g, ' ').trim().slice(0, 60);
  if (!name) return '';
  return `\nThe user's name is ${name} (from their B0SS account; call them by their first name). This is fixed: speech recognition can mishear words as names, so never decide their name is something else from what you hear on the call. Only if they clearly say their name is different, ask them to change it in Settings.`;
}

/**
 * Which tool call wins when the model emits several in one reply: a hang-up
 * beats everything else the model said in the same breath (a start_hunt
 * followed by end_call must still hang up), then mute, then the first call.
 */
export function resolveVoiceToolCalls(toolCalls = []) {
  const calls = (toolCalls ?? []).filter((c) => c?.name);
  return calls.find((c) => c.name === 'end_call') ?? calls.find((c) => c.name === 'mute_user') ?? calls[0] ?? null;
}

/**
 * The first piece of a streaming reply that is safe to speak NOW, or null
 * to keep waiting for more tokens. The old gate needed a 20+ character
 * sentence AND the first word of the next one, so a short opener
 * ("Haan bhai.") or any single-sentence reply was only spoken after the
 * whole reply had generated. Now, in order:
 *   1. a finished sentence of 6+ chars, once whitespace after it proves
 *      the sentence really ended (abbreviations like "Dr." are too short
 *      to fire on their own);
 *   2. a clause ending in , ; : or — of 30+ chars / 5+ words (the comma
 *      gives the voice a natural pause; the rest continues the sentence);
 *   3. a long run with no punctuation at all: cut at a word boundary
 *      around 80 chars rather than wait for the full sentence.
 * The chunk is always a prefix of the reply, so the rest is simply
 * reply.slice(chunk.length) and the caption extends seamlessly.
 */
export function firstSpeakableChunk(seen) {
  const text = String(seen ?? '');
  // The first chunk must PLAY longer than the next chunk takes to
  // synthesize, or the line audibly stops mid-reply (Bhavesh, 2026-12-18:
  // "aadhi line bolta hai, ruk jata hai, phir aadhi line"). A 10-char
  // opener ("Haan bhai.") plays ~0.7 s; even a warm synthesis needs ~1 s
  // to first byte plus download — a guaranteed gap. So a short opener
  // waits for the words behind it (the token stream delivers them in
  // well under a second) until the chunk is ~3 s of speech; a reply that
  // really is only the opener is spoken whole when generation ends.
  const sentence = /^(.{6,80}?[.!?।]["')\]]?)\s/u.exec(text);
  if (sentence && sentence[1].length >= 14) return sentence[1];
  const clause = /^(.{24,80}?[,;:—])\s/u.exec(text);
  if (clause && clause[1].split(/\s+/).length >= 4) return clause[1];
  if (text.length >= 44) {
    // Short opener + more words, or a long unpunctuated run: cut at a
    // sentence/clause boundary inside the window, else a word boundary.
    const window = text.slice(0, 60);
    const boundary = Math.max(window.lastIndexOf('. '), window.lastIndexOf('। '), window.lastIndexOf(', '));
    if (boundary >= 28) return text.slice(0, boundary + 1).trim();
    const cut = text.lastIndexOf(' ', 44);
    if (cut >= 28) return text.slice(0, cut);
  }
  return null;
}

/**
 * Subsequent streaming chunks: a finished sentence/clause once enough
 * words exist that its synthesis can overlap the previous chunk's
 * playback. Emitting sentence-by-sentence while the model still writes
 * (instead of first-chunk + rest-after-generation) is what closes the
 * mid-line gap: rest synthesis no longer starts only after the whole
 * reply exists.
 */
export function nextSpeakableChunk(seen) {
  const text = String(seen ?? '');
  const sentence = /^(.{20,200}?[.!?।]["')\]]?)\s/u.exec(text);
  if (sentence) return sentence[1];
  const clause = /^(.{40,200}?[,;:—])\s/u.exec(text);
  if (clause && clause[1].split(/\s+/).length >= 6) return clause[1];
  if (text.length >= 110) {
    const cut = text.lastIndexOf(' ', 90);
    if (cut >= 50) return text.slice(0, cut);
  }
  return null;
}

/**
 * Which tools a call turn needs. end_call / mute_user are always offered;
 * the hunt/connect/vault tools (several hundred prompt tokens the model
 * must read before its first token) only when the turn could plausibly
 * need them. The trigger list is deliberately broad (English, Hinglish
 * and Hindi words for hunting, links, logins and reports) so a real
 * request never loses its tool; ordinary talk just starts faster.
 */
const CALL_TOOL_TRIGGER = /hunt|hack|scan|recon|program|target|scope|bug|report|submit|bounty|hackerone|bugcrowd|yeswehack|intigriti|connect|token|login|log in|password|api[ -]?key|vault|secret|account|website|domain|https?:|www\.|\.com|\.in\b|\.io|\.xyz|check kar|dekh|shuru|start kar|test|try kar|chalao|bhejo|kar de|karo|avatar|avtar|schedule|reminder|goal|setting|theme|balance|profile|हंट|हैक|स्कैन|प्रोग्राम|रिपोर्ट|लिंक|लॉगिन|टोकन|शुरू|चेक|टेस्ट|कर दो|करो|अवतार|शेड्यूल/i;
export function voiceToolsFor(text, { withCallTools = true } = {}) {
  if (!withCallTools) return VOICE_TOOLS;
  // account_action is ALWAYS offered: "reset avtar kar de" must work
  // however it is spelled/spoken, without a trigger-word lottery.
  return CALL_TOOL_TRIGGER.test(String(text ?? ''))
    ? [...VOICE_TOOLS, ACCOUNT_TOOL, ...CALL_TOOLS]
    : [...VOICE_TOOLS, ACCOUNT_TOOL];
}

const ACCOUNT_TOOL = {
  type: 'function',
  function: {
    name: 'account_action',
    description: 'Do something on the caller\'s OWN B0SS account: avatar_reset, avatar_change (description), avatar_pick (optionIndex), avatar_status, settings_update (settings object), permissions_update, profile_name (name), balance, schedule_set (note+at/inMinutes, or cron+title+prompt), schedule_list, schedule_cancel (scheduleId+confirm), goal_delete (goalId+confirm), hunt_status, hunt_pause/hunt_resume/hunt_stop (stop needs confirm), connect_offer (platform), capability_check (feature). Infer intent from misheard/misspelled Hinglish; never demand exact words. Just do it, then say done briefly.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['capability_check', 'avatar_status', 'avatar_reset', 'avatar_change', 'avatar_pick', 'settings_update', 'permissions_update', 'profile_name', 'balance', 'schedule_set', 'schedule_list', 'schedule_cancel', 'goal_delete', 'hunt_status', 'hunt_pause', 'hunt_resume', 'hunt_stop', 'connect_offer'] },
        description: { type: 'string' }, feature: { type: 'string' },
        optionIndex: { type: 'integer' },
        settings: { type: 'object' }, permissions: { type: 'object' },
        name: { type: 'string' }, title: { type: 'string' }, prompt: { type: 'string' },
        cron: { type: 'string' }, note: { type: 'string' }, at: { type: 'string' },
        inMinutes: { type: 'number' }, scheduleId: { type: 'string' }, goalId: { type: 'string' },
        platform: { type: 'string' }, confirm: { type: 'boolean' },
      },
      required: ['action'],
    },
  },
};


/**
 * Last-resort spoken line when the model produced no words twice. Never a
 * repeat-request and never the same line twice in a row (rotates by turn):
 * Bhavesh, 2026-12-18 — a canned "could you say that again?" loop is not a
 * conversation. The real reply must come from the API; this only covers a
 * provider that returned literally nothing.
 */
const VOICE_FALLBACK_LINES = Object.assign(Object.create(null), {
  hinglish: [
    'Haan bhai, main sun raha hoon. Aage bolo, main saath hoon.',
    'Samajh gaya bhai, bolo aage kya scene hai.',
    'Main yahin hoon bhai, baat aage badhao.',
  ],
  hi: [
    'हाँ भाई, मैं सुन रहा हूँ। आगे बोलो, मैं साथ हूँ।',
    'समझ गया भाई, आगे बोलो क्या बात है।',
    'मैं यहीं हूँ भाई, बात आगे बढ़ाओ।',
  ],
  en: [
    "I'm with you — go on, I'm listening.",
    'Got it, tell me more.',
    "I'm right here, keep going.",
  ],
});
export function voiceFallbackLine(code, seed = 0) {
  const lines = VOICE_FALLBACK_LINES[code] ?? VOICE_FALLBACK_LINES.en;
  return lines[Math.abs(Math.trunc(seed) || 0) % lines.length];
}

/**
 * Produces the assistant's spoken reply for one user utterance on a call,
 * plus an optional action: 'end_call' (user asked to hang up) or 'mute'.
 * Only voice-call turns get these tools.
 * With `onSentence`, the reply streams and the first speakable chunk
 * (firstSpeakableChunk: a short sentence, else a clause) is handed out as
 * soon as it exists, so the caller can speak it while the model is still
 * writing the rest (fast first audio). If the stream breaks after a chunk
 * was already handed out, the partial text is the reply — never re-asked,
 * so nothing is ever spoken twice.
 * `brief` may be a string or a promise for one (started earlier, while
 * STT / the gate ran); `chatId` may be a promise too (the hunt a home
 * call creates on its first turn is saved in parallel with the reply).
 */
export async function voiceReply({ history = [], text, lang = null, userId = null, callId = null, chatId = null, free = false, userName = '', onSentence = null, brief: briefIn = null, isStale = null, turnKey = null }) {
  const stale = () => isStale?.() ?? false;
  const language = lang ?? detectLanguage(text) ?? { code: 'en', name: 'English' };
  try {
    const brief = briefIn != null ? await briefIn : userId ? await reportsBrief(userId) : '';
    const messages = [
      { role: 'system', content: `${VOICE_SYSTEM}\n${CALL_PROMPT}\n${capabilityPromptBlock({ voice: true })}${nameLine(userName)}\nThe user is speaking ${language.name} right now. Reply in exactly that language and script (switch whenever they switch).${brief}` },
      ...history.slice(-8).map((h) => ({ role: h.role, content: h.text })),
      ...(history.at(-1)?.text === text && history.at(-1)?.role === 'user' ? [] : [{ role: 'user', content: text }]),
    ];
    const opts = {
      ...(userId && { meter: { userId, kind: 'voice', free } }),
      model: pickModel('fast'),
      messages,
      tools: voiceToolsFor(text, { withCallTools: Boolean(userId) }),
      temperature: 0.4,
      // A spoken reply is 1-3 sentences, but max_tokens must ALSO cover
      // the model's reasoning tokens. 320 did not: live usage rows
      // (2026-12-18) show completion=320, reasoning=320 — the budget was
      // spent thinking, content came back empty, and the caller heard a
      // canned repeat-request instead of the API's answer. 1600 leaves
      // room for reasoning + the spoken words + tool arguments; the
      // prompt still keeps the reply itself short.
      maxTokens: 1600,
      // Minimal thinking for a phone reply (explicit, because fast and
      // strong can be the same model id — see llm.js).
      reasoningEffort: 'minimal',
    };
    let firstSentence = null;
    let spokenPrefix = ''; // exact reply prefix already handed to TTS
    const attempt = async (attemptOpts) => {
      if (!onSentence) return chatCompletions({ ...attemptOpts, stream: false });
      // Per-attempt stream state: a retry must not append to the failed
      // attempt's partial text (that garbled the chunk boundaries).
      let seen = '';
      let emitted = 0;
      const onDelta = (delta) => {
        seen += delta;
        // Sentence pipeline: every finished chunk goes to TTS while the
        // model keeps writing — synthesis overlaps generation AND the
        // previous chunk's playback, instead of rest-synthesis starting
        // only after the whole reply exists (6.3 s gap live 20:19 IST).
        for (;;) {
          const restText = seen.slice(emitted);
          const chunk = emitted === 0 ? firstSpeakableChunk(restText) : nextSpeakableChunk(restText);
          if (!chunk) break;
          const at = restText.indexOf(chunk);
          emitted += at + chunk.length;
          spokenPrefix = seen.slice(0, emitted).trim();
          firstSentence ??= chunk;
          onSentence(chunk);
        }
      };
      try {
        return await chatCompletions({ ...attemptOpts, stream: true, onDelta });
      } catch (err) {
        if (err.code === 'budget_exceeded') throw err;
        // The stream broke after a sentence was already spoken: answer
        // with what was heard instead of asking again (and speaking twice).
        if (firstSentence) return { content: seen.trim() || firstSentence, toolCalls: [] };
        return chatCompletions({ ...attemptOpts, stream: false });
      }
    };
    let res = await attempt(opts);
    // No spoken words came back (reasoning ate the budget, or a tool call
    // with no content): ask the API once more — bigger budget, no hunt
    // tools, explicit best-effort instruction — so what the caller hears
    // is the model's answer, never a predefined repeat-request.
    const handledTool = (r) => {
      const c = resolveVoiceToolCalls(r?.toolCalls);
      return c && ['end_call', 'mute_user', 'start_hunt', 'request_platform_connect', 'request_vault_secret', 'account_action'].includes(c.name);
    };
    // Canned lines are the LAST resort: the API gets two retries
    // (bigger budget, no hunt tools) before any predefined line.
    for (let retry = 0; retry < 2 && !String(res?.content ?? '').trim() && !handledTool(res) && !firstSentence && !stale(); retry += 1) {
      logger.warn({ finishReason: res?.finishReason ?? null, reasoningTokens: res?.usage?.reasoning_tokens ?? null, completionTokens: res?.usage?.completion_tokens ?? null, retry }, 'voice reply came back empty; retrying');
      res = await attempt({
        ...opts,
        tools: VOICE_TOOLS,
        temperature: 0.6,
        maxTokens: 2400,
        messages: [
          ...messages,
          { role: 'system', content: 'Your previous attempt produced no spoken words. Answer the user now in 1-3 short spoken sentences in their language and script. Their words came from speech recognition and may be imperfect: infer their intent from the conversation and answer that directly. Do not ask them to repeat themselves unless the words are truly impossible to make sense of, and then ask one specific, natural question about the part you missed.' },
        ],
      });
    }
    const call = resolveVoiceToolCalls(res.toolCalls);
    // Barge-in / supersession while the model was thinking: NO tool
    // executes for a stale turn — not start_hunt, not account_action,
    // not a card, not even end_call/mute. The newer turn owns the call.
    if (call && stale()) return { reply: firstSentence ?? '', action: null, stale: true };
    if (call?.name === 'end_call' || call?.name === 'mute_user') {
      let args = {};
      try {
        args = JSON.parse(call.arguments || '{}');
      } catch {
        /* keep defaults */
      }
      if (call.name === 'end_call') return { reply: String(args.goodbye || res.content || callLine('bye', language.code)).slice(0, 300), action: 'end_call' };
      return { reply: String(args.reply || res.content || 'Okay, muting your mic.').slice(0, 300), action: 'mute' };
    }
    if (call && userId && call.name === 'start_hunt') {
      let args = {};
      try {
        args = JSON.parse(call.arguments || '{}');
      } catch {
        /* keep defaults */
      }
      if (stale()) return { reply: firstSentence ?? '', action: null, stale: true };
      return { reply: await startHuntOnCall({ userId, chatId: await chatId, url: String(args.url ?? ''), language, isStale: stale }), action: null };
    }
    if (call && userId && call.name === 'account_action') {
      let args = {};
      try { args = JSON.parse(call.arguments || '{}'); } catch { /* empty */ }
      const { executeAccountAction } = await import('./accountActions.js');
      if (stale()) return { reply: firstSentence ?? '', action: null, stale: true };
      const result = await executeAccountAction(userId, args, { chatId: await chatId, source: 'voice', turnKey, userText: text });
      // Speak the API's own phrasing of the real result, not a canned line.
      // Streamed like the main reply: the first clause is spoken while the
      // rest is still being written (no serial wait after the tool ran).
      let followSeen = '';
      let followEmitted = 0;
      const follow = await chatCompletions({
        ...(userId && { meter: { userId, kind: 'voice', free } }),
        model: pickModel('fast'), temperature: 0.4, maxTokens: 800, reasoningEffort: 'minimal',
        stream: Boolean(onSentence),
        onDelta: onSentence ? (delta) => {
          followSeen += delta;
          for (;;) {
            const restText = followSeen.slice(followEmitted);
            const chunk = followEmitted === 0 && !firstSentence
              ? firstSpeakableChunk(restText)
              : nextSpeakableChunk(restText) ?? (followEmitted === 0 ? firstSpeakableChunk(restText) : null);
            if (!chunk) break;
            followEmitted += restText.indexOf(chunk) + chunk.length;
            firstSentence ??= chunk;
            onSentence(chunk);
          }
        } : undefined,
        messages: [
          ...messages,
          { role: 'system', content: `You just ran account_action(${args.action}) on the caller's own account. Result: ${JSON.stringify(result).slice(0, 1200)}. Tell them the outcome in 1-2 short spoken sentences in their language/script. If it failed or needs confirm, say exactly what is needed. Never claim success the result does not show.` },
        ],
      }).catch(() => null);
      const said = String(follow?.content ?? '').trim()
        || result.done || result.error || (result.ok ? 'Ho gaya bhai.' : 'Ye abhi nahi ho paaya bhai.');
      return { reply: said.slice(0, 600), action: null, accountAction: { action: args.action, ok: result.ok }, spokenPrefix: followSeen.slice(0, followEmitted).trim() };
    }
    if (call && userId && (call.name === 'request_platform_connect' || call.name === 'request_vault_secret')) {
      if (stale()) return { reply: firstSentence ?? '', action: null, stale: true };
      const out = await callCard(userId, callId, call).catch((err) => ({ error: err.message }));
      if (out?.card) {
        const c = out.card;
        const said = res.content?.trim() || (c.kind === 'vault' ? "I've put a Secure Vault card on screen. Enter it there, not out loud." : c.needsGoogle ? "I've put a card on screen. Continue with Google first, then you can link it." : `I've put a connect card for ${c.platformName} on screen.`);
        return { reply: said, action: null, card: c };
      }
      if (out?.alreadyConnected) return { reply: res.content?.trim() || 'That platform is already linked.', action: null };
    }
    return { reply: String(res.content ?? '').trim() || voiceFallbackLine(language.code, history.length), action: null, spokenPrefix };
  } catch (err) {
    if (err.code === 'budget_exceeded') return { reply: err.message, action: null };
    logger.debug({ err: err.message }, 'call reply failed');
    // Used only if the AI call fails, so "bye" / "call kaat de" still hangs
    // up — the same deterministic parser respond() runs first, so the
    // phrasings match there too.
    if (parseVoiceCommand(text)?.kind === 'hangup') return { reply: callLine('bye', language.code), action: 'end_call' };
    if (!config.aiConfigured) return { reply: 'Voice replies need an AI provider configured on the server.', action: null };
    return { reply: voiceFallbackLine(language.code, history.length + 1), action: null };
  }
}

// ---------------------------------------------------------------------------
// Idle auto-hangup
// ---------------------------------------------------------------------------

/**
 * Silence timer for one call. Runs only while B0SS is listening (started when
 * it finishes speaking); pause() while it speaks, thinks or the user is muted.
 *   listening --promptMs--> onPrompt()  (B0SS asks "anything else?")
 *   prompted  --hangupMs--> onHangup()  (B0SS says bye and ends the call)
 * Any user speech (userSpoke) resets it completely.
 */
export function createIdleWatch({ promptMs, hangupMs, onPrompt, onHangup }) {
  let timer = null;
  let stage = 'idle'; // idle | waiting | prompted | done
  const clear = () => {
    clearTimeout(timer);
    timer = null;
  };
  return {
    get stage() {
      return stage;
    },
    /** B0SS is listening again: (re)start the countdown for the current stage. */
    start() {
      if (stage === 'done') return;
      clear();
      if (stage === 'prompted') {
        timer = setTimeout(() => {
          stage = 'done';
          onHangup();
        }, hangupMs);
      } else {
        stage = 'waiting';
        timer = setTimeout(() => {
          stage = 'prompted';
          timer = null;
          onPrompt();
        }, promptMs);
      }
    },
    /** B0SS is speaking / working, or the user is muted: hold the clock. */
    pause() {
      clear();
    },
    userSpoke() {
      clear();
      if (stage !== 'done') stage = 'idle';
    },
    stop() {
      clear();
      stage = 'done';
    },
  };
}

/**
 * The user's chosen voice, unless they are speaking Hindi in Devanagari and
 * that voice can't read it: then a Hindi voice from the same free engine.
 */
export function voiceForLanguage(voiceId, langCode) {
  if (!voiceId) return voiceId;
  const m = /^kokoro:([a-z])([fm])_/.exec(voiceId);
  if (m && langCode === 'hi' && m[1] !== 'h') return m[2] === 'm' ? 'kokoro:hm_omega' : 'kokoro:hf_alpha';
  return voiceId;
}

/**
 * Voice WebSocket (mounted at /v1/voice?callId=…).
 *
 * Turn-taking, like a person on the phone:
 *  - B0SS lets the user finish. On-device recognition sends one `text` frame
 *    per finished sentence; if the user keeps talking while B0SS is still
 *    thinking, the older reply is dropped and B0SS answers everything at once.
 *  - Barge-in: a `barge_in` frame (the client heard the user start talking
 *    over B0SS) stops B0SS mid-sentence and it listens again.
 *  - B0SS never answers its own voice: transcripts that are just a piece of
 *    what it said a moment ago are ignored (isLikelyEcho), and server-side
 *    audio received while it speaks is thrown away.
 *
 * Clients that send `caps: ['playback']` in the auth frame report when the
 * spoken reply has actually finished (`{type:'playback', state:'end'}`); only
 * then does B0SS go back to listening and the idle timer start. Assistant
 * captions carry `speak: true` when no server audio was sent, so such a
 * client voices them with a device voice. Older clients keep the old
 * behaviour (listening right after the reply is sent).
 *
 * When the call was started from a hunt (`chatId`), B0SS knows that hunt's
 * recent messages and every spoken turn is saved into it, so the call is the
 * same conversation, not a new one.
 */
export function attachVoiceServer(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: '/v1/voice' });
  wss.on('connection', (ws, req) => {
    const url = new URL(req.url ?? '', 'http://localhost');
    const callId = url.searchParams.get('callId');
    let authed = null;
    let muted = false;
    let held = false; // "hold pe rakh do": B0SS waits, only resume / hang-up answer
    let voiceId = null;
    let lang = { code: 'en', name: 'English' }; // follows the user's last utterance
    let userLanguage = null; // the user's usual language (account), hint for STT
    let userName = ''; // the account name: B0SS knows who it talks to, Whisper gets it as a hint
    let sttFailures = 0; // provider errors in a row; 2 -> the client listens on the device instead
    let sttOff = false; // told the client to use its own recogniser for the rest of the call
    let lastUser = null; // { text, at, uid } of the last user turn (duplicate guard)
    let idle = null; // silence timer, created once the call is authenticated
    let busy = false;
    let audioBuf = [];
    let audioBytes = 0;
    let specStt = null; // speculative transcription { bytes, promise } started at first quiet pause
    // Call observability (a silent call must be diagnosable afterwards):
    // server audio actually sent, times the client had to speak the caption
    // itself, and playback failures the client reported.
    let audioBytesSent = 0;
    let audioFallbacks = 0;
    let playbackFailures = 0;
    let summarySaved = false; // the post-call summary goes into the hunt once
    let lastTranscriptAt = 0;
    let chatId = null; // the hunt this call belongs to (optional)
    let chatContext = []; // that hunt's recent messages, for the model only
    let playbackAcks = false; // client reports when speech finished
    let eotCap = false; // client sends {type:'eot'} when the user finished a turn (server STT)
    let speaking = null; // { waiters, done } while B0SS is talking; one line may have several speak() calls waiting on the same playback
    let turnSeq = 0; // newest user turn; older in-flight replies are dropped
    // Generation epoch: one AbortController per generation. Barge-in,
    // a newer user turn, hang-up and socket close abort it, which
    // evicts queued TTS and kills the running synthesis fetch — orphan
    // work from a dead line can never hold the single TTS slot while
    // the next reply waits (first-audio 21.1 s live).
    let epochController = new AbortController();
    const bumpEpoch = () => {
      epochController.abort();
      epochController = new AbortController();
      return epochController.signal;
    };
    let preRollBuf = []; // mic chunks captured while B0SS speaks (interruption pre-roll)
    let preRollBytes = 0;
    let lastPlayback = null; // { lineId, playedMs } from the client's ack, for spoken-so-far commit
    // One voice for the whole call: the first Edge voice that speaks locks
    // in (Andrew normally; Brian if Andrew hard-failed — see edgeVoice.js).
    // Without this, every speak() re-decided and the voice flipped per turn.
    const callEdgeState = { voice: null };
    const spokenLines = []; // recent B0SS lines, for echo detection
    let briefPrefetch = null; // reports brief started early (auth / end-of-turn), consumed by respond()
    let turnTiming = null; // per-turn stage timing, logged at first audio (voiceTurns.js)
    const history = [];

    const send = (obj) => {
      if (ws.readyState === 1) ws.send(JSON.stringify(obj));
    };
    const authTimer = setTimeout(() => {
      if (!authed) ws.close(4401, 'auth timeout');
    }, 5000);

    /**
     * Saves one spoken turn into the hunt the call was opened from. Returns
     * the saved message, or null when there was nothing to save — or when
     * `isStale` says a newer turn arrived while this one was being written:
     * a superseded reply is never saved (the ~1 ms window between the
     * caller's staleness check and the write is closed here, at the write).
     */
    // Hunt saves run one at a time, in the order they were queued: the
    // user's turn now saves in parallel with the reply being made, and a
    // parallel insert must never land after the reply it prompted (the
    // hunt would show the answer above the question).
    let saveChain = Promise.resolve();
    function saveToChat(role, content, opts = {}) {
      const run = saveChain.then(() => saveToChatNow(role, content, opts), () => saveToChatNow(role, content, opts));
      saveChain = run.then(() => {}, () => {});
      return run;
    }

    async function saveToChatNow(role, content, { isStale = null, lineId = null, uid = null, kind = null } = {}) {
      if (!content || !authed) return null;
      try {
        const { addMessage, touchChat, createChat } = await import('./chats.js');
        if (!chatId) {
          // Call started from the home screen: the hunt is created on the first
          // spoken turn, exactly like typing the first message. Never a second one.
          if (role !== 'user') return null;
          const chat = await createChat(authed.userId, { title: content.replace(/\s+/g, ' ').trim().slice(0, 60) || 'Voice call' });
          chatId = chat.id;
          await userData(authed.userId).calls.patch(callId, { chatId }).catch(() => {});
          send({ type: 'chat', chatId });
        }
        // Last check before the write: a newer turn may have arrived while
        // the imports above were loading. (A turn that arrives during the
        // write itself is caught by the caller's post-save check + rollback.)
        if (isStale?.()) return null;
        // lineId: the spoken line this saved copy is, so the client matches
        // it to the line it already typed live (by id, not by text prefix).
        const message = await addMessage(authed.userId, chatId, { role, content, meta: { via: 'voice', callId, ...(lineId ? { lineId } : {}), ...(uid ? { uid } : {}), ...(kind ? { kind } : {}) } });
        if (role === 'assistant') await touchChat(authed.userId, chatId, { preview: content.replace(/\s+/g, ' ').trim().slice(0, 120) });
        return message;
      } catch (err) {
        logger.debug({ err: err.message }, 'saving a call turn to the hunt failed');
        return null;
      }
    }

    /**
     * Rolls back a reply a newer turn superseded before it was spoken: out
     * of the call transcript and out of the hunt, so the user never sees a
     * reply they never heard. The history entry is removed by identity (a
     * newer turn may have pushed its own entries after it). deleteMessage
     * re-derives the chat-list preview from the remaining messages, so the
     * list never keeps showing the deleted reply.
     */
    async function rollbackUnspoken(entry, saved) {
      const i = history.indexOf(entry);
      if (i !== -1) history.splice(i, 1);
      if (saved?.id) {
        try {
          const { deleteMessage } = await import('./chats.js');
          await deleteMessage(authed.userId, chatId, saved.id);
        } catch { /* already gone, or the chat vanished */ }
      }
    }

    /** One finished user utterance (typed, on-device recognised or server STT). */
    async function onUserText(rawText, { uid = null, sttLang = null } = {}) {
      const raw = String(rawText ?? '').trim().slice(0, 2000);
      if (!raw) return;
      // Phantom gates apply to every source: browser-recogniser text
      // frames used to bypass them and could answer the STT prompt.
      if (isPhantomTranscript(raw)) {
        logger.debug('ignored phantom transcript on a call');
        return;
      }
      // Pre-roll audio holds B0SS's echo tail + the interrupting words:
      // cut the echo prefix, keep the user's part.
      const text = stripEcho(raw, spokenLines, Date.now());
      if (!text) return;
      if (isLikelyEcho(text, spokenLines)) {
        logger.debug('ignored echo of B0SS on a call');
        return;
      }
      // One utterance is one turn: the same words arriving twice (two
      // listeners, a resent frame) are dropped, never saved or answered twice.
      if (isDuplicateTurn(lastUser, { text, uid, at: Date.now() })) {
        logger.debug('dropped a duplicate call turn');
        return;
      }
      const turn = { text, uid, at: Date.now(), answered: false };
      lastUser = turn;
      if (speaking) stopSpeaking(); // talking over B0SS: it stops and listens
      history.push({ role: 'user', text, at: new Date().toISOString() });
      // turn = the generation respond() is about to claim: the client
      // orders lines by turn start, not by caption arrival.
      send({ type: 'caption', role: 'user', text, final: true, uid, turn: turnSeq + 1 });
      try {
        await respond(text, { sttLang });
      } finally {
        turn.answered = true; // after a reply, only the same uid/words count as a repeat
      }
    }

    ws.on('message', async (raw, isBinary) => {
      if (isBinary) {
        if (!authed || muted) return;
        // While B0SS talks, mic audio is kept as interruption pre-roll
        // (bounded): if the user barges in, their first words — spoken
        // before the detector fired — are already here instead of
        // discarded. If no barge-in comes, it is thrown away when the
        // line ends. Echo in it is stripped at transcript time.
        if (speaking) {
          preRollBuf.push(raw);
          preRollBytes += raw.length;
          while (preRollBytes > 512_000 && preRollBuf.length > 1) preRollBytes -= preRollBuf.shift().length;
          return;
        }
        if (audioBytes > 4_000_000) {
          audioBuf = []; // runaway stream: drop it rather than hold it in memory
          audioBytes = 0;
        }
        audioBuf.push(raw);
        audioBytes += raw.length;
        // Clients that send {type:'eot'} get the whole turn transcribed at once.
        if (eotCap) return;
        // Older clients: transcribe roughly every 3 s of audio when STT is configured.
        if (sttConfigured() && audioBytes > 48000 && Date.now() - lastTranscriptAt > 2500) {
          lastTranscriptAt = Date.now();
          const chunk = Buffer.concat(audioBuf);
          audioBuf = [];
          audioBytes = 0;
          const heard = await transcribe(chunk).catch(() => null);
          if (heard?.text) await onUserText(heard.text, { sttLang: heard.language });
        }
        return;
      }
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === 'auth') {
        try {
          const { user } = await authenticateToken(msg.token);
          const call = await userData(String(user._id)).calls.get(callId);
          if (!call) throw new Error('unknown call');
          authed = { userId: String(user._id), callId };
          callSockets.set(callId, ws); // the REST end-call route can close this socket too
          clearTimeout(authTimer);
          playbackAcks = Array.isArray(msg.caps) && msg.caps.includes('playback');
          eotCap = Array.isArray(msg.caps) && msg.caps.includes('eot');
          chatId = call.chatId ?? null;
          if (chatId) chatContext = await recentChatContext(authed.userId, chatId);
          const { getSettings } = await import('./settings.js');
          const prefs = await getSettings(authed.userId).catch(() => ({}));
          voiceId = prefs.voiceId ?? null;
          lang = { code: prefs.replyLanguage || 'en', name: prefs.replyLanguage === 'hi' ? 'Hindi (Devanagari script)' : prefs.replyLanguage === 'hinglish' ? 'Hinglish' : 'English' };
          // A voice transcript once saved "ur" for a Hindi speaker; Urdu only counts
          // when the user writes it (chat), see messageGate.rememberLanguage.
          userLanguage = user.language || prefs.replyLanguage || null;
          userName = user.name || '';
          briefPrefetch = reportsBrief(authed.userId).catch(() => ''); // warm the cache while the call connects
          // The client's on-device recogniser listens in this language first
          send({ type: 'lang', code: userLanguage || lang.code });
          // Auto hang-up is always on, for every user: no setting or client
          // frame can turn it off. It still never fires while B0SS is
          // thinking/working or speaking, or while the user is muted (the
          // watch is paused then; see idleCheckIn / idleHangup guards).
          idle = createIdleWatch({
            promptMs: Number(config.CALL_IDLE_PROMPT_SEC) * 1000,
            hangupMs: Number(config.CALL_IDLE_HANGUP_SEC) * 1000,
            onPrompt: () => idleCheckIn().catch(() => {}),
            onHangup: () => idleHangup().catch(() => {}),
          });
          if (call.opening && !call.openingSpoken) {
            // B0SS called the user: it opens with the update (no AI call needed)
            await userData(authed.userId).calls.patch(callId, { openingSpoken: true }).catch(() => {});
            busy = true;
            history.push({ role: 'assistant', text: call.opening, at: new Date().toISOString() });
            // Caption first, save second (same as respond()): the live line
            // exists before the saved copy arrives. A fresh lineId per
            // spoken line — a shared constant made the client merge/suppress
            // distinct lines that happened to reuse it.
            const openingLineId = id('line');
            await speak(call.opening, { lineId: openingLineId });
            await saveToChat('assistant', call.opening, { lineId: openingLineId });
            busy = false;
          }
          send({ type: 'state', state: 'listening' });
          if (!muted) idle?.start();
        } catch {
          ws.close(4401, 'unauthorized');
        }
        return;
      }
      // Mute is honoured even if it arrives while auth is still finishing.
      // Voice picked on the call screen: from the next spoken reply on
      if (msg.type === 'voice') {
        const next = msg.voiceId == null ? null : String(msg.voiceId).slice(0, 200);
        if (next === null || /^(device|kokoro|piper|edge):/.test(next)) {
          voiceId = next;
          // The user picked a voice: drop the per-call Edge lock so the
          // pick speaks next — a Brian lock from an earlier Andrew failure
          // must never swap away a voice the user just chose.
          callEdgeState.voice = null;
        }
        return;
      }
      if (msg.type === 'mute') {
        muted = Boolean(msg.muted);
        // Never hang up on a muted user; unmuting starts a fresh countdown.
        if (muted) idle?.pause();
        else if (authed && !busy && !speaking) {
          idle?.userSpoke();
          idle?.start();
        }
      }
      if (!authed) return; // ignore everything until auth succeeds
      if (msg.type === 'text' && typeof msg.text === 'string' && msg.text.trim()) {
        turnTiming = createTurnTiming();
        turnTiming.mark('endpoint');
        turnTiming.mark('sttDone'); // recognised on the device: no server STT wait
        // Typed (or on-device recognised) speech: same path as transcribed audio.
        await onUserText(msg.text, { uid: typeof msg.uid === 'string' ? msg.uid.slice(0, 64) : null });
        return;
      }
      if (msg.type === 'spec_eot') {
        // Speculative endpointing: the client paused the recorder at the
        // first quiet pause of a long utterance. Transcribe the snapshot
        // NOW; if the real eot arrives with the same byte count, Whisper's
        // wait is already paid. Resuming speech sends spec_cancel.
        if (muted || !sttConfigured() || !audioBuf.length || specStt) return;
        const chunk = Buffer.concat(audioBuf);
        const live = typeof msg.live === 'string' ? msg.live.slice(0, 2000) : '';
        const liveLang = typeof msg.liveLang === 'string' ? msg.liveLang.slice(0, 16) : null;
        specStt = {
          bytes: chunk.length,
          chunk,
          promise: transcribe(chunk, { language: languageFromLive(live, liveLang), live, liveLang, mimeType: typeof msg.mimeType === 'string' ? msg.mimeType.slice(0, 80) : null }).catch(() => null),
        };
        return;
      }
      if (msg.type === 'spec_cancel') {
        specStt = null; // user resumed: snapshot is stale, discard
        return;
      }
      if (msg.type === 'eot') {
        turnTiming = createTurnTiming();
        turnTiming.mark('endpoint');
        // The user finished speaking: transcribe the whole utterance, then answer.
        const uid = typeof msg.uid === 'string' ? msg.uid.slice(0, 64) : null;
        if (muted || !sttConfigured() || !audioBuf.length) {
          send({ type: 'caption', role: 'user', text: '', final: true, uid }); // nothing to write: the bubble goes
          return;
        }
        const chunk = Buffer.concat(audioBuf);
        audioBuf = [];
        audioBytes = 0;
        // Start the reports brief while STT runs, so it overlaps the
        // transcription instead of sitting serially before the LLM call.
        // (The Edge voice is warmed once per turn, in respond(), while the
        // model thinks; a second warm-up here only competed with the real
        // synthesis for the sidecar.)
        briefPrefetch = reportsBrief(authed.userId).catch(() => '');
        const live = typeof msg.live === 'string' ? msg.live.slice(0, 2000) : '';
        const liveLang = typeof msg.liveLang === 'string' ? msg.liveLang.slice(0, 16) : null;
        // Speculative snapshot with the same byte count = same audio:
        // its transcription has been running since the first pause.
        const spec = specStt;
        specStt = null;
        // Same audio, or the spec snapshot is a prefix of the final
        // chunk with only a silence tail added: reuse the transcription
        // instead of paying Whisper twice for a byte-count mismatch.
        const specMatches = spec && spec.bytes <= chunk.length
          && chunk.length - spec.bytes < 16_384
          && (spec.bytes === chunk.length || chunk.subarray(0, spec.bytes).equals(spec.chunk));
        const heard = specMatches
          ? await spec.promise
          : await transcribe(chunk, { language: languageFromLive(live, liveLang), live, liveLang, mimeType: typeof msg.mimeType === 'string' ? msg.mimeType.slice(0, 80) : null }).catch(() => null);
        // Whisper's text in another language than the live bubble showed: keep the live words
        turnTiming?.mark('sttDone');
        const heardText = heard?.text || null;
        const text = heardText || live ? pickFinalText({ final: heardText, live }) : null;
        if (text) await onUserText(text, { uid, sttLang: heard?.language ?? null });
        else send({ type: 'caption', role: 'user', text: '', final: true, uid });
        return;
      }
      if (msg.type === 'call_timing') {
        // Client-measured timings (endpoint->first audio on the device,
        // barge-in stop). Numbers only, clamped; never text.
        const clamp = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(60000, Math.round(v))) : undefined);
        logger.info({ callId, endpointToFirstAudioMs: clamp(msg.endpointToFirstAudioMs), bargeInStopMs: clamp(msg.bargeInStopMs), audioGapMs: clamp(msg.audioGapMs) }, 'call client timing');
        return;
      }
      if (msg.type === 'barge_in') {
        // The user started talking over B0SS: stop and listen.
        turnTiming?.mark('bargeIn');
        logger.info({ callId, ...(turnTiming?.summary() ?? {}), clientStopMs: Number.isFinite(msg.stopMs) ? Math.round(msg.stopMs) : undefined }, 'call barge-in');
        idle?.userSpoke();
        turnSeq += 1; // supersede in-flight thinking/synthesis, not just playback
        bumpEpoch(); // kill queued + running TTS of the dead generation
        // The interrupting words spoken before detection are the start
        // of the next utterance, not garbage.
        if (preRollBuf.length) {
          audioBuf = [...preRollBuf, ...audioBuf];
          audioBytes = audioBuf.reduce((n, c) => n + c.length, 0);
          preRollBuf = [];
          preRollBytes = 0;
        }
        if (speaking) stopSpeaking();
        // Bumping turnSeq makes the in-flight respond() return stale
        // WITHOUT its closing listening frame, and no newer turn is
        // coming until the user finishes this sentence — so the handler
        // owns the transition back to listening. Without it the call
        // sat in "speaking" forever: busy stuck true, idle watch never
        // restarted, client phase never leaving speaking (r6 test).
        busy = false;
        send({ type: 'state', state: 'listening' });
        if (!muted && !held) idle?.start(); // silence after a false barge-in still check-ins
        return;
      }
      if (msg.type === 'user_speaking') {
        // Speech in progress (not finished yet): it is not silence.
        idle?.userSpoke();
        if (!busy && !speaking) idle?.pause();
        return;
      }
      if (msg.type === 'playback' && msg.state === 'end') {
        // Ack frames are line-scoped: which line finished and how much
        // of it was actually heard (spoken-so-far commit on interrupt).
        lastPlayback = {
          lineId: typeof msg.lineId === 'string' ? msg.lineId.slice(0, 80) : null,
          playedMs: Number.isFinite(msg.playedMs) ? Math.max(0, Math.min(300_000, Math.round(msg.playedMs))) : null,
          interrupted: Boolean(msg.interrupted),
        };
        speaking?.done(msg.interrupted ? { interrupted: true } : undefined);
        return;
      }
      if (msg.type === 'playback_failed') {
        // The client could not play the server audio (autoplay block, dead
        // output): it falls back to the device voice, and this is logged so
        // a silent call is diagnosable afterwards instead of a mystery.
        playbackFailures += 1;
        speaking?.done({ interrupted: true }); // never sit out the safety timeout
        logger.warn({ callId, reason: String(msg.reason ?? '').slice(0, 120) }, 'call playback failed on client');
        return;
      }
      if (msg.type === 'end') {
        turnSeq += 1;
        bumpEpoch();
        if (speaking) stopSpeaking();
        await saveCallSummary().catch(() => {});
        await endCall(authed.userId, callId).catch(() => {});
        send({ type: 'state', state: 'ended' });
        ws.close();
      }
    });

    /** Whole-utterance STT: exactly what was said, in the language and script spoken. */
    async function transcribe(chunk, { language = null, live = '', liveLang = null, mimeType = null } = {}) {
      // The style prompt follows the language actually being spoken on THIS
      // turn (the live bubble's words), not the previous turn's language and
      // not only the account language: once the user switches to English,
      // the next turn is prompted in English instead of the Hindi the call
      // was in — a Hindi prompt on English speech writes it back in Hindi
      // (Bhavesh, 2026-12-07 17:56 IST). With no live words the call's
      // language so far is the best guess; transcribeAudio still repairs a
      // transcript whose script contradicts Whisper's own detection.
      const hint = promptLanguageFromLive(live, liveLang);
      const promptLanguage = hint ?? ((lang.code && lang.code !== 'en') ? lang.code : (userLanguage ?? lang.code));
      // The recorder's real format rides the eot frame (Safari: audio/mp4);
      // transcribeAudio also sniffs the container bytes, so an mp4 is never
      // handed to Whisper as webm.
      const out = await transcribeAudio(chunk, { mimeType: mimeType || 'audio/webm', userLanguage: promptLanguage, userName, language, turnHint: hint });
      if (out?.error) {
        // Groq down or both free models used up: after two misses in a row the
        // client listens with the browser's recogniser for the rest of the call.
        sttFailures += 1;
        if (!sttOff && (sttFailures >= 2 || out.error === 'limit')) {
          sttOff = true;
          // The device recogniser must start in the language the server last
          // heard - never silently back to English for a Hindi speaker.
          send({ type: 'stt_fallback', reason: out.error, lang: lang.code });
        }
        return null;
      }
      sttFailures = 0;
      return { text: out?.text || null, language: out?.language ?? null };
    }

    /** Ends the current spoken line early (barge-in). */
    function stopSpeaking() {
      const line = spokenLines.at(-1);
      if (line) line.endsAt = Date.now();
      speaking?.done({ interrupted: true });
    }

    /**
     * Says one line: caption + audio (when TTS is configured). With playback
     * acks it resolves when the client finished playing it (or was cut off);
     * otherwise right away. A turn reply passes its own language (the reply
     * must stay in the language of the message it answers, even if a newer
     * turn flipped the shared `lang` meanwhile) and an isStale check: when a
     * newer turn arrived, this line is never sent — the newer turn answers
     * both. Lines without a turn (hang-up, idle check-in, ring opening) use
     * the current language and are never stale. Returns `{ interrupted,
     * sent }`: `sent` is false when no caption or audio went out at all, so
     * the caller can tell a reply that was never spoken from one the user
     * heard (partly) before barging in.
     * Every frame of one spoken line carries the same `lineId`, so the
     * client types one reply as one line (the first sentence and the rest
     * arrive as two captions for the same turn) and never re-types it.
     */
    async function speak(text, { langCode = lang.code, isStale = null, lineId = null, voiceId: turnVoiceId = null, onSent = null, onFirstAudio = null, finalPart = true, turn = null, silentOnly = false, continuationOfSpoken = false, lineGate = null } = {}) {
      const stale = () => isStale?.() ?? false;
      let sent = false; // any confirmed caption or audio frame went out
      let sentNotified = false;
      const notifySent = () => {
        if (sentNotified) return;
        sentNotified = true;
        onSent?.(sent);
      };
      const lineUid = lineId ?? id('line');
      // audio_end is GUARANTEED for a final part on every path —
      // success, silent fallback, incomplete, stale bail, provider
      // throw. A missing end left the client stuck in "speaking".
      let endSent = false;
      const sendAudioEnd = (extra = {}) => {
        if (!finalPart || endSent) return;
        endSent = true;
        send({ type: 'audio_end', lineId: lineUid, ...extra });
      };
      const bail = () => {
        sendAudioEnd({ cancelled: true });
        notifySent();
        return { interrupted: true, sent, complete: false, incomplete: false, deliveredParts: 0, totalParts: 0 };
      };
      if (stale()) return bail();
      idle?.pause();
      audioBuf = []; // nothing heard before this line is the user
      audioBytes = 0;
      preRollBuf = [];
      preRollBytes = 0;
      const startedAt = Date.now();
      const line = { text, startedAt, endsAt: startedAt + estimateSpeechMs(text) };
      spokenLines.push(line);
      if (spokenLines.length > 4) spokenLines.shift();
      // This generation's epoch signal: barge-in/supersede/hang-up
      // aborts it, evicting queued TTS and killing the running fetch.
      preemptWarmEdgeVoice(); // real line preempts any warm-up holding the slot
      const signal = epochController.signal;
      const generation = turnSeq;
      let sentAudio = false;
      let expectPlayback = false;
      let ttsPath = null;
      let deliveredParts = 0;
      let totalParts = 0;
      let complete = false;
      try {
        const effVoiceId = turnVoiceId ?? voiceId;
        const v = voiceForLanguage(effVoiceId, langCode);
        const say = speakable(text, langCode).slice(0, LIMITS.ttsChars);
        const provider = activeTtsProvider();
        // The server provider speaks unless the user picked a device /
        // Kokoro / Piper voice (that pick wins). Edge voice names are
        // allowlisted in edgeVoiceFor; azure/google speak their fixed
        // configured voice for the default pick only.
        const serverVoice = provider.id === 'edge'
          ? edgeVoiceFor(effVoiceId)
          : (!effVoiceId || String(effVoiceId).startsWith(EDGE_VOICE_PREFIX) ? provider.voice : null);
        if (!silentOnly && serverVoice && provider.configured() && say) {
          const chunks = splitSpokenChunks(say);
          totalParts = chunks.length;
          // Pending caption: client holds the line (dots, no text)
          // until the voice actually starts — text never before voice.
          if (!stale()) {
            send({ type: 'caption', role: 'assistant', text, final: true, pending: true, lineId: lineUid, ...(turn != null && { turn }) });
          }
          // Same-voice retry for EVERY part: fast failure retries at
          // once, slow failure after a short backoff (playback of the
          // previous part covers it), first part bounded by a 12 s
          // first-audio deadline so a throttled provider captions
          // honestly instead of 21 s of dead air.
          // NO hedge: aborting a slow attempt API-side did not kill the
          // sidecar's upstream connection, so the "replacement" ran
          // parallel to the orphan from this one IP and deepened Edge
          // throttling (1006s + silent line, live 20:19 IST). One real
          // connection at a time; retries are sequential with backoff
          // (voiceLine.js) and the sidecar itself is single-flight.
          const synthPart = (chunk, i) => synthPartWithRetry(async (c, attempt, attemptSignal) => {
            if (lineGate?.failed) return null; // earlier part of this line died: never speak a later part alone
            return provider.synthesize(c, {
              voice: serverVoice, lang: langCode,
              timeoutMs: Math.max(config.EDGE_TTS_TIMEOUT_MS, i === 0 ? 11000 : 8000), // cold first byte can take 10 s; late voice beats silent caption, 12 s line deadline bounds it
              signal: attemptSignal, priority: i === 0 ? 0 : 1, scope: callId, generation,
            }).catch(() => null);
          }, chunk, i, { startedAt, signal, isStale: stale });
          const result = await deliverLineParts({
            chunks,
            synthPart,
            isStale: () => stale() || signal.aborted,
            onPart: (audio, i) => {
              if (i === 0) {
                line.startedAt = Date.now();
                line.endsAt = line.startedAt + estimateSpeechMs(text);
                send({ type: 'state', state: 'speaking' }); // avatar speaks only when audio is real
                onFirstAudio?.();
                sent = true;
                sentAudio = true;
                expectPlayback = true;
                send({ type: 'caption', role: 'assistant', text, final: true, lineId: lineUid, ...(turn != null && { turn }) });
                notifySent();
              }
              audioBytesSent += audio.buffer.length;
              send({ type: 'audio', data: audio.buffer.toString('base64'), mimeType: audio.mimeType ?? 'audio/mpeg', part: i, last: false, lineId: lineUid });
            },
          });
          deliveredParts = result.delivered;
          complete = result.complete;
          if (!complete && lineGate && !stale() && !signal.aborted) lineGate.failed = true;
          if (complete) {
            ttsPath = { provider: provider.id, voice: serverVoice };
            sendAudioEnd();
          } else if (stale() || signal.aborted) {
            return bail();
          } else if (deliveredParts > 0) {
            // Part spoken, rest could not be synthesized after retries:
            // mark the line INCOMPLETE honestly. The unspoken rest is
            // never dumped as silent text pretending it was spoken;
            // the full reply is in the hunt for reading.
            ttsPath = { provider: provider.id, voice: serverVoice };
            logger.warn({ callId, deliveredParts, totalParts }, 'call tts line incomplete after retries');
            send({ type: 'caption', role: 'assistant', text, final: true, incomplete: true, spokenText: chunks.slice(0, deliveredParts).join(' '), lineId: lineUid, ...(turn != null && { turn }) });
            sendAudioEnd({ incomplete: true });
          }
          // deliveredParts === 0: fall through to the silent-full caption.
        } else if (!silentOnly && v && !v.startsWith('device:') && say) {
          const audio = await synthesize({ voiceId: v, text: say });
          if (stale()) return bail();
          sent = true;
          sentAudio = true;
          complete = true;
          deliveredParts = 1;
          totalParts = 1;
          audioBytesSent += audio.buffer.length;
          send({ type: 'state', state: 'speaking' });
          onFirstAudio?.();
          send({ type: 'caption', role: 'assistant', text, final: true, lineId: lineUid, ...(turn != null && { turn }) });
          send({ type: 'audio', data: audio.buffer.toString('base64'), mimeType: audio.mimeType, part: 0, last: false, lineId: lineUid });
          expectPlayback = true;
          notifySent();
          ttsPath = { provider: v.split(':')[0], voice: v };
          sendAudioEnd();
        } else if (!silentOnly && serverTtsConfigured() && !String(effVoiceId ?? '').startsWith('device:') && say) {
          const audio = await serverSpeech(say);
          if (stale()) return bail();
          if (audio) {
            sent = true;
            sentAudio = true;
            complete = true;
            deliveredParts = 1;
            totalParts = 1;
            audioBytesSent += audio.buffer.length;
            send({ type: 'state', state: 'speaking' });
            onFirstAudio?.();
            send({ type: 'caption', role: 'assistant', text, final: true, lineId: lineUid, ...(turn != null && { turn }) });
            send({ type: 'audio', data: audio.buffer.toString('base64'), mimeType: audio.mimeType, part: 0, last: false, lineId: lineUid });
            expectPlayback = true;
            notifySent();
            ttsPath = { provider: 'server-tts', voice: config.TTS_VOICE };
            sendAudioEnd();
          }
        }
      } catch {
        /* no TTS: the caption fallback below closes the line honestly */
      }
      if (!sentAudio) {
        if (stale()) return bail();
        sent = true;
        audioFallbacks += 1;
        // ONE fixed voice: when the server voice is configured but
        // every same-voice attempt failed, the caption is shown
        // WITHOUT speak:true (silent-full) — never a substitute voice.
        // Only with no server TTS at all (or a device pick) does the
        // client speak the caption itself.
        const serverVoiceExpected = activeTtsProvider().configured() && !String(voiceId ?? '').startsWith('device:');
        if (continuationOfSpoken) {
          // The first part was spoken and this rest could not be:
          // incomplete-marked, never a silent text dump of the rest.
          send({ type: 'caption', role: 'assistant', text, final: true, incomplete: true, spokenText: '', lineId: lineUid, ...(turn != null && { turn }) });
          ttsPath = { provider: 'none', voice: null };
          notifySent();
          sendAudioEnd({ incomplete: true });
          return { interrupted: false, sent, complete: false, incomplete: true, deliveredParts: 0, totalParts };
        }
        if (serverVoiceExpected) {
          send({ type: 'caption', role: 'assistant', text, final: true, silent: true, lineId: lineUid, ...(turn != null && { turn }) });
          ttsPath = { provider: 'none', voice: null };
        } else {
          send({ type: 'state', state: 'speaking' });
          send({ type: 'caption', role: 'assistant', text, final: true, speak: true, lang: langCode, say: speakable(text, langCode), lineId: lineUid, ...(turn != null && { turn }) });
          expectPlayback = true;
          ttsPath = { provider: 'browser', voice: null };
        }
        notifySent();
        sendAudioEnd({ silent: serverVoiceExpected });
      }
      if (ttsPath) logger.info({ provider: ttsPath.provider, voice: ttsPath.voice, callId, complete, deliveredParts, totalParts }, 'call tts path');
      notifySent();
      sendAudioEnd(); // guarantee, whatever path was taken
      if (!playbackAcks || !expectPlayback) {
        return { interrupted: false, sent, complete, incomplete: deliveredParts > 0 && !complete, deliveredParts, totalParts };
      }
      const result = await new Promise((resolve) => {
        if (!speaking) {
          const waiters = new Set();
          speaking = { waiters, done: (out) => [...waiters].forEach((finish) => finish(out)) };
        }
        const { waiters } = speaking;
        const timer = setTimeout(() => finish({ interrupted: false }), Math.min(estimateSpeechMs(text) * 3 + 30_000, 180_000));
        function finish(out = { interrupted: false }) {
          clearTimeout(timer);
          waiters.delete(finish);
          if (!waiters.size && speaking?.waiters === waiters) speaking = null;
          resolve({ ...out, sent, complete, incomplete: deliveredParts > 0 && !complete, deliveredParts, totalParts });
        }
        waiters.add(finish);
      });
      if (!result.interrupted) {
        line.endsAt = Date.now();
        // No barge-in came: the pre-roll was B0SS's own echo. Discard.
        preRollBuf = [];
        preRollBytes = 0;
        audioBuf = [];
        audioBytes = 0;
      }
      return result;
    }

    /**
     * One line in the hunt after the call ends, so the user can see what the
     * call was about without replaying it. Saved once, never spoken, never
     * in the call transcript. Only when the user actually spoke.
     */
    async function saveCallSummary() {
      if (summarySaved || !authed || !chatId) return;
      const userTurns = history.filter((h) => h.role === 'user');
      if (!userTurns.length) return;
      summarySaved = true;
      const startedAt = history[0]?.at ? new Date(history[0].at).getTime() : Date.now();
      const secs = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      const mm = Math.floor(secs / 60);
      const ss = String(secs % 60).padStart(2, '0');
      const asked = userTurns
        .slice(0, 3)
        .map((t) => `"${String(t.text).replace(/\s+/g, ' ').trim().slice(0, 60)}"`)
        .join(', ');
      const line =
        lang.code === 'hi'
          ? `कॉल सारांश — ${mm}:${ss}, आपने ${userTurns.length} बार बोला। आपने पूछा: ${asked}`
          : lang.code === 'hinglish'
            ? `Call summary — ${mm}:${ss}, aapne ${userTurns.length} baar bola. Aapne poocha: ${asked}`
            : `Call summary — ${mm}:${ss}, ${userTurns.length} turn${userTurns.length === 1 ? '' : 's'}. You asked: ${asked}`;
      await saveToChat('assistant', line, { kind: 'call_summary' }).catch(() => {});
    }

    /** Live hunt status, spoken: running hunts + latest report states. */
    async function huntStatusReply(code) {
      const labels = [];
      try {
        const { listJobs } = await import('./jobs.js');
        const running = await listJobs(authed.userId, { status: 'running' }).catch(() => ({ items: [] }));
        const queued = await listJobs(authed.userId, { status: 'queued' }).catch(() => ({ items: [] }));
        for (const j of [...(running.items ?? []), ...(queued.items ?? [])].slice(0, 3)) {
          if (j.label) labels.push(String(j.label).slice(0, 80));
        }
      } catch {
        /* status still answers from the reports brief below */
      }
      const brief = (await reportsBrief(authed.userId).catch(() => '')) || '';
      const reportLines = brief
        .split('\n')
        .filter((l) => l.startsWith('- '))
        .slice(0, 3)
        .map((l) => l.replace(/^- /, '').split(':')[0]);
      if (code === 'hi') {
        if (labels.length) return `अभी ${labels.length} हंट चल रहा है: ${labels.join(', ')}।${reportLines.length ? ` रिपोर्ट्स: ${reportLines.join(', ')}।` : ''}`;
        if (reportLines.length) return `अभी कोई हंट नहीं चल रहा है। आपकी रिपोर्ट्स: ${reportLines.join(', ')}।`;
        return 'अभी कोई हंट नहीं चल रहा है।';
      }
      if (code === 'hinglish') {
        if (labels.length) return `Abhi ${labels.length} hunt chal raha hai: ${labels.join(', ')}.${reportLines.length ? ` Reports: ${reportLines.join(', ')}.` : ''}`;
        if (reportLines.length) return `Abhi koi hunt nahi chal raha hai. Aapki reports: ${reportLines.join(', ')}.`;
        return 'Abhi koi hunt nahi chal raha hai.';
      }
      if (labels.length) return `Right now ${labels.length} hunt${labels.length === 1 ? ' is' : 's are'} running: ${labels.join(', ')}.${reportLines.length ? ` Reports: ${reportLines.join(', ')}.` : ''}`;
      if (reportLines.length) return `No hunt is running right now. Your reports: ${reportLines.join(', ')}.`;
      return 'No hunt is running right now.';
    }

    /**
     * Runs a deterministic voice command (parsed before the LLM). Returns
     * true when the command was handled (respond() then goes back to
     * listening); false lets the LLM answer instead (e.g. no hunt to
     * schedule the callback into).
     */
    async function runVoiceCommand(command, turnLang, isStale = null, beforeSave = null) {
      if (isStale?.()) return true; // superseded: no hang-up/mute/hold/callback side effect
      const code = turnLang.code;
      const turnVoiceId = voiceForLanguage(voiceId, code);
      const speakAndSave = async (line) => {
        // Caption first, save second: the live line exists before the saved
        // copy can arrive, so the saved copy never animates (see respond()).
        const lineId = id('line');
        history.push({ role: 'assistant', text: line, at: new Date().toISOString() });
        await speak(line, { langCode: code, isStale, lineId, voiceId: turnVoiceId });
        await beforeSave; // the user's turn lands in the hunt before its reply
        const saved = await saveToChat('assistant', line, { lineId });
        return saved;
      };
      if (command.kind === 'hangup') {
        const line = callLine('bye', code);
        const lineId = id('line');
        await beforeSave; // the summary + goodbye save need the hunt this turn may have just created
        if (isStale?.()) return true;
        await hangUp('user_asked', line, code, { lineId });
        await saveToChat('assistant', line, { lineId });
        return true;
      }
      if (command.kind === 'mute') {
        muted = true;
        audioBuf = [];
        audioBytes = 0;
        send({ type: 'mute', muted: true });
        await speakAndSave(callLine('mute', code));
        return true;
      }
      if (command.kind === 'unmute') {
        muted = false;
        send({ type: 'mute', muted: false });
        await speakAndSave(callLine('unmute', code));
        return true;
      }
      if (command.kind === 'hold') {
        held = true;
        idle?.pause();
        send({ type: 'hold', held: true });
        await speakAndSave(callLine('hold', code));
        return true;
      }
      if (command.kind === 'resume') {
        held = false;
        send({ type: 'hold', held: false });
        await speakAndSave(callLine('resume', code));
        return true;
      }
      if (command.kind === 'callback') {
        await beforeSave; // a home call's hunt is created by this turn's save
        if (isStale?.()) return true;
        if (!chatId) return false;
        try {
          const { requestCall } = await import('./ringing.js');
          await requestCall(authed.userId, {
            chatId,
            reason: `Callback: ${history.at(-1)?.text ?? 'you asked on the call'}`.slice(0, 160),
            update: '',
            when: 'at',
            at: command.at.toISOString(),
          });
        } catch {
          await speakAndSave(callLine('callbackFail', code));
          return true;
        }
        await speakAndSave(callbackConfirmLine(command.at, code));
        return true;
      }
      if (command.kind === 'status') {
        await speakAndSave(await huntStatusReply(code));
        return true;
      }
      return false;
    }

    // The goodbye is spoken in the language of the turn that asked for it
    // (passed in), not the shared `lang`: a newer turn may have flipped that
    // while this call was hanging up. Idle hang-ups pass nothing and use the
    // current language, which is the user's latest one.
    async function hangUp(reason, line, langCode = lang.code, { speakLine = line, lineId = null, silentOnly = false, continuationOfSpoken = false } = {}) {
      idle?.stop();
      busy = true;
      if (line) {
        history.push({ role: 'assistant', text: line, at: new Date().toISOString() });
        // The goodbye may already have been spoken (streamed first sentence):
        // speakLine is only the part not yet heard, or null when it all was.
        // lineId keeps the goodbye on the same live line as the reply (no
        // remount at 0). Idle lines get a fresh id each (see idleCheckIn /
        // idleHangup): sharing one id merged the check-in and the goodbye
        // into a single client line and suppressed the second as a repeat.
        if (speakLine) await speak(speakLine, { langCode, lineId, silentOnly, continuationOfSpoken });
      }
      await Promise.allSettled([
        saveCallSummary(),
        userData(authed.userId).calls.patch(callId, { transcript: history, endReason: reason, audioBytesSent, audioFallbacks, playbackFailures }),
        endCall(authed.userId, callId),
      ]);
      // The client treats this frame exactly like its own End button.
      send({ type: 'end_call', reason });
      setTimeout(() => ws.close(1000, 'call ended'), 250);
    }

    async function idleCheckIn() {
      if (busy || muted || held || speaking || ws.readyState !== 1) return;
      busy = true;
      const line = callLine('checkIn', lang.code);
      history.push({ role: 'assistant', text: line, at: new Date().toISOString() });
      await speak(line, { lineId: id('line') });
      busy = false;
      send({ type: 'state', state: 'listening' });
      if (!muted && !held) idle?.start(); // now counting down to the hang-up
    }

    async function idleHangup() {
      if (busy || muted || held || speaking || ws.readyState !== 1) return;
      await hangUp('idle', callLine('idleBye', lang.code), lang.code, { lineId: id('line') });
    }

    async function respond(text, { sttLang = null } = {}) {
      const myTurn = ++turnSeq;
      bumpEpoch(); // supersede: kill previous generation's queued/running TTS now
      // One spoken reply, one line on the screen: the streamed first sentence
      // and the rest share this id, so the client types one line, never two.
      // Globally unique, not turn-N: turn numbers restart every call, so a
      // later call's turn-1 collided with an earlier call's saved turn-1 in
      // the same hunt and the client hid/matched the wrong reply.
      const lineId = id('line');
      // A newer turn arrived: this one answers nothing (the newer turn answers both).
      const isStale = () => myTurn !== turnSeq;
      idle?.userSpoke();
      idle?.pause();
      const before = lang.code;
      // The reply follows THIS turn only: the transcript's script/words first,
      // then the language Whisper detected for this turn's audio. Never the
      // weighted vote over earlier turns, never the saved language — a Hindi
      // turn followed by an English turn is answered in English, at once.
      // A turn too short to tell ("ok") keeps the call's language so far.
      lang = turnLanguageFor({ text, sttLanguage: sttLang }) ?? lang; // param is sttLanguage (the sttLang shorthand silently disconnected Whisper's detected language)
      // Pin this turn's language: a newer turn may flip the shared `lang`
      // while this reply is still being made, and the reply must stay in the
      // language of the message it answers.
      const turnLang = lang;
      if (lang.code !== before) send({ type: 'lang', code: lang.code }); // recogniser follows too
      // Every spoken turn counts as a message for the message gate.
      let gate;
      try {
        // Not saved as the user's language: a misheard transcript (Hindi written
        // in Urdu script) once turned a Hindi speaker into "ur". Chat does that.
        const spoken = detectUserLanguage(text);
        gate = await consumeMessage(authed.userId, { language: spoken });
        // Analytics never blocks the reply: two DB writes used to sit
        // serially between the gate and the model on every turn.
        recordActivity(authed.userId, 'message_sent', { meta: { via: 'voice' } }).catch(() => {});
      } catch (err) {
        if ((err?.code === RECHARGE_REQUIRED_CODE || err?.code === 'account_blocked') && String(text ?? '').trim()) {
          // Same as the chat gate (agent.js startTurn): the spoken turn and
          // B0SS's predefined reply are saved in the hunt, so a reload shows
          // the same exchange instead of the turn vanishing.
          try {
            const { saveRechargeExchange } = await import('./agent.js');
            if (!chatId) {
              const { createChat } = await import('./chats.js');
              const chat = await createChat(authed.userId, { title: text.replace(/\s+/g, ' ').trim().slice(0, 60) || 'Voice call' });
              chatId = chat.id;
              await userData(authed.userId).calls.patch(callId, { chatId }).catch(() => {});
              send({ type: 'chat', chatId });
            }
            const saved = await saveRechargeExchange(authed.userId, chatId, { content: text, details: err.details ?? {} });
            err.details = { ...(err.details ?? {}), ...saved };
            history.push({ role: 'assistant', text: err.details.text ?? err.message, at: new Date().toISOString() });
          } catch { /* saving must never lose the error frame */ }
        }
        send({ type: 'error', error: { code: err.code || RECHARGE_REQUIRED_CODE, message: err.message, ...(err.details && { details: err.details }) } });
        send({ type: 'state', state: 'listening' });
        return;
      }
      // Save the user's turn in PARALLEL with making the reply (it used to
      // be awaited serially before the model even started). The save chain
      // keeps hunt order: the reply's save queues behind this one, and
      // anything that needs the hunt id awaits userSaved first.
      const userSaved = saveToChat('user', text);
      const brief = briefPrefetch ?? reportsBrief(authed.userId).catch(() => '');
      briefPrefetch = null;
      // Deterministic voice commands first: hang-up, mute, hold, callback,
      // status — no LLM call, so they work even when the model is slow or
      // down, and "call kaat de" never waits on a model reply.
      const command = parseVoiceCommand(text, { now: new Date() });
      if (held && !(command && ['resume', 'hangup', 'unmute'].includes(command.kind))) {
        // On hold: only resume / hang-up / unmute answer; anything else is
        // saved and left unanswered until the user resumes.
        busy = false;
        send({ type: 'state', state: 'listening' });
        return;
      }
      if (command) {
        busy = true;
        const handled = await runVoiceCommand(command, turnLang, isStale, userSaved);
        busy = false;
        if (handled) {
          if (isStale() || ws.readyState !== 1) return;
          send({ type: 'state', state: 'listening' });
          if (!muted && !held) idle?.start();
          return;
        }
        // Not handled (e.g. a callback with no hunt yet): the LLM answers.
      }
      busy = true;
      send({ type: 'state', state: 'thinking' });
      turnTiming?.mark('llmStart');
      // Stream the reply and speak its first sentence as soon as it exists,
      // while the model is still writing the rest: first audio in ~1 s of
      // model time instead of after the whole reply.
      let firstSentence = '';
      const chunkSpeaks = []; // streamed chunks, synthesis overlapping generation
      let preSentPromise = null;
      const lineGate = { failed: false }; // a dead part stops later parts speaking alone
      // The turn's voice, decided ONCE here: both the first chunk and
      // the rest speak with it — no re-decision per speak() call.
      const turnVoiceId = voiceForLanguage(voiceId, turnLang.code);
      // First audio frame out: log the whole turn's stage timing (proof
      // for the <=1.8 s first-audio target, stage by stage).
      const timing = turnTiming;
      const logFirstAudio = () => {
        if (!timing || timing.has('firstAudioSent')) return;
        timing.mark('ttsFirstByte');
        timing.mark('firstAudioSent');
        logger.info({ callId, ...timing.summary() }, 'call turn timing');
      };
      const { reply, action, card, stale: replyStale, spokenPrefix = '' } = await voiceReply({
        isStale,
        turnKey: `${callId}:${myTurn}`,
        history: [...chatContext, ...history],
        text,
        lang: turnLang,
        userId: authed.userId,
        callId,
        chatId: userSaved.then(() => chatId),
        free: Boolean(gate?.free),
        userName,
        brief,
        onSentence: (sentence) => {
          turnTiming?.mark('llmFirstClause');
          if (isStale()) return;
          firstSentence ||= sentence;
          const idx = chunkSpeaks.length;
          let resolveSent;
          const sentPromise = new Promise((resolve) => { resolveSent = resolve; });
          if (idx === 0) preSentPromise = sentPromise;
          const p = speak(sentence, { langCode: turnLang.code, isStale, lineId, voiceId: turnVoiceId, onSent: resolveSent, onFirstAudio: logFirstAudio, finalPart: false, turn: myTurn, continuationOfSpoken: idx > 0, lineGate });
          p.catch(() => resolveSent(false)); // a failed speak must never hang the turn
          chunkSpeaks.push(p);
        },
      });
      // Wait only until the first chunk is SENT (synthesized), not until it
      // finishes playing: the rest is synthesized while the first chunk
      // plays, so there is no silent gap between them. (The old code
      // awaited the whole first-sentence playback, then started making
      // the rest's audio — a multi-second pause mid-reply.)
      const preSent = chunkSpeaks.length ? await preSentPromise : false;
      const preResults = (await Promise.all(chunkSpeaks.map((p) => Promise.race([p, Promise.resolve(null)])))).filter(Boolean);
      const preSpoke = preResults.length ? preResults.some((r) => r.deliveredParts > 0) : preSent;
      const preSilent = Boolean(lineGate.failed && !preSpoke);
      const pre = chunkSpeaks.length ? { sent: preSent } : null;
      if (replyStale && !preSent) {
        if (chunkSpeaks.length) send({ type: 'audio_end', lineId, cancelled: true }); // held line must close, never hang
        busy = false; return;
      } // tool turn superseded: nothing executed, nothing spoken
      if (isStale() || ws.readyState !== 1) {
        // The pre-speak part was finalPart:false, so no audio_end has
        // gone out for this line yet: close it here or the client
        // stays stuck in "speaking" for a line that will never finish.
        if (chunkSpeaks.length) send({ type: 'audio_end', lineId, cancelled: true });
        // Barge-in after the first chunk went out: the user heard part
        // of this reply, so it is saved (whole, as generated) and kept in
        // history — never silently dropped as if it was never said. Only
        // a reply with no frame sent is dropped for the newer turn.
        if (preSent) {
          history.push({ role: 'assistant', text: reply, at: new Date().toISOString() });
          await userSaved;
          await saveToChat('assistant', reply, { lineId });
        }
        return;
      }
      // Card tools: put the secure card on screen (call view + approvals).
      if (card) send({ type: 'card', card });
      if (action === 'end_call') {
        // Speak before saving (same as the normal path): the live line
        // exists before the saved copy arrives, so a short goodbye never
        // types once in the bubble and again as the live line.
        const rest = pre && spokenPrefix && reply.startsWith(spokenPrefix) ? reply.slice(spokenPrefix.length).trim() : (pre && !spokenPrefix ? reply : reply);
        if (pre && !rest) send({ type: 'audio_end', lineId });
        await hangUp('user_asked', reply, turnLang.code, { speakLine: pre ? rest || null : reply, lineId, silentOnly: preSilent, continuationOfSpoken: Boolean(pre && preSpoke && rest) });
        await userSaved;
        await saveToChat('assistant', reply, { lineId });
        return;
      }
      // Speak BEFORE saving: the caption (live line) exists before the saved
      // copy can arrive, so the saved copy never animates a second pass
      // (the no-caption-1 path: short / single-sentence replies used to be
      // saved first and typed, then the caption typed them again). A reply
      // that went stale before a single frame went out is never saved; one
      // the user heard (even partly) is saved, so the hunt keeps it.
      const entry = { role: 'assistant', text: reply, at: new Date().toISOString() };
      history.push(entry);
      // The first chunk already went out: speak only the rest of the reply.
      // Its synthesis overlaps the first chunk's playback (the client
      // queues the audio), and the saves below overlap both.
      const rest = pre && spokenPrefix && reply.startsWith(spokenPrefix) ? reply.slice(spokenPrefix.length).trim() : (pre && !spokenPrefix ? reply : reply);
      if (!rest && chunkSpeaks.length) send({ type: 'audio_end', lineId }); // streamed chunks were the whole line: close it
      let restSpeak = null;
      const restSent = rest
        ? await new Promise((resolve) => {
            restSpeak = speak(rest, { langCode: turnLang.code, isStale, lineId, voiceId: turnVoiceId, onSent: resolve, onFirstAudio: logFirstAudio, turn: myTurn, silentOnly: preSilent, continuationOfSpoken: Boolean(pre && preSpoke), lineGate });
            restSpeak.catch(() => resolve(false));
          })
        : preSent;
      const anySent = Boolean(preSent || restSent);
      if (isStale() && !anySent) {
        history.splice(history.indexOf(entry), 1);
        await Promise.allSettled([...chunkSpeaks, restSpeak].filter(Boolean));
        return;
      }
      // A reply any frame of which was sent is heard (at least partly):
      // save it even if a newer turn arrived meanwhile. rollbackUnspoken
      // is only for a reply that never went out at all. Saving now (while
      // the audio plays) also keeps it off the path back to listening.
      await userSaved;
      const saved = await saveToChat('assistant', reply, { isStale: anySent ? null : isStale, lineId });
      // Persist the transcript on the call record, with the audio proof for
      // this call (bytes sent, fallbacks, client playback failures).
      await userData(authed.userId).calls.patch(callId, { transcript: history, audioBytesSent, audioFallbacks, playbackFailures }).catch(() => {});
      // Only now wait for playback to actually finish before listening again.
      const settled = await Promise.allSettled([...chunkSpeaks, restSpeak].filter(Boolean));
      // Spoken-so-far commit: if the line was cut off or incomplete,
      // history (what the model believes it said) keeps only the words
      // actually heard — the saved hunt copy keeps the full reply.
      const results = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
      const wasIncomplete = results.some((r) => r?.incomplete);
      const wasInterrupted = results.some((r) => r?.interrupted);
      if (wasIncomplete || wasInterrupted) {
        const playedMs = lastPlayback?.lineId === lineId ? lastPlayback.playedMs : null;
        const heard = playedMs != null ? spokenSoFar(reply, playedMs) : (preSpoke ? (spokenPrefix || firstSentence) : '');
        if (heard && heard.length < reply.length) entry.text = heard;
      }
      if (isStale() && !anySent) {
        await rollbackUnspoken(entry, saved);
        return;
      }
      if (isStale()) return; // heard + saved; the newer turn owns the screen now
      if (action === 'mute') {
        muted = true;
        audioBuf = [];
        audioBytes = 0;
        send({ type: 'mute', muted: true });
      }
      busy = false;
      send({ type: 'state', state: 'listening' });
      if (!muted && !held) idle?.start();
    }

    ws.on('close', async () => {
      clearTimeout(authTimer);
      turnSeq += 1;
      bumpEpoch(); // no synthesis outlives the socket
      if (callSockets.get(callId) === ws) callSockets.delete(callId);
      idle?.stop();
      speaking?.done({ interrupted: true });
      if (authed) {
        await saveCallSummary().catch(() => {});
        await endCall(authed.userId, callId).catch(() => {});
      }
    });
  });
  return wss;
}

/**
 * A spoken line as synthesis chunks: the first sentence on its own (so
 * B0SS starts talking sooner), then the rest sentence by sentence, merged
 * up to ~160 chars. Each chunk is synthesized and sent while the previous
 * one plays, so a long reply never waits for its whole audio up front and
 * has no silent gap between sentences. A single very long sentence is cut
 * at word boundaries. Joining the chunks with spaces gives the line back.
 */
export function splitSpokenChunks(line) {
  const text = String(line ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return [];
  if (text.length < 160) return [text]; // one synthesis, no gap possible
  const sentences = text.match(/[^.!?।]+[.!?।]["')\]]?|[^.!?।]+$/gu)?.map((x) => x.trim()).filter(Boolean) ?? [text];
  const chunks = [];
  let current = '';
  const push = () => {
    if (current) chunks.push(current);
    current = '';
  };
  for (const sentence of sentences) {
    if (sentence.length > 220) {
      push();
      let rest = sentence;
      while (rest.length > 160) {
        const cut = rest.lastIndexOf(' ', 160);
        const at = cut >= 80 ? cut : 160;
        chunks.push(rest.slice(0, at).trim());
        rest = rest.slice(at).trim();
      }
      current = rest;
      continue;
    }
    // The first chunk merges sentences until it is ~60 chars (~4 s of
    // speech) so the next synthesis finishes while it plays — a lone
    // short first sentence guaranteed a mid-line silence. Later chunks
    // merge up to ~280 chars: every chunk is a fresh connection to
    // Microsoft, and connection bursts from this IP get throttled.
    const limit = chunks.length === 0 ? 60 : 280;
    if (current && current.length >= limit) push();
    else if (current && chunks.length > 0 && current.length + sentence.length + 1 > 280) push();
    current = current ? `${current} ${sentence}` : sentence;
  }
  push();
  return chunks.length ? chunks : [text];
}

/**
 * Splits a spoken line after its first sentence when the line is long
 * enough to be worth it: ['first sentence.', 'the rest'] or [line, ''].
 */
export function splitFirstSentence(line) {
  const text = String(line ?? '').trim();
  if (text.length < 90) return [text, ''];
  const m = /^(.{20,220}?[.!?।]["')\]]?)\s+(\S[\s\S]*)$/u.exec(text);
  return m ? [m[1], m[2]] : [text, ''];
}

/** The hunt's last few messages as call context (model only; never re-saved). */
async function recentChatContext(userId, chatId) {
  try {
    const { allMessages } = await import('./chats.js');
    const all = await allMessages(userId, chatId);
    return all
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content)
      .slice(-8)
      .map((m) => ({ role: m.role, text: String(m.content).slice(0, 600), at: m.createdAt }));
  } catch {
    return [];
  }
}
