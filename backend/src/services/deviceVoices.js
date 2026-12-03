/**
 * Device voices — the text-to-speech voices each of the user's browsers offers.
 *
 * Browser voices (speechSynthesis.getVoices()) only exist on the device, so the
 * frontend reports its list here (PUT /voice/device-voices) and the agent reads
 * it with list_device_voices when the user says "change your voice". The agent
 * can then save one with set_voice; the choice is validated against what the
 * device actually reported (or the server's open-source voices), never invented.
 *
 * Stored per user in device-voices.json, one entry per device (keyed by a hash
 * of the browser's device id, so the raw id is never kept). Small and capped.
 */
import crypto from 'node:crypto';
import { errors } from '../lib/errors.js';
import { Collection } from '../storage/userData.js';
import { patchSettings } from './settings.js';
import { publishUserEvent } from './userEvents.js';

export const MAX_DEVICE_VOICES = 60;
const MAX_DEVICES = 5;
const DEVICE_PREFIX = 'device:';

const devices = (userId) => new Collection(userId, 'device-voices');
const deviceKey = (deviceId) => crypto.createHash('sha256').update(String(deviceId)).digest('hex').slice(0, 20);

/** Trims one reported voice to the fields we keep. */
function cleanVoice(v) {
  const name = String(v?.name ?? '').trim().slice(0, 120);
  const uri = String(v?.voiceURI ?? v?.uri ?? name).trim().slice(0, 300);
  if (!name || !uri) return null;
  return { name, lang: String(v?.lang ?? '').slice(0, 20), uri, local: Boolean(v?.localService ?? v?.local), isDefault: Boolean(v?.default ?? v?.isDefault) };
}

/** Saves (replaces) the voice list of one device. Returns how many voices were kept. */
export async function reportDeviceVoices(userId, { deviceId, label, voices }) {
  const key = deviceKey(deviceId);
  const seen = new Set();
  const list = [];
  for (const raw of Array.isArray(voices) ? voices : []) {
    const v = cleanVoice(raw);
    if (!v || seen.has(v.uri)) continue;
    seen.add(v.uri);
    list.push(v);
    if (list.length >= MAX_DEVICE_VOICES) break;
  }
  const entry = { id: key, label: String(label ?? '').slice(0, 80) || 'Browser', voices: list, reportedAt: new Date().toISOString() };
  await devices(userId).update((items) => {
    const i = items.findIndex((d) => d.id === key);
    if (i === -1) items.push(entry);
    else items[i] = entry;
    // Keep only the most recently seen devices.
    items.sort((a, b) => (a.reportedAt < b.reportedAt ? 1 : -1));
    items.splice(MAX_DEVICES);
  });
  return { ok: true, count: list.length };
}

/** All reported devices, most recently active first. */
export async function listDeviceVoices(userId) {
  const items = await devices(userId).all();
  return items.sort((a, b) => (a.reportedAt < b.reportedAt ? 1 : -1));
}

/**
 * Finds a voice the user asked for among what their devices reported (or the
 * server voices passed in). Matches the exact voiceURI / id first, then the
 * name (case-insensitive), then a unique partial name match.
 */
export function matchVoice(wanted, deviceList, serverVoices = []) {
  const w = String(wanted ?? '').trim();
  if (!w) return { match: null, candidates: [] };
  const pool = [
    ...serverVoices.map((v) => ({ id: v.id, name: v.name, lang: v.locale ?? v.language ?? '', source: 'server' })),
    ...deviceList.flatMap((d) => d.voices.map((v) => ({ id: `${DEVICE_PREFIX}${v.uri}`, name: v.name, lang: v.lang, source: 'device', device: d.label }))),
  ];
  const lower = w.toLowerCase();
  const bare = lower.startsWith(DEVICE_PREFIX) ? lower.slice(DEVICE_PREFIX.length) : lower;
  const exact = pool.find((v) => v.id.toLowerCase() === lower || v.id.toLowerCase() === `${DEVICE_PREFIX}${bare}`) ?? pool.find((v) => v.name.toLowerCase() === bare);
  if (exact) return { match: exact, candidates: [] };
  const partial = pool.filter((v) => v.name.toLowerCase().includes(bare));
  const unique = [...new Map(partial.map((v) => [v.id, v])).values()];
  return unique.length === 1 ? { match: unique[0], candidates: [] } : { match: null, candidates: unique.slice(0, 10) };
}

/** Saves a validated voice as the user's voice and tells their open devices. */
export async function saveVoiceChoice(userId, voiceId) {
  if (!/^(kokoro|piper|device|[a-z]+):.{1,300}$/.test(String(voiceId))) throw errors.validation('Not a valid voice id', { field: 'voice' });
  const updated = await patchSettings(userId, { voiceId });
  // Same event the Settings page sends: every open tab applies the new voice.
  await publishUserEvent(userId, 'settings_changed', { settings: updated });
  return updated;
}
