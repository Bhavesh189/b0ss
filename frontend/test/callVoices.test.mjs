// Call screen voice picker: which voices it lists, in which order.
import test from 'node:test';
import assert from 'node:assert/strict';
import { callVoiceOptions, currentOption, shortVoiceName, KOKORO_ON_DEVICE, DEVICE_LIMIT } from '../src/features/call/callVoices.js';

const device = (name, lang, extra = {}) => ({ id: `device:${name}`, name, isDevice: true, language: lang.split('-')[0], locale: lang, native: { name, lang }, ...extra });
const items = [
  { id: 'piper:en_US-ryan', name: 'Ryan (Piper)', source: 'open-source', language: 'en' },
  device('Google Deutsch', 'de-DE'),
  device('Microsoft Mark - English (United States)', 'en-US'),
  device('Microsoft Madhur Online (Natural) - Hindi (India)', 'hi-IN', { hinglishCapable: true }),
];

test('on-device Kokoro voices lead the list (after any default server voice), once the engine is ready', () => {
  const before = callVoiceOptions(items, { kokoroReady: false, language: 'en' });
  assert.ok(before.every((v) => !v.onDevice));
  const after = callVoiceOptions(items, { kokoroReady: true, language: 'en' });
  assert.equal(after.slice(0, KOKORO_ON_DEVICE.length).every((v) => v.onDevice && v.id.startsWith('kokoro:')), true);
  // then server voices, then device voices
  assert.equal(after[KOKORO_ON_DEVICE.length].id, 'piper:en_US-ryan');
  assert.ok(after.slice(KOKORO_ON_DEVICE.length + 1).every((v) => v.isDevice));
});

test('a default server voice stays first, ahead of Kokoro', () => {
  // In real production config Edge TTS lists B0SS (Andrew) with isDefault:
  // the default server voice is first, not Kokoro. The fixture above has
  // no default voice, so it cannot catch an ordering regression there.
  const withDefault = [{ id: 'edge:en-US-AndrewMultilingualNeural', name: 'B0SS (Andrew)', source: 'edge', language: 'en', isDefault: true }, ...items];
  const list = callVoiceOptions(withDefault, { kokoroReady: true, language: 'en' });
  assert.equal(list[0].id, 'edge:en-US-AndrewMultilingualNeural');
  assert.equal(list.slice(1, 1 + KOKORO_ON_DEVICE.length).every((v) => v.onDevice && v.id.startsWith('kokoro:')), true);
});

test('device voices: the reply language first, then English, then the rest', () => {
  const hi = callVoiceOptions(items, { language: 'hinglish' }).filter((v) => v.isDevice).map((v) => v.locale);
  assert.deepEqual(hi, ['hi-IN', 'en-US', 'de-DE']);
  const en = callVoiceOptions(items, { language: 'en' }).filter((v) => v.isDevice).map((v) => v.locale);
  assert.deepEqual(en, ['en-US', 'hi-IN', 'de-DE']);
});

test('long device lists are capped but never hide the saved pick', () => {
  const many = Array.from({ length: 80 }, (_, i) => device(`Voice ${i}`, 'fr-FR'));
  const list = callVoiceOptions(many, { language: 'en', selectedId: 'device:Voice 79' });
  assert.equal(list.length, DEVICE_LIMIT + 1);
  assert.ok(list.some((v) => v.id === 'device:Voice 79'));
});

test('a Kokoro id the server already lists is not shown twice', () => {
  const withServerKokoro = [{ id: 'kokoro:am_michael', name: 'Michael', source: 'open-source' }, ...items];
  const list = callVoiceOptions(withServerKokoro, { kokoroReady: true });
  assert.equal(list.filter((v) => v.id === 'kokoro:am_michael').length, 1);
});

test('the chip shows the saved voice, else the voice the call is really using', () => {
  const list = callVoiceOptions(items, { kokoroReady: true });
  assert.equal(currentOption(list, 'kokoro:af_heart').name, 'Heart (Kokoro)');
  const live = items[2];
  assert.equal(currentOption(list, 'kokoro:not-listed', live), live);
  assert.equal(currentOption(list, null, live), live);
});

test('shortVoiceName: the person\'s name, for the narrow phone chip', () => {
  assert.equal(shortVoiceName('B0SS (Andrew)'), 'Andrew');
  assert.equal(shortVoiceName('Michael (Kokoro)'), 'Michael');
  assert.equal(shortVoiceName('Microsoft Andrew Online (Natural) - English (United States)'), 'Andrew');
  assert.equal(shortVoiceName('Microsoft Madhur Online (Natural) - Hindi (India)'), 'Madhur');
  assert.equal(shortVoiceName('Google Deutsch'), 'Deutsch');
  assert.equal(shortVoiceName('Default'), 'Default');
  assert.equal(shortVoiceName(''), '');
});
