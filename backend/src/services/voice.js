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
import { consumeMessage, assertCanReply, GOOGLE_REQUIRED_CODE } from './messageGate.js';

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
].join(' ');

const CALL_TOOLS = [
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

export async function createCall(userId, { voiceId = null } = {}) {
  // A call is a conversation: no free messages left and no Google means no call.
  await assertCanReply(userId);
  const callId = id('call');
  const now = new Date().toISOString();
  await userData(userId).calls.insert({ id: callId, voiceId, status: 'active', startedAt: now, endedAt: null, transcript: [] });
  return { callId, socketUrl: voiceSocketUrl() };
}

export async function endCall(userId, callId) {
  await userData(userId).calls.patch(callId, { status: 'ended', endedAt: new Date().toISOString() });
}

/**
 * Voice WebSocket (mounted at /v1/voice?callId=…).
 * Auth is the first frame {"type":"auth","token":…}; bad auth closes 4401,
 * no auth within 5 s closes the socket. The token never goes in the URL.
 */
export function attachVoiceServer(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: '/v1/voice' });
  wss.on('connection', (ws, req) => {
    const url = new URL(req.url ?? '', 'http://localhost');
    const callId = url.searchParams.get('callId');
    let authed = null;
    let muted = false;
    let audioBuf = [];
    let audioBytes = 0;
    let lastTranscriptAt = 0;
    const history = [];

    const send = (obj) => {
      if (ws.readyState === 1) ws.send(JSON.stringify(obj));
    };
    const authTimer = setTimeout(() => {
      if (!authed) ws.close(4401, 'auth timeout');
    }, 5000);

    ws.on('message', async (raw, isBinary) => {
      if (isBinary) {
        if (!authed || muted) return;
        audioBuf.push(raw);
        audioBytes += raw.length;
        // Transcribe roughly every 3 s of audio when STT is configured.
        if (config.STT_URL && audioBytes > 48000 && Date.now() - lastTranscriptAt > 2500) {
          lastTranscriptAt = Date.now();
          const chunk = Buffer.concat(audioBuf);
          audioBuf = [];
          audioBytes = 0;
          const text = await transcribe(chunk).catch(() => null);
          if (text) {
            history.push({ role: 'user', text, at: new Date().toISOString() });
            send({ type: 'caption', role: 'user', text, final: true });
            await respond(text);
          }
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
          clearTimeout(authTimer);
          send({ type: 'state', state: 'listening' });
        } catch {
          ws.close(4401, 'unauthorized');
        }
        return;
      }
      if (!authed) return; // ignore everything until auth succeeds
      if (msg.type === 'mute') muted = Boolean(msg.muted);
      // Typed (or browser-transcribed) line during a call
      if (msg.type === 'text' && typeof msg.text === 'string' && msg.text.trim()) {
        const text = msg.text.trim().slice(0, 2000);
        history.push({ role: 'user', text, at: new Date().toISOString() });
        await respond(text);
      }
      if (msg.type === 'end') {
        await endCall(authed.userId, callId).catch(() => {});
        send({ type: 'state', state: 'ended' });
        ws.close();
      }
    });

    async function transcribe(chunk) {
      const res = await fetch(`${config.STT_URL.replace(/\/$/, '')}/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/webm' },
        body: chunk,
        signal: AbortSignal.timeout(30000),
      }).catch(() => null);
      if (!res?.ok) return null;
      const data = await res.json().catch(() => null);
      return data?.text?.trim() || null;
    }

    async function respond(text) {
      // Every spoken turn counts as a message for the Google gate.
      try {
        await consumeMessage(authed.userId);
      } catch (err) {
        send({ type: 'error', error: { code: err.code || GOOGLE_REQUIRED_CODE, message: err.message } });
        send({ type: 'state', state: 'listening' });
        return;
      }
      send({ type: 'state', state: 'thinking' });
      let reply = 'Voice replies need an AI provider configured on the server.';
      try {
        const res = await chatCompletions({
          meter: { userId: authed.userId, kind: 'voice' },
          model: pickModel('fast'),
          messages: [
            { role: 'system', content: `${CALL_PROMPT}${await reportsBrief(authed.userId)}` },
            ...history.slice(-8).map((h) => ({ role: h.role, content: h.text })),
            { role: 'user', content: text },
          ],
          tools: CALL_TOOLS,
          temperature: 0.4,
        });
        reply = res.content || reply;
        // Card tools: put the secure card on screen (call view + approvals) and say so.
        const call = res.toolCalls?.[0];
        if (call) {
          const card = await callCard(authed.userId, callId, call).catch((err) => ({ error: err.message }));
          if (card?.card) {
            send({ type: 'card', card: card.card });
            reply = res.content?.trim() || (card.card.kind === 'vault' ? "I've put a Secure Vault card on screen. Enter it there, not out loud." : card.card.needsGoogle ? "I've put a card on screen. Continue with Google first, then you can link it." : `I've put a connect card for ${card.card.platformName} on screen.`);
          } else if (card?.alreadyConnected) {
            reply = res.content?.trim() || 'That platform is already linked.';
          }
        }
      } catch (err) {
        if (err.code === 'budget_exceeded') reply = err.message;
        logger.debug({ err: err.message }, 'call reply failed');
      }
      history.push({ role: 'assistant', text: reply, at: new Date().toISOString() });
      send({ type: 'state', state: 'speaking' });
      send({ type: 'caption', role: 'assistant', text: reply, final: true });
      // Speak the reply through the user's chosen voice when TTS is available.
      try {
        const { getSettings } = await import('./settings.js');
        const voiceId = (await getSettings(authed.userId)).voiceId;
        if (voiceId && !voiceId.startsWith('device:')) {
          const audio = await synthesize({ voiceId, text: reply.slice(0, LIMITS.ttsChars) });
          send({ type: 'audio', data: audio.buffer.toString('base64'), mimeType: audio.mimeType });
        }
      } catch {
        /* no TTS: captions only */
      }
      send({ type: 'state', state: 'listening' });
      // Persist the transcript on the call record.
      await userData(authed.userId).calls.patch(callId, { transcript: history }).catch(() => {});
    }

    ws.on('close', async () => {
      clearTimeout(authTimer);
      if (authed) await endCall(authed.userId, callId).catch(() => {});
    });
  });
  return wss;
}
