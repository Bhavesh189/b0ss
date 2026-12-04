/*
  callVoices.js — the list behind the call screen's voice picker.
  ---------------------------------------------------------------------------
  Order (Bhavesh, 2026-12-03): the on-device Kokoro voices first once that
  engine is ready, then the server's open-source voices (Piper/Kokoro, when
  the server has them), then this device's own voices, best first.
  Pure functions, no browser APIs (unit-tested in test/callVoices.test.mjs).
*/
import { voiceQuality } from './voiceChoice.js';

/*
  The kokoro-js voices that sound good enough for a call (its own quality
  grades, C+ and up). kokoro-js only speaks English, so these are English.
  Ids use the same "kokoro:" prefix the settings already accept.
*/
export const KOKORO_ON_DEVICE = [
  ['am_michael', 'Michael', 'male', 'en-US'],
  ['am_fenrir', 'Fenrir', 'male', 'en-US'],
  ['am_puck', 'Puck', 'male', 'en-US'],
  ['bm_george', 'George', 'male', 'en-GB'],
  ['bm_fable', 'Fable', 'male', 'en-GB'],
  ['af_heart', 'Heart', 'female', 'en-US'],
  ['af_bella', 'Bella', 'female', 'en-US'],
  ['af_nicole', 'Nicole', 'female', 'en-US'],
  ['af_sarah', 'Sarah', 'female', 'en-US'],
  ['af_kore', 'Kore', 'female', 'en-US'],
  ['bf_emma', 'Emma', 'female', 'en-GB'],
].map(([name, label, gender, locale]) => ({
  id: `kokoro:${name}`,
  kokoroName: name,
  name: `${label} (Kokoro)`,
  provider: 'kokoro',
  source: 'on-device',
  onDevice: true,
  gender,
  language: 'en',
  locale,
  previewUrl: null,
}));

/** How many device voices to show; browsers can offer 200+. */
export const DEVICE_LIMIT = 40;

/**
 * Voices for the call picker, in the order above.
 * @param {object[]} items      merged list from useVoices() (server + device)
 * @param {{ kokoroReady?: boolean, language?: string, selectedId?: string|null }} options
 */
export function callVoiceOptions(items = [], { kokoroReady = false, language = 'en', selectedId = null } = {}) {
  const server = items.filter((voice) => !voice.isDevice);
  const serverIds = new Set(server.map((voice) => voice.id));
  // The browser's Kokoro is only listed once it can actually speak
  const onDevice = kokoroReady ? KOKORO_ON_DEVICE.filter((voice) => !serverIds.has(voice.id)) : [];

  const lang = language === 'hinglish' ? 'hi' : language;
  const device = items
    .filter((voice) => voice.isDevice)
    .map((voice, index) => ({ voice, index, score: deviceScore(voice, lang) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ voice }) => voice);
  const shown = device.slice(0, DEVICE_LIMIT);
  // Never hide the voice the user already picked
  const picked = device.find((voice) => voice.id === selectedId);
  if (picked && !shown.includes(picked)) shown.push(picked);

  // B0SS's own default voice (Andrew Multilingual, made on the server) always first
  const defaults = server.filter((voice) => voice.isDefault);
  return [...defaults, ...onDevice, ...server.filter((voice) => !voice.isDefault), ...shown];
}

// The user's language first (and English, which every reply can use), then quality
function deviceScore(voice, lang) {
  const speaksIt = voice.language === lang || (lang === 'hi' && voice.hinglishCapable);
  const english = voice.language === 'en';
  const quality = { natural: 20, online: 10 }[voiceQuality(voice.native ?? voice)] ?? 0;
  return (speaksIt ? 200 : english ? 100 : 0) + quality;
}

/** The option shown as current: the saved pick if listed, else the call's live voice. */
export function currentOption(options, selectedId, fallback = null) {
  // Nothing picked: the default for everyone is B0SS's own voice, when the server has it
  if (!selectedId) return options.find((voice) => voice.isDefault) ?? fallback;
  return options.find((voice) => voice.id === selectedId) ?? fallback;
}

/*
  Short voice name for the call screen's chip on phones (~129px: the full
  "B0SS (Andrew) voice" label truncated to "B0SS (ANDRE…"). Just the
  person's name: "B0SS (Andrew)" -> "Andrew", "Michael (Kokoro)" ->
  "Michael", "Microsoft Andrew Online (Natural) - English (United States)"
  -> "Andrew". The full name stays in the chip's aria-label and the picker.
*/
export function shortVoiceName(name) {
  const clean = String(name ?? '')
    .replace(/^B0SS\s*/i, '')
    .replace(/[()]/g, ' ')
    .trim();
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length === 0) return String(name ?? '');
  if (/^(microsoft|google|apple|amazon)$/i.test(words[0]) && words[1]) return words[1];
  return words[0];
}
