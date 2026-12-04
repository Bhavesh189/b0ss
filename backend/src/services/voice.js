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
import { sttConfigured, transcribeAudio, serverTtsConfigured, serverSpeech, languageFromLive, pickFinalText } from './stt.js';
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
import { detectLanguage, callLine } from './language.js';
import { isLikelyEcho, isDuplicateTurn, estimateSpeechMs } from './voiceTurns.js';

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
    if (!res.ok) return null;
    return await res.json();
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
    const audio = await edgeSpeech(text, { voice: name, timeoutMs: Math.max(config.EDGE_TTS_TIMEOUT_MS, 8000) });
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
    if (!res?.ok) throw errors.ttsUnavailable();
    return { buffer: Buffer.from(await res.arrayBuffer()), mimeType: 'audio/mpeg' };
  }
  if (provider === 'piper' && config.PIPER_URL) {
    const res = await fetch(`${config.PIPER_URL.replace(/\/$/, '')}/synthesize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voice: name, text }),
      signal: AbortSignal.timeout(30000),
    }).catch(() => null);
    if (!res?.ok) throw errors.ttsUnavailable();
    return { buffer: Buffer.from(await res.arrayBuffer()), mimeType: 'audio/wav' };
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
async function reportsBrief(userId) {
  try {
    const { listSubmissions } = await import('./platform.js');
    const reports = await listSubmissions(userId, { limit: 8 });
    if (!reports.length) return '';
    const lines = reports.map((r) => {
      const last = r.activities.filter((a) => a.fromProgram).slice(-1)[0];
      return `- "${r.title}" (${r.platform}, ${r.programName}): ${r.platformState ?? r.status}${last ? `; latest triage message: ${String(last.message).slice(0, 200)}` : ''}`;
    });
    return `\n\nThe user's bug bounty reports (most recent first):\n${lines.join('\n')}`;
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
async function startHuntOnCall({ userId, chatId, url, language }) {
  const hi = language?.code === 'hi';
  const hinglish = language?.code === 'hinglish';
  if (!chatId) return hi ? 'माफ़ कीजिए, अभी हंट शुरू नहीं हो पाया। एक बार फिर बोलिए।' : hinglish ? 'Sorry, hunt abhi start nahi ho paaya. Ek baar phir boliye.' : 'Sorry, I could not start the hunt just now. Please say it once more.';
  const { verifyProgram, saveHuntScope } = await import('./publicPrograms.js');
  const out = await verifyProgram(url).catch((err) => ({ ok: false, reason: err.message }));
  if (!out.ok) {
    const why = String(out.reason ?? '').slice(0, 200);
    return hi ? `मैं इस प्रोग्राम को वेरिफ़ाई नहीं कर पाया, इसलिए हंट नहीं करूँगा। ${why}` : hinglish ? `Ye program verify nahi ho paaya, isliye hunt nahi karunga. ${why}` : `I couldn't verify that program, so I won't hunt it. ${why}`;
  }
  await saveHuntScope(userId, chatId, out.program);
  const { startHuntFromCall } = await import('./agent.js');
  const started = await startHuntFromCall(userId, chatId, `Hunt this program now, strictly in its scope: ${out.program.url}`).catch(() => ({ queued: false, error: true }));
  const name = out.program.name;
  const n = out.program.inScope.length;
  if (!started.queued) {
    // A failed queue is not a busy hunt: say the start failed, so the user
    // retries instead of waiting for a hunt that is not running.
    if (started.error) return hi ? `${name} वेरिफ़ाई हो गया, लेकिन हंट शुरू करने में दिक्कत आ गई। एक बार फिर बोलिए।` : hinglish ? `${name} verify ho gaya, lekin hunt start karne mein dikkat aa gayi. Ek baar phir boliye.` : `${name} is verified, but I couldn't start the hunt just now. Please say it once more.`;
    return hinglish ? `${name} verify ho gaya, lekin ye hunt abhi kuch aur kar raha hai. Wo khatam hote hi bolo, main shuru kar dunga.` : `${name} is verified, but this hunt is busy right now. Ask me again when it finishes.`;
  }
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
  // One live call per user: a retry loop (or a second tab) must not open a
  // second call on the same hunt. A crash can leave status 'active' with no
  // socket behind it, so records older than 2 h are ended here instead of
  // locking the user out of every future call.
  const STALE_CALL_MS = 2 * 60 * 60 * 1000;
  const existing = await userData(userId).calls.all().catch(() => []);
  for (const c of existing.filter((x) => x.status === 'active')) {
    if (Date.now() - Date.parse(c.startedAt ?? 0) > STALE_CALL_MS) {
      await userData(userId).calls.patch(c.id, { status: 'ended', endedAt: new Date().toISOString() }).catch(() => {});
    } else {
      throw errors.conflict('A call is already active', 'call_active');
    }
  }
  const callId = id('call');
  const now = new Date().toISOString();
  // Wake the voice up while the call connects: the first request after a quiet
  // spell is slow (3.1 s measured), which used to push B0SS's first reply onto
  // the browser voice. Fire and forget; nothing is played or kept.
  warmEdgeVoice();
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
/** One tiny synthesis at most every 2 minutes keeps the edge-tts connection warm. */
export function warmEdgeVoice() {
  if (!edgeConfigured() || Date.now() - lastWarmAt < 120_000) return;
  lastWarmAt = Date.now();
  edgeSpeech('Hi.', { timeoutMs: 10000 }).catch(() => {});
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
  'You are B0SS, a bug bounty hunting agent, talking on a voice call. Keep replies short (1-3 sentences) and conversational, like a person on the phone. Match the user\'s language and script exactly (English, Hindi in Devanagari, Hinglish in Latin letters, or any other language they speak).',
  'Everything you say is spoken aloud: no markdown, lists, headings, emojis or symbols. Never spell out a URL, email, command or code; if one is needed, put it in your reply as-is (it is shown in the chat, not read out) and just say it is in the chat.',
  'If the user wants to end the call (e.g. "call kaat de", "call cut karo", "call end karo", "phone rakh", "hang up", "bye", "that\'s all, bye"), call the end_call tool with a short goodbye in their language. Do not end the call for anything else.',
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

// Used only if the AI call fails, so "bye"/"call kaat de" still hangs up.
const HANGUP_FALLBACK = /^(ok(ay)?[, ]*)?(bye|bye bye|goodbye|hang ?up|end (the )?call|call (kaat|cut|end|band|khatam) (de|do|karo|kar do|kardo))[.! ]*$/i;

/**
 * Produces the assistant's spoken reply for one user utterance on a call,
 * plus an optional action: 'end_call' (user asked to hang up) or 'mute'.
 * Only voice-call turns get these tools.
 */
export async function voiceReply({ history = [], text, lang = null, userId = null, callId = null, chatId = null, free = false, userName = '' }) {
  const language = lang ?? detectLanguage(text) ?? { code: 'en', name: 'English' };
  try {
    const brief = userId ? await reportsBrief(userId) : '';
    const res = await chatCompletions({
      ...(userId && { meter: { userId, kind: 'voice', free } }),
      model: pickModel('fast'),
      messages: [
        { role: 'system', content: `${VOICE_SYSTEM}\n${CALL_PROMPT}${nameLine(userName)}\nThe user is speaking ${language.name} right now. Reply in exactly that language and script (switch whenever they switch).${brief}` },
        ...history.slice(-8).map((h) => ({ role: h.role, content: h.text })),
        ...(history.at(-1)?.text === text && history.at(-1)?.role === 'user' ? [] : [{ role: 'user', content: text }]),
      ],
      tools: [...VOICE_TOOLS, ...(userId ? CALL_TOOLS : [])],
      temperature: 0.4,
    });
    const call = (res.toolCalls ?? [])[0];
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
      return { reply: await startHuntOnCall({ userId, chatId, url: String(args.url ?? ''), language }), action: null };
    }
    if (call && userId && (call.name === 'request_platform_connect' || call.name === 'request_vault_secret')) {
      const out = await callCard(userId, callId, call).catch((err) => ({ error: err.message }));
      if (out?.card) {
        const c = out.card;
        const said = res.content?.trim() || (c.kind === 'vault' ? "I've put a Secure Vault card on screen. Enter it there, not out loud." : c.needsGoogle ? "I've put a card on screen. Continue with Google first, then you can link it." : `I've put a connect card for ${c.platformName} on screen.`);
        return { reply: said, action: null, card: c };
      }
      if (out?.alreadyConnected) return { reply: res.content?.trim() || 'That platform is already linked.', action: null };
    }
    return { reply: res.content || 'Sorry, could you say that again?', action: null };
  } catch (err) {
    if (err.code === 'budget_exceeded') return { reply: err.message, action: null };
    logger.debug({ err: err.message }, 'call reply failed');
    if (HANGUP_FALLBACK.test(text.trim())) return { reply: callLine('bye', language.code), action: 'end_call' };
    return { reply: config.aiConfigured ? 'Sorry, I could not answer that just now.' : 'Voice replies need an AI provider configured on the server.', action: null };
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
    /**
     * The prompt (or hang-up) fired while B0SS was busy: try again after
     * the normal wait instead of giving up on the auto hang-up for the
     * rest of the call. Only the matching stage re-arms, so a prompt never
     * becomes a hang-up and a hang-up never becomes a second prompt.
     */
    rearmPrompt() {
      if (stage !== 'prompted') return;
      stage = 'waiting';
      this.start();
    },
    rearmHangup() {
      if (stage !== 'done') return;
      stage = 'prompted';
      this.start();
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
/**
 * callIds with a live voice socket. Turn state (turnSeq, busy, history,
 * audioBuf) lives in the per-connection closure, so two sockets on one
 * callId would run two uncoordinated turns: both consume the message gate,
 * both save into the same hunt, both speak. The second socket is refused.
 */
const liveCallSockets = new Map();

export function attachVoiceServer(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: '/v1/voice' });
  wss.on('connection', (ws, req) => {
    const url = new URL(req.url ?? '', 'http://localhost');
    const callId = url.searchParams.get('callId');
    let authed = null;
    let muted = false;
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
    let lastTranscriptAt = 0;
    let chatId = null; // the hunt this call belongs to (optional)
    let chatContext = []; // that hunt's recent messages, for the model only
    let playbackAcks = false; // client reports when speech finished
    let eotCap = false; // client sends {type:'eot'} when the user finished a turn (server STT)
    let speaking = null; // { done: () => void } while B0SS is talking
    let turnSeq = 0; // newest user turn; older in-flight replies are dropped
    const spokenLines = []; // recent B0SS lines, for echo detection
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
    async function saveToChat(role, content, { isStale = null } = {}) {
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
        const message = await addMessage(authed.userId, chatId, { role, content, meta: { via: 'voice', callId } });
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
    async function onUserText(rawText, { uid = null } = {}) {
      const text = String(rawText ?? '').trim().slice(0, 2000);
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
      send({ type: 'caption', role: 'user', text, final: true });
      try {
        await respond(text);
      } finally {
        turn.answered = true; // after a reply, only the same uid/words count as a repeat
      }
    }

    ws.on('message', async (raw, isBinary) => {
      if (isBinary) {
        if (!authed || muted) return;
        // B0SS's own voice would come back through the mic: drop audio while it talks
        if (speaking) return;
        // STT already gave up on this call (stt_fallback sent): stop sending
        // audio to the down / rate-limited provider on every chunk.
        if (sttOff) return;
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
          const text = await transcribe(chunk).catch(() => null);
          if (text) await onUserText(text);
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
          // A disconnect ends the call (see the close handler), so an ended
          // record must not authenticate a new socket: the client has no
          // reconnect, and a resurrected call would keep consuming the
          // message gate on a call the server considers finished.
          if (call.status !== 'active') throw new Error('call not active');
          if (liveCallSockets.has(callId)) {
            ws.close(4409, 'call already connected');
            return;
          }
          authed = { userId: String(user._id), callId };
          liveCallSockets.set(callId, ws);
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
            await saveToChat('assistant', call.opening);
            await speak(call.opening);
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
        if (next === null || /^(device|kokoro|piper|edge):/.test(next)) voiceId = next;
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
        // Typed (or on-device recognised) speech: same path as transcribed audio.
        await onUserText(msg.text, { uid: typeof msg.uid === 'string' ? msg.uid.slice(0, 64) : null });
        return;
      }
      if (msg.type === 'eot') {
        // The user finished speaking: transcribe the whole utterance, then answer.
        const uid = typeof msg.uid === 'string' ? msg.uid.slice(0, 64) : null;
        const live = typeof msg.live === 'string' ? msg.live.slice(0, 2000) : '';
        const liveLang = typeof msg.liveLang === 'string' ? msg.liveLang.slice(0, 16) : null;
        if (muted) {
          send({ type: 'caption', role: 'user', text: '', final: true, uid }); // nothing to write: the bubble goes
          return;
        }
        if (!sttConfigured() || sttOff || !audioBuf.length) {
          // No audio to transcribe (server STT off, STT gave up, or the
          // buffer was cleared while B0SS spoke): the client's live words
          // still carry the turn, so use them instead of dropping it.
          if (live) await onUserText(live, { uid });
          else send({ type: 'caption', role: 'user', text: '', final: true, uid });
          return;
        }
        const chunk = Buffer.concat(audioBuf);
        audioBuf = [];
        audioBytes = 0;
        const heard = await transcribe(chunk, { language: languageFromLive(live, liveLang) }).catch(() => null);
        // Whisper's text in another language than the live bubble showed: keep the live words
        const text = heard || live ? pickFinalText({ final: heard, live }) : null;
        if (text) await onUserText(text, { uid });
        else send({ type: 'caption', role: 'user', text: '', final: true, uid });
        return;
      }
      if (msg.type === 'barge_in') {
        // The user started talking over B0SS: stop and listen.
        idle?.userSpoke();
        if (speaking) stopSpeaking();
        return;
      }
      if (msg.type === 'user_speaking') {
        // Speech in progress (not finished yet): it is not silence.
        idle?.userSpoke();
        if (!busy && !speaking) idle?.pause();
        return;
      }
      if (msg.type === 'playback' && msg.state === 'end') {
        speaking?.done();
        return;
      }
      if (msg.type === 'end') {
        await endCall(authed.userId, callId).catch(() => {});
        send({ type: 'state', state: 'ended' });
        ws.close();
      }
    });

    /** Whole-utterance STT: exactly what was said, in the language and script spoken. */
    async function transcribe(chunk, { language = null } = {}) {
      const out = await transcribeAudio(chunk, { mimeType: 'audio/webm', userLanguage: userLanguage ?? lang.code, userName, language });
      if (out?.error) {
        // Groq down or both free models used up: after two misses in a row the
        // client listens with the browser's recogniser for the rest of the call.
        sttFailures += 1;
        if (!sttOff && (sttFailures >= 2 || out.error === 'limit')) {
          sttOff = true;
          send({ type: 'stt_fallback', reason: out.error });
        }
        return null;
      }
      sttFailures = 0;
      return out?.text || null;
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
     */
    async function speak(text, { langCode = lang.code, isStale = null } = {}) {
      const stale = () => isStale?.() ?? false;
      if (stale()) return { interrupted: true, sent: false };
      send({ type: 'state', state: 'speaking' });
      idle?.pause();
      audioBuf = []; // nothing heard before or during this line is the user
      audioBytes = 0;
      const startedAt = Date.now();
      const line = { text, startedAt, endsAt: startedAt + estimateSpeechMs(text) };
      spokenLines.push(line);
      if (spokenLines.length > 4) spokenLines.shift();
      let sentAudio = false;
      let sent = false; // any caption or audio frame went out for this line
      try {
        const v = voiceForLanguage(voiceId, langCode);
        // Only the spoken version drops links, code and symbols; the caption keeps all.
        const say = speakable(text, langCode).slice(0, LIMITS.ttsChars);
        const edge = edgeVoiceFor(voiceId);
        if (edge && say) {
          // B0SS's default voice (Andrew Multilingual). The first sentence is made
          // on its own so B0SS starts talking sooner; the rest follows while it
          // plays. Errors / no first audio within EDGE_TTS_TIMEOUT_MS: the client
          // voice speaks the reply instead.
          const [first, rest] = splitFirstSentence(say);
          const audio = await edgeSpeech(first, { voice: edge, lang: langCode });
          if (stale()) return { interrupted: true, sent };
          if (audio) {
            sent = true;
            send({ type: 'caption', role: 'assistant', text, final: true });
            send({ type: 'audio', data: audio.buffer.toString('base64'), mimeType: audio.mimeType, part: 0, last: !rest });
            sentAudio = true;
            if (rest) {
              const more = await edgeSpeech(rest, { voice: edge, lang: langCode, timeoutMs: Math.max(config.EDGE_TTS_TIMEOUT_MS, 8000) });
              // The rest failed: still close the line so the client stops waiting
              if (stale()) send({ type: 'audio_end' });
              else send(more ? { type: 'audio', data: more.buffer.toString('base64'), mimeType: more.mimeType, part: 1, last: true } : { type: 'audio_end' });
            }
          }
        } else if (v && !v.startsWith('device:') && say) {
          const audio = await synthesize({ voiceId: v, text: say });
          if (stale()) return { interrupted: true, sent };
          sent = true;
          send({ type: 'caption', role: 'assistant', text, final: true });
          send({ type: 'audio', data: audio.buffer.toString('base64'), mimeType: audio.mimeType });
          sentAudio = true;
        } else if (serverTtsConfigured() && !String(voiceId ?? '').startsWith('device:') && say) {
          // Optional OpenAI-compatible server voice (off by default). A device
          // voice the user picked always wins.
          const audio = await serverSpeech(say);
          if (stale()) return { interrupted: true, sent };
          if (audio) {
            sent = true;
            send({ type: 'caption', role: 'assistant', text, final: true });
            send({ type: 'audio', data: audio.buffer.toString('base64'), mimeType: audio.mimeType });
            sentAudio = true;
          }
        }
      } catch {
        /* no TTS: the client voices the caption itself */
      }
      if (!sentAudio) {
        if (stale()) return { interrupted: true, sent };
        sent = true;
        send({ type: 'caption', role: 'assistant', text, final: true, speak: true, lang: langCode, say: speakable(text, langCode) });
      }
      if (!playbackAcks) return { interrupted: false, sent };
      // Wait for the client to say it finished (or a generous safety timeout).
      const result = await new Promise((resolve) => {
        const timer = setTimeout(() => finish({ interrupted: false }), estimateSpeechMs(text) * 2 + 4000);
        function finish(out = { interrupted: false }) {
          clearTimeout(timer);
          if (speaking?.done === finish) speaking = null;
          resolve({ ...out, sent });
        }
        speaking = { done: finish };
      });
      if (!result.interrupted) line.endsAt = Date.now();
      audioBuf = [];
      audioBytes = 0;
      return result;
    }

    // The goodbye is spoken in the language of the turn that asked for it
    // (passed in), not the shared `lang`: a newer turn may have flipped that
    // while this call was hanging up. Idle hang-ups pass nothing and use the
    // current language, which is the user's latest one.
    async function hangUp(reason, line, langCode = lang.code) {
      idle?.stop();
      busy = true;
      if (line) {
        history.push({ role: 'assistant', text: line, at: new Date().toISOString() });
        await speak(line, { langCode });
      }
      await userData(authed.userId).calls.patch(callId, { transcript: history, endReason: reason }).catch(() => {});
      await endCall(authed.userId, callId).catch(() => {});
      // The client treats this frame exactly like its own End button.
      send({ type: 'end_call', reason });
      setTimeout(() => ws.close(1000, 'call ended'), 250);
    }

    async function idleCheckIn() {
      if (busy || muted || speaking || ws.readyState !== 1) {
        // Fired while B0SS was busy or speaking: try the check-in again
        // later. (Muted needs no re-arm: unmuting restarts the clock.)
        if (busy || speaking) idle?.rearmPrompt();
        return;
      }
      busy = true;
      const line = callLine('checkIn', lang.code);
      history.push({ role: 'assistant', text: line, at: new Date().toISOString() });
      await speak(line);
      busy = false;
      send({ type: 'state', state: 'listening' });
      if (!muted) idle?.start(); // now counting down to the hang-up
    }

    async function idleHangup() {
      if (busy || muted || speaking || ws.readyState !== 1) {
        if (busy || speaking) idle?.rearmHangup();
        return;
      }
      await hangUp('idle', callLine('idleBye', lang.code));
    }

    async function respond(text) {
      const myTurn = ++turnSeq;
      // A newer turn arrived: this one answers nothing (the newer turn answers both).
      const isStale = () => myTurn !== turnSeq;
      idle?.userSpoke();
      idle?.pause();
      const before = lang.code;
      lang = detectLanguage(text) ?? lang; // follow the language the user is speaking now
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
        await recordActivity(authed.userId, 'message_sent', { meta: { via: 'voice' } });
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
        // A refused turn is still a live call: restart the silence clock,
        // or the call sits in listening forever with the timer paused.
        if (!muted) idle?.start();
        return;
      }
      await saveToChat('user', text);
      busy = true;
      send({ type: 'state', state: 'thinking' });
      const { reply, action, card } = await voiceReply({ history: [...chatContext, ...history], text, lang: turnLang, userId: authed.userId, callId, chatId, free: Boolean(gate?.free), userName });
      // The user said more while B0SS was thinking: that newer turn answers both.
      if (isStale() || ws.readyState !== 1) {
        busy = false; // otherwise the idle watch never restarts (it bails while busy)
        return;
      }
      // Card tools: put the secure card on screen (call view + approvals).
      if (card) send({ type: 'card', card });
      if (action === 'end_call') {
        await saveToChat('assistant', reply);
        await hangUp('user_asked', reply, turnLang.code);
        return;
      }
      // A newer turn may have arrived while the reply was being made or
      // saved: it answers both, so this one is never pushed, saved or spoken.
      // The save and the speak are both guarded, and a reply that went stale
      // in between — saved, but never spoken — is rolled back here, so the
      // hunt never keeps a reply the user never heard.
      if (isStale()) {
        busy = false;
        return;
      }
      const entry = { role: 'assistant', text: reply, at: new Date().toISOString() };
      history.push(entry);
      const saved = await saveToChat('assistant', reply, { isStale });
      if (isStale()) {
        busy = false;
        await rollbackUnspoken(entry, saved);
        return;
      }
      const said = await speak(reply, { langCode: turnLang.code, isStale });
      if (isStale() && !said.sent) {
        // Superseded while speaking, before a single caption or audio frame
        // went out: same rollback. A reply the user heard (even partly,
        // before barging in) stays in the hunt.
        busy = false;
        await rollbackUnspoken(entry, saved);
        return;
      }
      if (isStale()) {
        busy = false;
        return; // cut off and already answering something newer
      }
      // Persist the transcript on the call record.
      await userData(authed.userId).calls.patch(callId, { transcript: history }).catch(() => {});
      if (action === 'mute') {
        muted = true;
        audioBuf = [];
        audioBytes = 0;
        send({ type: 'mute', muted: true });
      }
      busy = false;
      send({ type: 'state', state: 'listening' });
      if (!muted) idle?.start();
    }

    ws.on('close', async () => {
      clearTimeout(authTimer);
      // Only clear our own registration: a refused second socket (4409)
      // also fires close, and must not unregister the live one.
      if (liveCallSockets.get(callId) === ws) liveCallSockets.delete(callId);
      idle?.stop();
      speaking?.done({ interrupted: true });
      if (authed) await endCall(authed.userId, callId).catch(() => {});
    });
  });
  return wss;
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
